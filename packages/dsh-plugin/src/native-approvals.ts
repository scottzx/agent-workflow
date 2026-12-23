/**
 * DSH's own tool approvals inside an A2A task go to the gateway workbench as process requests, like ACP tool
 * approvals. The workbench is the only place to answer them: the host UI keeps its prompt for the request's
 * whole lifetime and could not withdraw it once the workbench answered. Without a reachable workbench, the
 * host UI answers as before.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-user-approval';
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm';
import { currentA2AExecution } from '@1agents/acp-service/a2a';
import type { ProcessRequestClient, ProcessRequestView } from './process-requests.js';
import { canonicalPermissionToolTitle, normalizeNativeToolFacts, type PermissionFacts } from './permission-facts.js';
import { NOTICE_SOURCE_KIND, boundNoticeSummary } from './session-notice.js';

type Outcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

const REJECTION_ID_PREFIX = 'approval-reject:';
const REJECTION_REASON_MAX_CHARS = 1000;
const controlChars = /[\u0000-\u001f\u007f]+/g;

/** How a sandbox-bypass / privilege-escalation approval is answered: through the workbench (only a person may approve) or DSH's own prompt. */
export type BypassApprovalMode = 'workbench' | 'native';
export interface NativeApprovalOptions {
  /** Defaults to `'workbench'`: bypass requests still open a workbench gate carrying `escalation: true`. */
  bypassApprovalMode?: BypassApprovalMode;
  /** Short TTL for single-call `tools/pre-execute` fact correlation. Defaults to 10s. */
  approvalFactsTtlMs?: number;
}

interface CachedToolFacts {
  facts: PermissionFacts;
  toolName: string;
  toolTitle?: string;
  expiresAt: number;
}

const FACT_CACHE_TTL_MS = 10_000;
const FACT_CACHE_MAX = 256;

/** Session/agent identities that can correlate `tools/pre-execute` with `approval/request`. */
function agentIds(agent: unknown): string[] {
  const value = agent as { id?: unknown; session?: { id?: unknown } } | undefined;
  const ids = [value?.session?.id, value?.id];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

/** Single-call, short-TTL fact cache keyed by agentId+callId. Consumed once so facts never leak across calls. */
function consumeCachedFacts(cache: Map<string, CachedToolFacts>, ids: readonly string[], callId: string | undefined,
  toolName: string): CachedToolFacts | undefined {
  if (!callId || !ids.length) return undefined;
  const now = Date.now();
  const keys = ids.map(id => `${id}\0${callId}`);
  let found: CachedToolFacts | undefined;
  for (const key of keys) {
    const entry = cache.get(key);
    if (!entry) continue;
    if (entry.expiresAt <= now) { cache.delete(key); continue; }
    if (!found) found = entry;
  }
  if (!found) return undefined;
  for (const [key, entry] of cache) if (entry === found) cache.delete(key);
  return found.toolName.trim().toLowerCase() === toolName.trim().toLowerCase() ? found : undefined;
}

const NATIVE_BYPASS_PATTERNS = [
  'danger-full-access', 'bypasspermissions', 'bypass-permissions', 'bypass_permissions',
  'escalate sandbox', 'sandbox escalation', '沙箱提权', '绕过沙箱', '跳过审批', '提权到完全访问',
];
const NATIVE_BYPASS_SANDBOX_PERMISSIONS = /sandbox_permissions[\s\S]*danger/i;

/** True when a DSH approval is asking to bypass the sandbox or escalate privileges, matched across its tool name and reasons. */
export function isNativeBypassRequest(req: { toolName?: string; reason?: string; displayReason?: { en?: string; zh?: string } }): boolean {
  const haystack = [req.toolName ?? '', req.reason ?? '', req.displayReason?.en ?? '', req.displayReason?.zh ?? ''].join('\n');
  if (NATIVE_BYPASS_SANDBOX_PERMISSIONS.test(haystack)) return true;
  const lower = haystack.toLowerCase();
  return NATIVE_BYPASS_PATTERNS.some(pattern => lower.includes(pattern));
}

function outcomeOf(view: ProcessRequestView): Outcome {
  if (view.status !== 'answered') return 'cancelled';
  return view.answer?.outcome === 'approved' ? 'allowed-once' : view.answer?.outcome === 'rejected' ? 'rejected' : 'cancelled';
}

/** Trim a human rejection reason to one bounded, control-character-free line. */
function cleanRejectionNote(note: string): string {
  const flattened = note.replace(controlChars, ' ').replace(/\s+/g, ' ').trim();
  return flattened.length <= REJECTION_REASON_MAX_CHARS ? flattened : `${flattened.slice(0, REJECTION_REASON_MAX_CHARS - 1)}…`;
}

export interface ApprovalRejectionInput {
  requestId: string;
  toolName: string;
  note: string;
}

/**
 * Structured, immutable `1agents-acp` notice carrying the approval's rejection reason back into the child
 * session. It tells the agent which tool was rejected, why, and that it must not repeat the call or the same
 * escalation request before continuing the current task with an adjusted plan.
 */
export function buildApprovalRejectionNotice(input: ApprovalRejectionInput): UserMessage {
  const reason = cleanRejectionNote(input.note);
  const tool = input.toolName.trim() || '未知工具';
  const rpcId = `${REJECTION_ID_PREFIX}${input.requestId}`;
  const text = [
    `审批方拒绝了对工具「${tool}」的本次调用。`,
    `拒绝理由：${reason}`,
    '',
    '请不要再重复调用该工具，也不要提交同一提权申请；请根据上述约束调整方案，并继续完成当前任务。',
  ].join('\n');
  return {
    id: rpcId as MessageId,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: NOTICE_SOURCE_KIND, form: 'notice', rpcId, summary: boundNoticeSummary(`工具「${tool}」调用被拒绝：${reason}`) } as unknown as UserMessage['source'],
  };
}

