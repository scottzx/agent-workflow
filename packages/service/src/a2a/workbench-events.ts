/**
 * The in-memory event centre behind `GET /workbench/events` (SSE).
 *
 * One hub per gateway process owns three things:
 *
 * 1. A bounded ring buffer of the most recent events with a monotonic `eventId`. A reconnecting
 *    client sends `afterEventId` (or `Last-Event-ID`) and gets exactly the events it missed; if its
 *    cursor was already evicted it gets ONE `resync_required` frame instead of a silent gap.
 * 2. The live SSE streams. Every frame is filtered by `originSessionId` / `jobId` BEFORE it is
 *    written. The subscription scope also matches an event that names the caller as a delegation
 *    ANCESTOR (so a top-level coach sees a question asked three hops below it), but the configured
 *    allow-list never widens that way: it is judged ONLY by the event's own `originSessionId`.
 * 3. The connection budget and the heartbeat. The heartbeat is a single `unref()`-ed interval for
 *    the whole hub, and `close()` ends every stream and clears it, so a gateway shutdown (and a
 *    test process) leaves no dangling handle behind.
 *
 * The hub never stores a prompt, a token or a secret: publishers only hand it the compact fields
 * named in the Step-1 contract, and the gateway redacts result summaries to a short preview before
 * they ever reach this module.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

/** The read-only SSE route. Kept next to the hub so the gateway and its tests share one spelling. */
export const WORKBENCH_EVENTS_PATH = '/workbench/events';
export const WORKBENCH_EVENT_BUFFER_SIZE = 200;
export const WORKBENCH_EVENT_MAX_STREAMS = 64;
export const WORKBENCH_EVENT_HEARTBEAT_MS = 15_000;
/** A result preview is a one-line hint, never the result text itself. */
export const WORKBENCH_EVENT_PREVIEW_MAX_CHARS = 240;

/**
 * The frame vocabulary. `todo_updated` describes ONE Async Todo board revision (never a real Job): its
 * `jobId` is the reserved `async-todo:<originSessionId>` pseudo id, and its payload carries ids plus
 * lifecycle/readiness and counts — never a goal body, a prompt or a credential.
 */
export type WorkbenchEventName = 'task_updated' | 'process_request' | 'process_request_resolved' | 'todo_updated' | 'workspace_decision' | 'task_health';

/** What a publisher hands the hub; `eventId` and `at` are assigned by the hub. */
export interface WorkbenchEventInput {
  name: WorkbenchEventName;
  jobId: string;
  originSessionId: string;
  ancestorOriginSessionIds?: readonly string[];
  sourceJobId?: string;
  /** The full frame payload WITHOUT `eventId`/`at`; the hub prepends both. */
  data: Record<string, unknown>;
  at?: string;
}

/** One buffered event. `data` is exactly the object written in the frame's `data:` line. */
export interface WorkbenchEvent {
  eventId: number;
  at: string;
  name: WorkbenchEventName;
  jobId: string;
  originSessionId: string;
  ancestorOriginSessionIds?: string[];
  sourceJobId?: string;
  data: Record<string, unknown>;
}

export interface WorkbenchEventFilter {
  originSessionId?: string;
  jobId?: string;
  /**
   * The workbench's configured origin allow-list (exactly the set `workbenchSource()` /
   * `workbenchAllowedOrigins()` uses). CONFIGURED MEANS RESTRICTING: any set — including an EMPTY one —
   * limits the view, so `allowedOrigins: []` hides every event instead of meaning "no restriction".
   *
   * It is judged ONLY by the EVENT'S OWN `originSessionId`; a delegation ancestor is never consulted,
   * because an allowed root must not re-expose a hidden child. A subscription that names a disallowed
   * origin therefore receives nothing, and its snapshot counts are zero.
   */
  allowedOrigins?: ReadonlySet<string>;
}

/** Counts a client needs at connect time; always computed by the gateway, never by the hub. */
export interface WorkbenchEventSnapshot {
  cursor: number;
  serverTime: string;
  activeTaskCount: number;
  pendingApprovalCount: number;
}

