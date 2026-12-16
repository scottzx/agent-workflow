/**
 * Mirror Antigravity / ACP subagent invocations (`invoke_subagent`) and tool streams
 * (`<subagentUuid>:<innerCallId>`) into native DSH `origin: 'subagent'` child sessions
 * and parent `subagent/catalog` entries so they appear in DSH's SubagentHeaderLineage
 * directory and sidebar.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  compactRemoteTool,
  extractSubagentInvokeInfo,
  mergeTool,
  parsePrefixedSubagentToolId,
  shouldEmitToolUpdate,
  type RemoteTool,
  type SubagentInvokeInfo,
} from './tool-events.js';

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>;

const SUBAGENT_DESCRIPTOR_VERSION = 3;
const SUBAGENT_CATALOG_VERSION = 0;
const SUBAGENT_PROVIDER = 'oneagents-acp-subagent';
const MAX_CHILD_PROMPT_CHARS = 8192;
const DEFAULT_PERSISTENCE_TIMEOUT_MS = 3000;

interface ChildSessionHandle {
  append?(events: readonly unknown[]): Promise<void>;
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

interface ChildSessionLike {
  readonly id: string;
  readonly header?: { readonly id?: string; readonly createdAt?: number };
  append(type: string, data: unknown, opts?: { surfaceOp?: 'append' }): unknown;
  snapshotEvents?(fromOffset?: number): readonly unknown[];
}

interface MirroredChild {
  readonly key: string;
  readonly childSessionId: string;
  readonly requestId: string;
  readonly session: ChildSessionLike;
  readonly persistencePromise?: Promise<ChildSessionHandle | undefined>;
  readonly tools: Map<string, RemoteTool>;
  readonly emittedTools: Map<string, RemoteTool>;
  readonly flushedToolIds: Set<string>;
  readonly pendingOrder: string[];
  readonly lastSequenceByTool: Map<string, number>;
  readonly recordedEvents: unknown[];
  nextStep: number;
  closed: boolean;
}

export interface AcpSubagentMirrorOptions {
  /** Upper bound (ms) for best-effort child persistence flush/close in `finishAll`. */
  readonly persistenceTimeoutMs?: number;
}