/** Structural subset of the DSH `Agent` this helper touches; kept loose so both host shims and real hosts fit. */
interface ApprovalSteerAgent {
  steer?(message: UserMessage): unknown;
  inbox?: { nextStep?: readonly UserMessage[]; nextTurn?: readonly UserMessage[] };
  session?: { snapshotEvents?(): readonly { type?: unknown; data?: UserMessage }[] };
}

/** Same durable identity the notice was delivered with: id, `source.rpcId`, or a merged `source.rpcIds` member. */
function sameRejectionDelivery(message: UserMessage | undefined, id: string): boolean {
  if (!message) return false;
  if (message.id === id) return true;
  const source = message.source as { kind?: unknown; rpcId?: unknown; rpcIds?: unknown } | undefined;
  if (source?.kind !== NOTICE_SOURCE_KIND) return false;
  if (source.rpcId === id) return true;
  return Array.isArray(source.rpcIds) && source.rpcIds.includes(id);
}

/**
 * Idempotently steers the rejection notice into the child session. Returns false when the agent cannot be steered
 * or the notice is already queued/recorded; never throws, so a rejection is never blocked by delivery failure.
 */
export function steerApprovalRejectionNote(agent: unknown, input: ApprovalRejectionInput): boolean {
  try {
    const target = agent as ApprovalSteerAgent | undefined;
    if (!target || typeof target.steer !== 'function') return false;
    const message = buildApprovalRejectionNotice(input);
    const id = message.id;
    const pending = [...(target.inbox?.nextStep ?? []), ...(target.inbox?.nextTurn ?? [])];
    if (pending.some(item => sameRejectionDelivery(item, id))) return false;
    const events = typeof target.session?.snapshotEvents === 'function' ? target.session.snapshotEvents() : [];
    if (events.some(event => event.type === 'user/message' && sameRejectionDelivery(event.data, id))) return false;
    target.steer(message);
    return true;
  } catch {
    return false;
  }
}