export interface WorkbenchEventStreamOptions {
  filter?: WorkbenchEventFilter;
  /** Events with an id strictly greater than this are replayed. */
  afterEventId?: number;
  /** `false` suppresses the `snapshot` first frame; the route defaults this to `true`. */
  includeSnapshot?: boolean;
  /**
   * The client sent an unparseable cursor (an invalid `Last-Event-ID`): say "resync required" instead
   * of silently replaying nothing, which would look to the client like "there were no missed events".
   */
  forceResync?: boolean;
  snapshot?: () => WorkbenchEventSnapshot;
}

export type WorkbenchEventOpenResult = 'opened' | 'too_many_streams' | 'closed';

export interface WorkbenchEventHubOptions {
  bufferSize?: number;
  maxStreams?: number;
  heartbeatMs?: number;
  now?: () => number;
}

interface Stream {
  res: ServerResponse;
  filter: WorkbenchEventFilter;
}

export class WorkbenchEventHub {
  private readonly bufferSize: number;
  private readonly maxStreams: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly buffer: WorkbenchEvent[] = [];
  private readonly streams = new Set<Stream>();
  private lastEventId = 0;
  private heartbeat?: NodeJS.Timeout;
  private closed = false;
  private everOpened = false;

  constructor(options: WorkbenchEventHubOptions = {}) {
    this.bufferSize = Math.max(1, Math.trunc(options.bufferSize ?? WORKBENCH_EVENT_BUFFER_SIZE));
    this.maxStreams = Math.max(1, Math.trunc(options.maxStreams ?? WORKBENCH_EVENT_MAX_STREAMS));
    this.heartbeatMs = Math.max(1, Math.trunc(options.heartbeatMs ?? WORKBENCH_EVENT_HEARTBEAT_MS));
    this.now = options.now ?? Date.now;
  }

  /** The newest event id the hub has ever assigned (0 before the first event). */
  get cursor(): number { return this.lastEventId; }
  /** Live stream count; the route uses it for the connection budget. */
  get streamCount(): number { return this.streams.size; }
  /**
   * True once any client has ever connected. The gateway uses it to skip its per-job event scan until
   * SSE is actually in use, so a deployment that never opens `/workbench/events` pays nothing, while a
   * client that reconnects later can still replay the gap it missed.
   */
  get active(): boolean { return this.everOpened; }
  /** A copy of the ring buffer, oldest first. Tests and the route's resync decision both read it. */
  snapshotBuffer(): WorkbenchEvent[] { return [...this.buffer]; }

  /** Append one event and fan it out to every matching stream. Never throws on a dead socket. */
  publish(input: WorkbenchEventInput): WorkbenchEvent {
    const eventId = ++this.lastEventId;
    const at = input.at ?? new Date(this.now()).toISOString();
    const data: Record<string, unknown> = { eventId, at, ...input.data };
    const event: WorkbenchEvent = {
      eventId, at, name: input.name, jobId: input.jobId, originSessionId: input.originSessionId,
      ...(input.ancestorOriginSessionIds ? { ancestorOriginSessionIds: [...input.ancestorOriginSessionIds] } : {}),
      ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
      data,
    };
    this.buffer.push(event);
    if (this.buffer.length > this.bufferSize) this.buffer.splice(0, this.buffer.length - this.bufferSize);
    for (const stream of [...this.streams]) {
      if (matchesFilter(event, stream.filter)) this.writeEvent(stream, event.name, event.data);
    }
    return event;
  }

