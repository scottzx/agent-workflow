/**
 * Structured non-user notice/relay delivery into a DSH session so A2A process-request wakeups
 * render as DSH's native collapsed ContextFormed notice rows instead of human chat bubbles.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { MessageCorrelation } from '@1agents/acp-service/a2a';
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';

export const SESSION_DELIVER_PATH = '/api/1agents-acp/session/deliver';
export const NOTICE_SOURCE_KIND = '1agents-acp';
export const CONTEXT_SUMMARY_MAX_CHARS = 120;
const MAX_BODY_BYTES = 300 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const controlChars = /[\u0000-\u001f\u007f]+/g;

export interface SessionNoticeInput {
  requestId: string;
  sessionId: string;
  mode: 'queue' | 'steer';
  text: string;
  form: 'notice' | 'relay';
  summary?: string;
  /** Sender of a cross-session message; older gateways omit it because the body already names the sender. */
  fromSessionId?: string;
  fromHost?: string;
  /** Public cross-session message identity and thread metadata. */
  logicalMessageId?: string;
  threadId?: string;
  expectsReply?: boolean;
  replyToMessageId?: string;
  /** Which context the message belongs to (L0 `MessageCorrelation`); absent keeps the old source shape. */
  correlation?: MessageCorrelation;
}

const CORRELATION_KEYS = ['ticket_id', 'team_id', 'job_id', 'a2a_task_id', 'pending_approval_id'] as const;
const MAX_CORRELATION_VALUE = 512;
const controlCharRun = /[\u0000-\u001f\u007f]/;

/**
 * Mark a client input error so the HTTP handler answers `400` instead of the `500` default. Only the
 * envelope/argument validators below use it; an unexpected runtime failure carries no `status` and
 * therefore surfaces as a server error, never masquerading as a client-side rejection.
 */
function badRequest(message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = 400;
  return error;
}

/** The error's class name only, so a warning can name the failure without echoing its payload. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Parse the request body, mapping malformed JSON to a `400` client error rather than a server failure. */
function parseJsonBody(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest('Invalid JSON body');
  }
}

/**
 * Strictly validate the optional L0 `MessageCorrelation` tags. Unknown keys, non-strings, empty values,
 * control characters and over-long values are rejected before the delivery reaches the agent, so a
 * malformed request is a 400 instead of a half-tagged message in the host queue. An empty object
 * carries no context and is treated as absent, which keeps the un-correlated source shape byte-identical.
 */
function parseCorrelation(raw: unknown): MessageCorrelation | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Invalid correlation');
  const record = raw as Record<string, unknown>;
  const parsed: Record<string, string> = {};
  for (const key of Object.keys(record)) {
    if (!(CORRELATION_KEYS as readonly string[]).includes(key)) throw badRequest(`Unknown correlation field: ${key}`);
    const value = record[key];
    if (typeof value !== 'string') throw badRequest(`Invalid correlation.${key}`);
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_CORRELATION_VALUE || controlCharRun.test(trimmed)) throw badRequest(`Invalid correlation.${key}`);
    parsed[key] = trimmed;
  }
  return Object.keys(parsed).length ? parsed as MessageCorrelation : undefined;
}

function parseOptionalMessageId(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw badRequest(`Invalid ${field}`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || controlCharRun.test(trimmed)) throw badRequest(`Invalid ${field}`);
  return trimmed;
}

const MERGE_HEADER = /^\[队列合并 · 共 \d+ 条消息\]\n\n/;
const SNAPSHOT_HEADER_RE = /^\[Async Todo Snapshot · board r(\d+)\]$/;
const SNAPSHOT_TOTALS_RE = /^active \d+ · parked_waiting \d+ · blocked_human \d+ · terminal \d+$/;
const SNAPSHOT_NOTE_RE = /^（.*(?:已折叠|未展开|无待处理项).*）$/;