/** Runs ahead of the host UI answerer for every agent; agents outside an A2A task pass straight through. */
export function registerNativeApprovals(ctx: Context, client: ProcessRequestClient, options: NativeApprovalOptions = {}): () => void {
  const mode: BypassApprovalMode = options.bypassApprovalMode === 'native' ? 'native' : 'workbench';
  const ttlMs = Math.max(100, Math.min(60_000, options.approvalFactsTtlMs ?? FACT_CACHE_TTL_MS));
  const factCache = new Map<string, CachedToolFacts>();
  // Passive observer: `approval/request` carries no argv/paths, so real tool arguments are correlated here.
  // Registered first so the approval listener stays the last registration for existing harnesses.
  const offPreExecute = ctx.on('tools/pre-execute', async (exec: {
    name?: unknown; arguments?: unknown; callId?: unknown; agent?: unknown;
  }, next: () => Promise<unknown>) => {
    try {
      const callId = typeof exec?.callId === 'string' && exec.callId ? exec.callId : undefined;
      const name = typeof exec?.name === 'string' ? exec.name : '';
      const ids = agentIds(exec?.agent);
      const keys = callId && ids.length ? ids.map(id => `${id}\0${callId}`) : [];
      const facts = name ? normalizeNativeToolFacts(name, exec?.arguments) : undefined;
      const now = Date.now();
      for (const [key, entry] of factCache) if (entry.expiresAt <= now) factCache.delete(key);
      if (facts && keys.length) {
        const entry: CachedToolFacts = {
          facts, toolName: name,
          toolTitle: canonicalPermissionToolTitle(name, undefined, facts.argv),
          expiresAt: now + ttlMs,
        };
        for (const key of keys) factCache.set(key, entry);
        while (factCache.size > FACT_CACHE_MAX) {
          const oldest = factCache.keys().next().value;
          if (oldest === undefined) break;
          factCache.delete(oldest);
        }
      } else {
        // A new pre-execute without usable facts must never inherit an older call's facts for the same key.
        for (const key of keys) factCache.delete(key);
      }
    } catch { /* Never alter or block the fence decision. */ }
    return next();
  });
  const offApproval = ctx.on('approval/request', async (req, next): Promise<Outcome> => {
    const binding = currentA2AExecution(req.agent.id);
    // ACP presets open their own request in the adapter, and that request's host-UI answer passes through here.
    if (!binding || String(req.agent.session.header.agentPreset ?? '').startsWith('oneagents-acp-')) return next();
    const signal = req.signal ?? new AbortController().signal;
    const reason = req.reason ?? req.displayReason?.en ?? '';
    // Mode B: hand a bypass/escalation request to DSH's own prompt so a person confirms it directly; no gateway gate.
    const bypass = isNativeBypassRequest({ toolName: req.toolName, reason, displayReason: req.displayReason });
    if (mode === 'native' && bypass) return next();
    const cached = consumeCachedFacts(factCache, agentIds(req.agent), req.callId, req.toolName);
    const facts = cached?.facts;
    const toolTitle = cached?.toolTitle ?? req.toolName.slice(0, 500);
    // The call id keeps each call its own request; without one, a later identical command must not reuse an earlier answer.
    const body = [req.callId ?? randomUUID(), req.toolName, reason];
    // Include structured facts in the idempotency hash so the same callId with different argv never collides.
    if (facts) body.push([facts.toolKind, facts.argv ?? null, facts.paths ?? null, facts.risk ?? null]);
    const requestId = `prc-${createHash('sha256').update(JSON.stringify([binding.jobId, binding.attemptId, 'permission', body])).digest('hex').slice(0, 32)}`;
    let opened: { requestId: string };
    try {
      opened = await client.open({ requestId, jobId: binding.jobId, attemptId: binding.attemptId, sessionId: req.agent.id,
        kind: 'permission', toolTitle, toolDetail: reason.slice(0, 16 * 1024),
        ...(facts ? { toolKind: facts.toolKind, ...(facts.argv ? { argv: facts.argv } : {}), ...(facts.paths ? { paths: facts.paths } : {}), ...(facts.risk ? { risk: facts.risk } : {}) } : {}),
        ...(mode === 'workbench' && bypass ? { escalation: true } : {}) });
    } catch {
      // Best-effort idempotent cancel: a slow server may still persist the gate after our open timed out;
      // this closes that orphan card instead of leaving a permanently pending approval behind.
      void client.report({ jobId: binding.jobId, requestId, clientRequestId: `dsh-open-fallback:${requestId}`, outcome: 'cancelled' }).catch(() => {});
      return next();
    }
    try {
      const view = await client.wait({ jobId: binding.jobId, requestId: opened.requestId, signal });
      // A rejection without stopTask carries the approval's reason: steer it into the child session so it can
      // adjust instead of retrying the same tool. stopTask, an empty note, and every non-rejected outcome skip this.
      if (view.status === 'answered' && view.answer?.outcome === 'rejected' && !view.answer.stopTask
        && typeof view.answer.note === 'string' && view.answer.note.trim()) {
        steerApprovalRejectionNote(req.agent, { requestId: opened.requestId, toolName: req.toolName, note: view.answer.note });
      }
      return outcomeOf(view);
    }
    catch (error) {
      void client.report({ jobId: binding.jobId, requestId: opened.requestId, clientRequestId: `dsh-cancel:${opened.requestId}`, outcome: 'cancelled' }).catch(() => {});
      if (signal.aborted) return 'cancelled';
      throw error;
    }
  }, { prepend: true });
  return () => { offApproval?.(); offPreExecute?.(); factCache.clear(); };
}