  /**
   * Accept one SSE connection. Headers are written before the first frame; the caller must not write
   * anything to the response afterwards. The return value tells the route whether to answer 503.
   */
  open(req: IncomingMessage, res: ServerResponse, options: WorkbenchEventStreamOptions = {}): WorkbenchEventOpenResult {
    if (this.closed) return 'closed';
    if (this.streams.size >= this.maxStreams) return 'too_many_streams';
    const filter = options.filter ?? {};
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    this.everOpened = true;
    const stream: Stream = { res, filter };
    this.streams.add(stream);
    const forget = () => {
      this.streams.delete(stream);
      if (this.streams.size === 0) this.stopHeartbeat();
    };
    // Both sides are wired: a client that goes away closes `res`, and a half-open request closes
    // `req` without ever ending the response. `forget` is idempotent.
    res.on('close', forget);
    req.on('close', forget);
    this.ensureHeartbeat();
    // A cursor older than the oldest buffered event means the gap was evicted, and an unparseable
    // cursor means the client's position is unknown. Either way say so explicitly and do NOT replay a
    // partial tail as if it were complete: the client re-reads the REST projection instead.
    const stale = options.forceResync === true
      || (options.afterEventId !== undefined && this.cursorExpired(options.afterEventId));
    if (stale) {
      this.writeEvent(stream, 'resync_required', {
        cursor: this.lastEventId, reason: options.forceResync === true ? 'cursor_invalid' : 'cursor_expired',
      });
    }
    if (options.includeSnapshot !== false && options.snapshot) {
      this.writeEvent(stream, 'snapshot', { ...options.snapshot(), cursor: this.lastEventId });
    }
    if (!stale && options.afterEventId !== undefined) {
      for (const event of this.buffer) {
        if (event.eventId <= options.afterEventId) continue;
        if (matchesFilter(event, filter)) this.writeEvent(stream, event.name, event.data);
      }
    }
    return 'opened';
  }

  /** True when the client's cursor points at events the ring buffer no longer holds. */
  cursorExpired(afterEventId: number): boolean {
    const oldest = this.buffer[0]?.eventId ?? this.lastEventId + 1;
    return afterEventId < oldest - 1;
  }

  /**
   * End every stream and clear the heartbeat. Called from `server.close()` so a shutdown never waits
   * on an open SSE response, and from tests so the process exits without a lingering handle.
   */
  close(): void {
    this.closed = true;
    this.stopHeartbeat();
    for (const stream of [...this.streams]) this.endStream(stream);
    this.streams.clear();
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const stream of [...this.streams]) this.writeRaw(stream, ': ping\n\n');
    }, this.heartbeatMs);
    // A heartbeat must never be the reason a process stays alive.
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private writeEvent(stream: Stream, name: string, data: Record<string, unknown>): void {
    this.writeRaw(stream, `event: ${name}\ndata: ${serialize(data)}\n\n`);
  }

  private writeRaw(stream: Stream, chunk: string): void {
    if (!this.streams.has(stream)) return;
    try {
      stream.res.write(chunk);
    } catch {
      this.endStream(stream);
    }
  }

  private endStream(stream: Stream): void {
    this.streams.delete(stream);
    try { if (!stream.res.writableEnded) stream.res.end(); } catch { /* the socket is already gone */ }
  }
}

function serialize(value: unknown): string {
  try { return JSON.stringify(value) ?? '{}'; } catch { return '{}'; }
}

/** True when this event is in scope for the client's filter (AND semantics across both keys). */
export function matchesWorkbenchEventFilter(event: WorkbenchEvent, filter: WorkbenchEventFilter): boolean {
  return matchesFilter(event, filter);
}

function matchesFilter(event: WorkbenchEvent, filter: WorkbenchEventFilter): boolean {
  // The whitelist is checked FIRST and judged ONLY by the event's own origin, exactly like every REST
  // projection (`job.originSessionId`). An allowed ancestor must never widen the whitelist: a hidden
  // child of an allowed root stays hidden. A CONFIGURED but empty list therefore hides everything.
  const allowed = filter.allowedOrigins;
  if (allowed !== undefined && !allowed.has(event.originSessionId)) return false;
  // Subscription scope, unchanged: the caller's own origin also matches a descendant that names it as
  // an ancestor, so a chief still receives a multi-hop child's process_request / _resolved frames.
  const origin = filter.originSessionId;
  if (origin !== undefined && event.originSessionId !== origin && !(event.ancestorOriginSessionIds ?? []).includes(origin)) return false;
  const jobId = filter.jobId;
  if (jobId !== undefined && event.jobId !== jobId && event.sourceJobId !== jobId) return false;
  return true;
}