/** Self-contained snapshot extractor (avoids a runtime import cycle with `@1agents/acp-service`). */
function extractTodoSnapshotBlocks(text: string): {
  body: string;
  snapshots: { revision: number; block: string }[];
} {
  const lines = text.split('\n');
  const kept: string[] = [];
  const snapshots: { revision: number; block: string }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const header = SNAPSHOT_HEADER_RE.exec(lines[i]!);
    if (header && i + 1 < lines.length && SNAPSHOT_TOTALS_RE.test(lines[i + 1]!)) {
      const start = i;
      i += 2;
      while (i < lines.length) {
        const line = lines[i]!;
        if (line.startsWith('- ')) {
          i += 1;
          while (i < lines.length && lines[i]!.startsWith('  ')) i += 1;
          continue;
        }
        break;
      }
      if (i < lines.length && SNAPSHOT_NOTE_RE.test(lines[i]!)) i += 1;
      snapshots.push({ revision: Number(header[1]), block: lines.slice(start, i).join('\n') });
      i -= 1;
      continue;
    }
    kept.push(lines[i]!);
  }
  const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n+$/u, '');
  return { body, snapshots };
}

function pickLatestTodoSnapshot(snapshots: readonly { revision: number; block: string }[]): string | undefined {
  let picked: { revision: number; block: string } | undefined;
  for (const candidate of snapshots) {
    if (!picked || candidate.revision >= picked.revision) picked = candidate;
  }
  return picked?.block;
}

/** Matches `@deepseek-ai/dsh-llm`'s `boundContextSummary` (120 chars, single-line). */
export function boundNoticeSummary(summary: string): string {
  const clean = summary.replace(controlChars, ' ').replace(/\s+/g, ' ').trim();
  return clean.length <= CONTEXT_SUMMARY_MAX_CHARS ? clean : `${clean.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`;
}

function sameDelivery(message: UserMessage | undefined, requestId: string): boolean {
  if (!message) return false;
  if (message.id === requestId) return true;
  const source = message.source as { kind?: unknown; rpcId?: unknown; rpcIds?: unknown } | undefined;
  if (source?.kind !== NOTICE_SOURCE_KIND) return false;
  if (source.rpcId === requestId) return true;
  // A merged queue message carries every original request id, so each retry still deduplicates.
  return Array.isArray(source.rpcIds) && source.rpcIds.includes(requestId);
}

function messageText(message: UserMessage): string {
  // `content` is a readonly host type; read it as unknown so one shape check covers both arrays and strings.
  const content: unknown = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) => block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
      ? (block as { text: string }).text : '')
    .filter(Boolean).join('\n');
}

function sourceMessageMetadata(input: SessionNoticeInput): Record<string, unknown> | undefined {
  if (!input.logicalMessageId) return undefined;
  return {
    logicalMessageId: input.logicalMessageId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
    ...(input.fromHost ? { fromHost: input.fromHost } : {}),
    ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
    ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
  };
}

/**
 * The host's immutable pending-input queue. Declared locally because the real `@deepseek-ai/dsh-agent`
 * package does not export that helper type; the single source of truth is the DSH host contract
 * `packages/core/agent/src/runtime-types.ts` (`Inbox.replace(messageId, newMessage): boolean`).
 * `types/dsh-host.d.ts` (`AgentInbox`) documents the same shape for unlinked typechecks.
 */
interface PendingInbox {
  readonly nextTurn?: readonly UserMessage[];
  readonly nextStep?: readonly UserMessage[];
  replace?(messageId: MessageId, next: UserMessage): boolean;
  [key: string]: unknown;
}

/**
 * Merge one queue delivery into the not-yet-consumed `1agents-acp` tail of `inbox.nextTurn`.
 *
 * The host owns that message: real DSH `UserMessage.content`/`source` are `readonly` and deep-frozen,
 * so this never assigns into the tail. It builds a new immutable message and swaps it through the
 * host's own `inbox.replace`. The host then persists it via its normal `agent/inbox/spliced` event.
 * Returns true only when the host confirmed the swap; every other outcome (no replace API, unknown
 * id, concurrent consumption, over-limit body) returns false so the caller falls back to
 * `agent.followup` and no queued message is ever lost. `steer` never reaches this path.
 */