function truncatePrompt(text: string): string {
  if (text.length <= MAX_CHILD_PROMPT_CHARS) return text;
  let end = MAX_CHILD_PROMPT_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n… [truncated, ${text.length - end} chars omitted]`;
}

function sanitizeSessionSuffix(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 96);
  return cleaned || 'subagent';
}

function normalizeSequence(sequence: number): number {
  if (typeof sequence !== 'number' || !Number.isFinite(sequence)) return 0;
  return Object.is(sequence, -0) ? 0 : sequence;
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return Object.is(value, -0) ? 0 : value;
  }
  return fallback;
}

function appendDynamicEvent(session: unknown, type: string, data: unknown): unknown {
  const target = session as { append?: (eventType: string, payload: unknown) => unknown } | null | undefined;
  if (typeof target?.append !== 'function') return undefined;
  return target.append(type, data);
}

function buildTurnEndReason(reasonKind: 'completed' | 'aborted' | 'error'): Record<string, unknown> {
  if (reasonKind === 'completed') return { kind: 'completed' };
  if (reasonKind === 'aborted') return { kind: 'aborted', reason: { kind: 'parent' } };
  return { kind: 'error', error: { code: 'UNKNOWN', message: 'Parent ACP turn ended with an error' } };
}

function raceWithTimeout(work: Promise<void>, timeoutMs: number): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  return new Promise<void>(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    work.then(done, done);
  });
}

export class AcpSubagentMirror {
  private readonly seenInvokeCallIds = new Set<string>();
  private readonly unmatchedChildren: MirroredChild[] = [];
  private readonly childrenBySubagentId = new Map<string, MirroredChild>();
  private readonly allChildren = new Set<MirroredChild>();
  private readonly persistenceTimeoutMs: number;

  constructor(
    private readonly ctx: Context,
    private readonly parentAgent: Agent,
    private readonly parentRequestId: string,
    options: AcpSubagentMirrorOptions = {},
  ) {
    this.persistenceTimeoutMs = typeof options.persistenceTimeoutMs === 'number' && Number.isFinite(options.persistenceTimeoutMs)
      ? Math.max(0, options.persistenceTimeoutMs)
      : DEFAULT_PERSISTENCE_TIMEOUT_MS;
  }

  private canMirror(): boolean {
    const sessions = (this.ctx as unknown as { sessions?: { create?: unknown } }).sessions;
    const parentHeader = (this.parentAgent.session as unknown as { header?: { id?: unknown } } | undefined)?.header;
    return typeof sessions?.create === 'function'
      && typeof (this.parentAgent.session as unknown as { append?: unknown } | undefined)?.append === 'function'
      && typeof parentHeader?.id === 'string'
      && parentHeader.id !== '';
  }

  /**
   * Eagerly mirror a parent `invoke_subagent` call into a DSH `origin: 'subagent'`
   * child session so async/background subagents (which may emit no `<uuid>:*` child
   * tool calls during the parent turn) still appear in DSH's subagent directory.
   * Subsequent `<uuid>:<innerCallId>` events bind to the same child without duplicating it.
   */
  noteParentInvoke(tool: RemoteTool): void {
    if (!tool.toolCallId || this.seenInvokeCallIds.has(tool.toolCallId)) return;
    const info = extractSubagentInvokeInfo(tool);
    if (!info) return;
    // Wait for `Role`/`TypeName`/`Prompt` when an initial `tool_call` frame arrives
    // without `rawInput`, so we do not lock in a generic label before `tool_call_update`.
    const hasDetails = Boolean(info.role || info.typeName || info.prompt);
    if (!hasDetails && tool.status !== 'completed' && tool.status !== 'failed') return;
    this.seenInvokeCallIds.add(tool.toolCallId);
    if (!this.canMirror()) return;
    const child = this.createChild(sanitizeSessionSuffix(tool.toolCallId), info);
    if (child && !child.closed) {
      this.unmatchedChildren.push(child);
    }
  }

  /**
   * Route prefixed `<subagentUuid>:<innerToolCallId>` updates into a mirrored
   * DSH child subagent session. Returns `true` when routed to a child session,
   * or `false` when the update belongs to the parent stream.
   */
  handleToolEvent(update: ToolUpdate, sequence: number): boolean {
    const parsed = parsePrefixedSubagentToolId(update.toolCallId);
    if (!parsed || !this.canMirror()) return false;
    const child = this.ensureChildForSubagentId(parsed.subagentId);
    if (!child || child.closed) return false;

    const seq = normalizeSequence(sequence);
    const innerUpdate: ToolUpdate = { ...update, toolCallId: parsed.innerToolCallId };
    const merged = mergeTool(child.tools.get(parsed.innerToolCallId), innerUpdate);
    child.tools.set(parsed.innerToolCallId, merged);
    const compacted = compactRemoteTool(merged);
    if (!shouldEmitToolUpdate(child.emittedTools.get(parsed.innerToolCallId), compacted)) return true;
    child.emittedTools.set(parsed.innerToolCallId, compacted);
    child.lastSequenceByTool.set(parsed.innerToolCallId, seq);
    if (!child.pendingOrder.includes(parsed.innerToolCallId)) child.pendingOrder.push(parsed.innerToolCallId);

    // Emit each settled tool call immediately as a durable step (`step/start` -> `assistant/message` -> `step/end`)
    // so live viewers see progress immediately and the durable log stays 100% compliant with SessionEventMap.
    if ((compacted.status === 'completed' || compacted.status === 'failed') && !child.flushedToolIds.has(parsed.innerToolCallId)) {
      if (!this.appendToolStep(child, [{ tool: compacted, sequence: seq }])) return false;
      child.flushedToolIds.add(parsed.innerToolCallId);
    }
    return true;
  }

  private recordChildEvent(
    child: MirroredChild,
    type: string,
    data: unknown,
    opts?: { surfaceOp?: 'append' },
  ): void {
    const appended = opts ? child.session.append(type, data, opts) : child.session.append(type, data);
    if (appended !== undefined) child.recordedEvents.push(appended);
  }

  private appendToolStep(
    child: MirroredChild,
    entries: ReadonlyArray<{ tool: RemoteTool; sequence: number }>,
  ): boolean {
    if (entries.length === 0) return true;
    const step = child.nextStep++;
    const now = Date.now();
    const stream: Array<{ type: 'chunk'; time: number; chunk: Record<string, unknown> }> = [];
    const content: Record<string, unknown>[] = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const entry = entries[idx]!;
      const block: Record<string, unknown> = {
        type: 'text',
        text: '',
        acpTool: {
          turn: 1,
          step,
          requestId: child.requestId,
          sequence: entry.sequence,
          tool: entry.tool,
        },
      };
      stream.push({
        type: 'chunk',
        time: now,
        chunk: { type: 'block-start', index: idx, blockType: 'text' },
      });
      stream.push({
        type: 'chunk',
        time: now,
        chunk: { type: 'block-end', index: idx, block },
      });
      content.push(block);
    }
    let stepOpened = false;
    let stepClosed = false;
    try {
      this.recordChildEvent(child, 'step/start', { turn: 1, step });
      stepOpened = true;
      this.recordChildEvent(
        child,
        'assistant/message',
        {
          turn: 1,
          step,
          message: {
            id: `acp-sub-msg-${child.key}-${step}`,
            role: 'assistant',
            content,
          },
          stream,
        },
        { surfaceOp: 'append' },
      );
      this.recordChildEvent(child, 'step/end', { turn: 1, step });
      stepClosed = true;
      return true;
    } catch {
      if (stepOpened && !stepClosed) {
        try {
          this.recordChildEvent(child, 'step/end', { turn: 1, step });
        } catch {
          // Best-effort step closure so stored v4 logs never keep an unclosed step/start.
        }
      }
      return false;
    }
  }

  private ensureChildForSubagentId(subagentId: string): MirroredChild | undefined {
    const existing = this.childrenBySubagentId.get(subagentId);
    if (existing) return existing;

    // Bind to an eagerly created child from `noteParentInvoke` when available so
    // we never create a second duplicate DSH session for the same subagent run.
    while (this.unmatchedChildren.length > 0) {
      const candidate = this.unmatchedChildren.shift()!;
      if (!candidate.closed) {
        this.childrenBySubagentId.set(subagentId, candidate);
        return candidate;
      }
    }

    const created = this.createChild(subagentId, undefined);
    if (created) this.childrenBySubagentId.set(subagentId, created);
    return created;
  }

  private createChild(key: string, info: SubagentInvokeInfo | undefined): MirroredChild | undefined {
    const host = this.ctx as unknown as {
      sessions?: {
        get?: (id: string) => ChildSessionLike | undefined;
        create?: (id: string, options: { meta: Record<string, unknown> }) => ChildSessionLike;
        delete?: (id: string) => unknown;
      };
      sessionPersistence?: {
        create?: (header: unknown, options?: { inheritedEventCount?: number }) => Promise<ChildSessionHandle>;
      };
    };
    const sessions = host.sessions;
    const parentHeader = (this.parentAgent.session as unknown as {
      header?: { id?: string; cwd?: string; delegationDepth?: number };
    } | undefined)?.header;
    if (!sessions?.create || typeof parentHeader?.id !== 'string' || parentHeader.id === '') return undefined;

    const childSessionId = `acp-sub-${key}`;
    const label = info?.label ?? `Subagent ${key.slice(0, 8)}`;

    let session = sessions.get?.(childSessionId);
    let persistencePromise: Promise<ChildSessionHandle | undefined> | undefined;
    const recordedEvents: unknown[] = [];
    const isNew = !session;
    let createdInStore = false;
    try {
      if (!session) {
        const agentPreset = (this.parentAgent as unknown as {
          ctx?: { get?: (key: string) => { composedPreset?: (c: unknown) => unknown } | undefined };
        }).ctx?.get?.('agentPresets')?.composedPreset?.(this.parentAgent.ctx);
        const parentDepth = normalizeNonNegativeInt(parentHeader.delegationDepth, 0);
        const meta: Record<string, unknown> = {
          parentSession: parentHeader.id,
          isSeeded: false,
          origin: 'subagent',
          delegationDepth: parentDepth + 1,
        };
        if (typeof parentHeader.cwd === 'string' && parentHeader.cwd !== '') meta.cwd = parentHeader.cwd;
        if (typeof agentPreset === 'string' && agentPreset !== '') meta.agentPreset = agentPreset;

        session = sessions.create(childSessionId, { meta });
        createdInStore = true;

        if (typeof host.sessionPersistence?.create === 'function') {
          persistencePromise = Promise.resolve(
            host.sessionPersistence.create(session.header, { inheritedEventCount: 0 }),
          ).catch(() => undefined);
        }

        const pushInit = (type: string, data: unknown, opts?: { surfaceOp?: 'append' }) => {
          const ev = opts ? session!.append(type, data, opts) : session!.append(type, data);
          if (ev !== undefined) recordedEvents.push(ev);
        };
        pushInit('turn/start', { turn: 1 });
        pushInit('subagent/descriptor', {
          version: SUBAGENT_DESCRIPTOR_VERSION,
          mode: 'one-shot',
          provider: SUBAGENT_PROVIDER,
          label,
        });
        if (info?.prompt) {
          pushInit(
            'user/message',
            {
              id: `acp-sub-prompt-${key}`,
              role: 'user',
              content: [{ type: 'text', text: truncatePrompt(info.prompt) }],
              source: { kind: 'user' },
            },
            { surfaceOp: 'append' },
          );
        }

        appendDynamicEvent(this.parentAgent.session, 'subagent/catalog', {
          version: SUBAGENT_CATALOG_VERSION,
          childId: session.id,
          childCreatedAt: normalizeNonNegativeInt(session.header?.createdAt, Date.now()),
          mode: 'one-shot',
          label,
        });
      }
    } catch {
      // Clean up partially initialized persistence handle or in-memory session so no orphans leak.
      if (persistencePromise) {
        void persistencePromise.then(handle => handle?.close?.()).catch(() => {});
      }
      if (createdInStore) {
        try {
          sessions.delete?.(childSessionId);
        } catch {
          // Best-effort cleanup only.
        }
      }
      return undefined;
    }

    const mirrored: MirroredChild = {
      key,
      childSessionId,
      requestId: `${this.parentRequestId}:sub:${key}`,
      session,
      ...(persistencePromise ? { persistencePromise } : {}),
      tools: new Map(),
      emittedTools: new Map(),
      flushedToolIds: new Set(),
      pendingOrder: [],
      lastSequenceByTool: new Map(),
      recordedEvents,
      nextStep: 1,
      closed: !isNew,
    };
    this.allChildren.add(mirrored);
    return mirrored;
  }

  /** Settle all newly mirrored child sessions when the parent turn ends (bounded by persistenceTimeoutMs). */
  async finishAll(reasonKind: 'completed' | 'aborted' | 'error' = 'completed'): Promise<void> {
    const persistTasks: Promise<void>[] = [];
    for (const child of this.allChildren) {
      if (child.closed) continue;
      child.closed = true;
      try {
        // Flush any still-in-progress child tool calls that never reached a terminal status.
        const remaining: Array<{ tool: RemoteTool; sequence: number }> = [];
        for (const innerId of child.pendingOrder) {
          if (child.flushedToolIds.has(innerId)) continue;
          const tool = child.emittedTools.get(innerId);
          if (!tool) continue;
          child.flushedToolIds.add(innerId);
          remaining.push({ tool, sequence: child.lastSequenceByTool.get(innerId) ?? 0 });
        }
        if (remaining.length > 0) this.appendToolStep(child, remaining);
        this.recordChildEvent(child, 'turn/end', { turn: 1, reason: buildTurnEndReason(reasonKind) });
      } catch {
        // Best-effort mirror settlement must never fail the parent turn.
      }
      if (child.persistencePromise) {
        const teardown = (async () => {
          try {
            const handle = await child.persistencePromise;
            if (!handle) return;
            const events = typeof child.session.snapshotEvents === 'function'
              ? child.session.snapshotEvents(0)
              : child.recordedEvents;
            if (events.length > 0) await handle.append?.(events);
            await handle.flush?.();
            await handle.close?.();
          } catch {
            // Ignore persistence teardown errors on mirrored child logs.
          }
        })();
        persistTasks.push(raceWithTimeout(teardown, this.persistenceTimeoutMs));
      }
    }
    if (persistTasks.length > 0) await Promise.allSettled(persistTasks);
  }
}