function replacePendingQueueTail(inbox: unknown, input: SessionNoticeInput): boolean {
  if (!inbox || typeof inbox !== 'object') return false;
  const host = inbox as PendingInbox;
  const queue = host.nextTurn;
  if (!Array.isArray(queue) || queue.length === 0) return false;
  const tail = queue[queue.length - 1] as UserMessage | undefined;
  const source = tail?.source as { kind?: unknown; rpcId?: unknown; rpcIds?: unknown; form?: unknown; summary?: unknown;
    fromSessionId?: unknown; fromHost?: unknown; correlation?: unknown; messages?: unknown } | undefined;
  if (!tail || source?.kind !== NOTICE_SOURCE_KIND) return false;
  if (tail.id === undefined || typeof host.replace !== 'function') return false;
  const previousIds = Array.isArray(source.rpcIds)
    ? source.rpcIds.filter((value: unknown): value is string => typeof value === 'string')
    : [];
  const originalId = typeof source.rpcId === 'string' ? source.rpcId : undefined;
  const ids = [...new Set([...previousIds, ...(originalId ? [originalId] : []), input.requestId])];
  const bodyExtracted = extractTodoSnapshotBlocks(messageText(tail).replace(MERGE_HEADER, ''));
  const inputExtracted = extractTodoSnapshotBlocks(input.text);
  const latestSnapshot = pickLatestTodoSnapshot([...bodyExtracted.snapshots, ...inputExtracted.snapshots]);
  const mergedCore = `[队列合并 · 共 ${ids.length} 条消息]\n\n${bodyExtracted.body}\n\n—— 第 ${ids.length} 条 ——\n${inputExtracted.body}`;
  const mergedText = latestSnapshot ? `${mergedCore}\n\n${latestSnapshot}` : mergedCore;
  if (Buffer.byteLength(mergedText, 'utf8') > MAX_TEXT_BYTES) return false;
  const form = source.form === 'notice' || input.form === 'notice' ? 'notice' : 'relay';
  const previousSummary = typeof source.summary === 'string' ? source.summary : undefined;
  const summary = form === 'notice'
    ? boundNoticeSummary([previousSummary, input.summary].filter(Boolean).join('；'))
    : undefined;
  const existingFrom = typeof source.fromSessionId === 'string' ? source.fromSessionId : undefined;
  const mergedSource: Record<string, unknown> = { kind: NOTICE_SOURCE_KIND, form, rpcIds: ids };
  const original = originalId ?? previousIds[0];
  if (original) mergedSource.rpcId = original;
  if (summary) mergedSource.summary = summary;
  const fromSessionId = existingFrom ?? input.fromSessionId;
  if (fromSessionId) mergedSource.fromSessionId = fromSessionId;
  const existingFromHost = typeof source.fromHost === 'string' ? source.fromHost : undefined;
  const fromHost = existingFromHost ?? input.fromHost;
  if (fromHost) mergedSource.fromHost = fromHost;
  // A merged tail already belongs to one context; keep it rather than letting a later message retag it.
  const existingCorrelation = source.correlation && typeof source.correlation === 'object' ? source.correlation as MessageCorrelation : undefined;
  const correlation = existingCorrelation ?? input.correlation;
  if (correlation) mergedSource.correlation = correlation;
  const previousMessages = Array.isArray(source.messages)
    ? source.messages.filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === 'object')
    : [];
  const inputMessage = sourceMessageMetadata(input);
  const messages = inputMessage
    ? [...previousMessages, ...(previousMessages.some(value => value.logicalMessageId === inputMessage.logicalMessageId) ? [] : [inputMessage])]
    : previousMessages;
  if (messages.length) mergedSource.messages = messages;
  const nextMessage: UserMessage = {
    id: tail.id,
    role: tail.role,
    content: [{ type: 'text', text: mergedText }],
    source: mergedSource as unknown as UserMessage['source'],
  };
  try {
    return host.replace(tail.id, nextMessage) === true;
  } catch {
    // A host that rejects the swap must still receive the new message as its own queued turn.
    return false;
  }
}

function parseInput(raw: unknown): { rpcId: string; request: SessionNoticeInput } {
  if (!raw || typeof raw !== 'object') throw badRequest('Invalid request payload');
  const envelope = raw as {
    type?: unknown;
    rpcId?: unknown;
    method?: unknown;
    payload?: { args?: { request?: unknown } };
  };
  if (envelope.type !== 'client-request' || envelope.method !== '1agents-acp/session/deliver') {
    throw badRequest('Unsupported session delivery RPC envelope');
  }
  const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId.trim() : '';
  const req = envelope.payload?.args?.request as Record<string, unknown> | undefined;
  if (!rpcId || rpcId.length > 512 || !req || typeof req !== 'object') throw badRequest('Missing delivery request fields');
  const requestId = typeof req.requestId === 'string' ? req.requestId.trim() : '';
  const sessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  const text = typeof req.text === 'string' ? req.text : '';
  const mode = req.mode === 'steer' ? 'steer' : req.mode === 'queue' ? 'queue' : undefined;
  const form = req.form === 'notice' ? 'notice' : req.form === 'relay' ? 'relay' : undefined;
  const summary = typeof req.summary === 'string' ? boundNoticeSummary(req.summary) : undefined;
  const fromSessionId = typeof req.fromSessionId === 'string' ? req.fromSessionId.trim() : undefined;
  const fromHost = parseOptionalMessageId(req.fromHost, 'fromHost');
  const logicalMessageId = parseOptionalMessageId(req.logicalMessageId, 'logicalMessageId');
  const threadId = parseOptionalMessageId(req.threadId, 'threadId');
  const replyToMessageId = parseOptionalMessageId(req.replyToMessageId, 'replyToMessageId');
  if (req.expectsReply !== undefined && typeof req.expectsReply !== 'boolean') throw badRequest('Invalid expectsReply');
  const expectsReply = typeof req.expectsReply === 'boolean' ? req.expectsReply : undefined;
  const correlation = parseCorrelation(req.correlation);
  if (!requestId || requestId.length > 512 || requestId !== rpcId) throw badRequest('Invalid requestId');
  if (!sessionId || sessionId.length > 256) throw badRequest('Invalid sessionId');
  if (!text.trim() || text.includes('\0') || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw badRequest('Invalid text');
  if (!mode || !form) throw badRequest('Invalid delivery mode or form');
  if (form === 'notice' && !summary) throw badRequest('Notice delivery requires a non-empty summary');
  if (fromSessionId !== undefined && (!fromSessionId || fromSessionId.length > 512)) throw badRequest('Invalid fromSessionId');
  return { rpcId, request: {
    requestId, sessionId, mode, text, form,
    ...(summary ? { summary } : {}),
    ...(fromSessionId ? { fromSessionId } : {}),
    ...(fromHost ? { fromHost } : {}),
    ...(logicalMessageId ? { logicalMessageId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(expectsReply !== undefined ? { expectsReply } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(correlation ? { correlation } : {}),
  } };
}

/** Delivers an idempotent `1agents-acp` ContextFormed message to a DSH agent via `steer` or `followup`. */
export async function deliverSessionNotice(
  ctx: Context,
  input: SessionNoticeInput,
): Promise<{ accepted: true; deduplicated?: true }> {
  const resolved = await ctx.sessionController.resolveAgent(input.sessionId as SessionId);
  if ('error' in resolved) {
    const error = new Error(`Session ${input.sessionId} not found`) as Error & { status?: number };
    error.status = 404;
    throw error;
  }
  const agent = resolved.agent;
  // Re-snapshot both the pending queue and the persisted events: the host may inject the message into
  // either place before a subsequent throw, so this probe is also used to prove delivery after an error.
  const isDelivered = (): boolean => {
    const pending = [...(agent.inbox?.nextTurn ?? []), ...(agent.inbox?.nextStep ?? [])];
    if (pending.some((msg: UserMessage) => sameDelivery(msg, input.requestId))) return true;
    const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : [];
    return events.some(event => event.type === 'user/message' && sameDelivery((event as { data?: UserMessage }).data, input.requestId));
  };
  if (isDelivered()) return { accepted: true, deduplicated: true };

  // `rpcIds` is only added once a queue message is merged, so an unmerged source keeps its old shape.
  const source = {
    kind: NOTICE_SOURCE_KIND,
    form: input.form,
    rpcId: input.requestId,
    ...(input.form === 'notice' ? { summary: boundNoticeSummary(input.summary ?? '') } : {}),
    ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
    ...(input.fromHost ? { fromHost: input.fromHost } : {}),
    ...(input.correlation ? { correlation: input.correlation } : {}),
    ...(input.logicalMessageId ? {
      logicalMessageId: input.logicalMessageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      messages: [sourceMessageMetadata(input)],
    } : {}),
  };
  const message: UserMessage = {
    id: input.requestId as MessageId,
    role: 'user',
    content: [{ type: 'text', text: input.text }],
    source: source as unknown as UserMessage['source'],
  };
  // Admission is the delivery boundary: once `steer`/`followup`/queue-merge has put the message into the
  // live agent inbox, it is delivered even if the host throws afterwards. Re-probe to distinguish a
  // post-admission throw (report success) from a pre-admission failure (a real 500).
  try {
    if (input.mode === 'steer') agent.steer(message);
    else if (!replacePendingQueueTail(agent.inbox, input)) agent.followup(message);
  } catch (enqueueError) {
    if (isDelivered()) {
      console.warn(`[1agents-acp] session delivery ${input.requestId} to ${input.sessionId} threw after admission; treating as delivered (${errorName(enqueueError)})`);
      return { accepted: true };
    }
    throw enqueueError;
  }
  // The message is already in the live inbox, so a persistence flush failure must never turn a delivered
  // message into a client-visible rejection: warn and still report acceptance.
  try {
    await ctx.sessionPersistence?.flush?.();
  } catch (flushError) {
    console.warn(`[1agents-acp] session delivery ${input.requestId} to ${input.sessionId} admitted but persistence flush failed; treating as delivered (${errorName(flushError)})`);
  }
  return { accepted: true };
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PROXY_FORWARDING_HEADERS = new Set([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
]);

function isLoopbackAddress(address?: string): boolean {
  return typeof address === 'string' && LOOPBACK_ADDRESSES.has(address);
}

function parseLoopbackHost(host?: string): string | undefined {
  if (typeof host !== 'string') return undefined;
  const trimmed = host.trim();
  if (!trimmed || /[\s/@?#\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return undefined;
    return LOOPBACK_HOSTNAMES.has(parsed.hostname) ? parsed.host : undefined;
  } catch {
    return undefined;
  }
}

function hasProxyForwardingHeaders(headers: IncomingMessage['headers']): boolean {
  return Object.keys(headers).some(name => (
    headers[name] !== undefined
    && (PROXY_FORWARDING_HEADERS.has(name) || name.startsWith('tailscale-user-'))
  ));
}

function rejectDelivery(res: ServerResponse, status: number, message: string, allow?: string): void {
  res.statusCode = status;
  if (allow) res.setHeader('Allow', allow);
  res.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { message } } }));
}

/** HTTP handler for `POST /api/1agents-acp/session/deliver` using DSH's `server-response` RPC envelope. */
export function createSessionDeliverHandler(ctx: Context): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    let rpcId = '';
    try {
      const loopbackHost = parseLoopbackHost(req.headers.host);
      if (!isLoopbackAddress(req.socket?.remoteAddress) || !loopbackHost) {
        rejectDelivery(res, 403, 'Loopback delivery only');
        return;
      }
      if (hasProxyForwardingHeaders(req.headers)) {
        rejectDelivery(res, 403, 'Proxied delivery is not allowed');
        return;
      }
      if (req.method !== 'POST') {
        rejectDelivery(res, 405, 'Method not allowed', 'POST');
        return;
      }
      if (req.headers.origin) {
        let originHost: string | undefined;
        try { originHost = new URL(req.headers.origin).host; } catch { originHost = undefined; }
        if (!originHost || originHost !== loopbackHost) {
          rejectDelivery(res, 403, 'Cross-origin delivery is not allowed');
          return;
        }
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_BODY_BYTES) {
          res.statusCode = 413;
          res.end(JSON.stringify({ type: 'server-response', rpcId: '', result: { ok: false, error: { message: 'Request body too large' } } }));
          return;
        }
        chunks.push(buf);
      }
      const parsed = parseInput(parseJsonBody(Buffer.concat(chunks).toString('utf8')));
      rpcId = parsed.rpcId;
      await deliverSessionNotice(ctx, parsed.request);
      res.statusCode = 200;
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { accepted: true } } }));
    } catch (error) {
      // Prefer an explicit status (a validation `400`, a missing-session `404`); any unknown internal
      // failure is a server-side `500`, never a client-side rejection the gateway would treat as final.
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      res.statusCode = status;
      // Never echo an internal error's own text on a 5xx; keep the fixed client-facing strings only.
      const message = status === 404
        ? 'Session not found'
        : status >= 500
          ? 'Internal session delivery error'
          : (error instanceof Error ? error.message : 'Invalid session delivery request');
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { message } } }));
    }
  };
}
