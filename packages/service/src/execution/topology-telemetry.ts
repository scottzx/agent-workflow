/**
 * Task topology & routing telemetry foundation (PR-T1).
 *
 * This module owns the *data plane* only: it records causal edges between tasks, keeps the short
 * return-to-router window that makes a coordinator's "wake up and re-route" observable, and projects a
 * read-only topology view from ledger facts. It never dispatches work, never mutates a job and never
 * touches the gateway's primary storage health.
 *
 * Privacy contract (hard): a {@link TopologyEdge} carries identifiers, kinds, confidence, timestamps
 * and latency milliseconds ONLY. Prompt text, tool arguments, tokens, cookies or `.env` values can
 * never reach an edge: {@link sanitizeTopologyEdge} rebuilds every edge from an explicit whitelist, so
 * an extra key on an input object is dropped instead of persisted.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { AttemptMetrics, AttemptTiming, LedgerAttempt, LedgerJob } from './ledger.js';

// -------------------------------------------------------------------------------------------------
// Core model
// -------------------------------------------------------------------------------------------------

export const TOPOLOGY_EDGE_KINDS = ['decompose', 'return_to_router', 'reroute', 'handoff', 'cross_session_msg', 'review_of'] as const;
export type TopologyEdgeKind = (typeof TOPOLOGY_EDGE_KINDS)[number];

/**
 * Which edges mean "a task caused another task to run somewhere else" (used by the router ratio and
 * the `single_hop` shape test).
 *
 * `return_to_router` is deliberately NOT here: it is the completion callback of a task coming back to
 * its origin, not an outward routing decision. Counting it would (a) make a single-hop task stop
 * looking single-hop the moment its notice is delivered, and (b) credit a leaf worker that merely
 * reported back with a `routedOutCount` it never earned.
 */
export const ROUTING_EDGE_KINDS: readonly TopologyEdgeKind[] = ['decompose', 'reroute', 'handoff', 'review_of', 'cross_session_msg'];

export type TopologyConfidence = 'explicit' | 'inferred';

/**
 * One causal hop. Every field except the five required ones is optional because a given kind only
 * knows part of the story (`review_of` has no notice, `handoff` has no attempt, ...).
 */
export interface TopologyEdge {
  edgeId: string;
  traceId: string;
  kind: TopologyEdgeKind;
  confidence: TopologyConfidence;
  fromSessionId?: string;
  fromJobId?: string;
  fromAttemptId?: string;
  toSessionId?: string;
  toJobId?: string;
  toAttemptId?: string;
  noticeId?: string;
  messageId?: string;
  handoffId?: string;
  /** Milliseconds between the upstream anchor (notice created / attempt ended) and this hop. */
  latencyMs?: number;
  recordedAt: string;
}

export interface TelemetryEdgeFilter {
  traceId?: string;
  /** Matches `fromJobId` OR `toJobId`. */
  jobId?: string;
  limit?: number;
}

const edgeIdText = z.string().trim().min(1).max(512);
/** The optional gateway-side causal input; strict so a caller cannot smuggle an unknown key through. */
export const causedByInputSchema = z.object({
  traceId: edgeIdText.optional(),
  jobIds: z.array(edgeIdText).max(32).optional(),
  noticeIds: z.array(edgeIdText).max(32).optional(),
}).strict();
export type CausedByInput = z.output<typeof causedByInputSchema>;

/** A printable, bounded identifier/trace value: no control characters, no whitespace-only strings. */
export const telemetryTraceIdSchema = z.string().trim().min(1).max(512).refine(value => !/[\u0000-\u001f\u007f]/.test(value),
  'traceId must be a printable string');

export class TopologyTelemetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TopologyTelemetryError';
  }
}

const clone = <T>(value: T): T => structuredClone(value);
const isId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;

/**
 * Rebuild one edge from the whitelist. Required identity fields are validated; `latencyMs` is
 * coerced to a finite non-negative integer (a non-finite value is dropped rather than invented).
 * Any other key on `input` — prompt, token, tool args, `.env` contents — is never copied.
 */
export function sanitizeTopologyEdge(input: Partial<TopologyEdge> & Record<string, unknown>): TopologyEdge {
  if (!input || typeof input !== 'object') throw new TopologyTelemetryError('Topology edge must be an object');
  if (!isId(input.edgeId)) throw new TopologyTelemetryError('Topology edge requires a nonempty edgeId');
  if (!isId(input.traceId)) throw new TopologyTelemetryError('Topology edge requires a nonempty traceId');
  if (!TOPOLOGY_EDGE_KINDS.includes(input.kind as TopologyEdgeKind)) throw new TopologyTelemetryError('Topology edge requires a known kind');
  if (input.confidence !== 'explicit' && input.confidence !== 'inferred') throw new TopologyTelemetryError('Topology edge requires a known confidence');
  if (typeof input.recordedAt !== 'string' || !Number.isFinite(Date.parse(input.recordedAt))) {
    throw new TopologyTelemetryError('Topology edge requires an ISO recordedAt');
  }
  const optionalIds = (key: 'fromSessionId' | 'fromJobId' | 'fromAttemptId' | 'toSessionId' | 'toJobId' | 'toAttemptId'
    | 'noticeId' | 'messageId' | 'handoffId'): string | undefined => {
    const value = input[key];
    if (value === undefined) return undefined;
    if (!isId(value)) throw new TopologyTelemetryError(`Topology edge ${key} must be a nonempty bounded string`);
    return value;
  };
  let latencyMs: number | undefined;
  if (input.latencyMs !== undefined) {
    const value = Number(input.latencyMs);
    // External/stored values are filtered, never trusted: a non-finite latency carries no information.
    if (Number.isFinite(value)) latencyMs = Math.max(0, Math.round(value));
  }
  const edge: TopologyEdge = {
    edgeId: input.edgeId, traceId: input.traceId, kind: input.kind as TopologyEdgeKind,
    confidence: input.confidence, recordedAt: new Date(input.recordedAt).toISOString(),
  };
  for (const key of ['fromSessionId', 'fromJobId', 'fromAttemptId', 'toSessionId', 'toJobId', 'toAttemptId',
    'noticeId', 'messageId', 'handoffId'] as const) {
    const value = optionalIds(key);
    if (value !== undefined) edge[key] = value;
  }
  if (latencyMs !== undefined) edge.latencyMs = latencyMs;
  return edge;
}

/**
 * Deterministic edge identity over stable inputs, so re-recording the same causal hop (a retried
 * delivery, a repeated ack) yields the same `edgeId` and the store keeps exactly one edge.
 */
export function makeEdgeId(...parts: Array<string | number | undefined | null>): string {
  return createHash('sha256').update(JSON.stringify(parts.map(part => part ?? null))).digest('hex');
}

// -------------------------------------------------------------------------------------------------
// Attempt durations (pure, deterministic)
// -------------------------------------------------------------------------------------------------

export interface AttemptDurations {
  queueMs?: number;
  executionMs?: number;
  humanWaitMs: number;
  noticeDeliveryMs?: number;
  noticeAckMs?: number;
  totalMs?: number;
}

const msBetween = (from: string | undefined, to: string | undefined): number | undefined => {
  if (!from || !to) return undefined;
  const start = Date.parse(from), end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return Math.max(0, end - start);
};

/**
 * Derive the six-segment timing view. Every segment is non-negative; a missing anchor yields
 * `undefined` instead of a guessed zero, and `executionMs` subtracts the human wait that happened
 * *inside* the working window (the agent was blocked on a person, not executing).
 */
export function computeAttemptDurations(timing?: AttemptTiming): AttemptDurations {
  const humanWaitMs = Number.isFinite(timing?.humanWaitMs) ? Math.max(0, Math.round(timing!.humanWaitMs!)) : 0;
  const queueMs = msBetween(timing?.preparedAt, timing?.dispatchedAt ?? timing?.workingStartedAt);
  const rawExecution = msBetween(timing?.workingStartedAt, timing?.terminalAt);
  const executionMs = rawExecution === undefined ? undefined : Math.max(0, rawExecution - humanWaitMs);
  const noticeDeliveryMs = msBetween(timing?.terminalAt, timing?.noticeDeliveredAt);
  const noticeAckMs = msBetween(timing?.noticeDeliveredAt ?? timing?.terminalAt, timing?.noticeAckedAt);
  const totalMs = msBetween(timing?.preparedAt, timing?.noticeAckedAt ?? timing?.terminalAt ?? timing?.noticeDeliveredAt);
  return {
    ...(queueMs === undefined ? {} : { queueMs }),
    ...(executionMs === undefined ? {} : { executionMs }),
    humanWaitMs,
    ...(noticeDeliveryMs === undefined ? {} : { noticeDeliveryMs }),
    ...(noticeAckMs === undefined ? {} : { noticeAckMs }),
    ...(totalMs === undefined ? {} : { totalMs }),
  };
}

// -------------------------------------------------------------------------------------------------
// Return-to-router window
// -------------------------------------------------------------------------------------------------

export interface RoutingReturnInput {
  originSessionId: string;
  traceId: string;
  jobId: string;
  attemptId: string;
  noticeId: string;
  fromSessionId?: string;
  deliveredAt?: string;
  ackedAt?: string;
  /**
   * The Case the returning task belonged to, when it had one (PR-T4).
   *
   * A Case owns exactly one trace, so this is normally redundant with `traceId`. It is carried anyway
   * because it is the fact the dispatch-side filter is *allowed* to match on: a Case must only ever
   * inherit returns from its own Case, and comparing the Case identity is a stricter statement than
   * comparing a trace id that another Case could in principle have produced.
   */
  caseId?: string;
}

export interface RoutingReturnEntry {
  originSessionId: string;
  traceId: string;
  jobId: string;
  attemptId: string;
  noticeId: string;
  fromSessionId?: string;
  /** The Case of the returning task, when it had one (PR-T4). */
  caseId?: string;
  deliveredAt?: string;
  ackedAt?: string;
  /** When the tracker first saw this notice (the fallback anchor before any delivery fact). */
  recordedAt: string;
  consumedAt?: string;
}

export interface RoutingReturnCandidate extends RoutingReturnEntry {
  /** `ackedAt ?? deliveredAt ?? recordedAt`, in epoch ms: the instant this return became actionable. */
  anchorMs: number;
}

const DEFAULT_RETURN_WINDOW_MS = 30 * 60 * 1000;
const MAX_RETURNS_PER_ORIGIN = 64;

/**
 * Bounded, in-memory "a notice came back to the router and has not been re-dispatched yet" window.
 *
 * A coordinator's loop is only observable through this buffer: the notice arrives (delivered), the
 * owner acknowledges it, and the *next* dispatch by that same session inherits the trace and becomes
 * a `reroute` edge. Entries are idempotent per `(originSessionId, noticeId)` so a delivered-then-acked
 * pair is one entry, not two. Consuming never resurrects an entry: a later ack only fills `ackedAt`.
 */
export class RoutingReturnTracker {
  private readonly byOrigin = new Map<string, RoutingReturnEntry[]>();
  readonly windowMs: number;
  readonly maxPerOrigin: number;

  constructor(options: { windowMs?: number; maxPerOrigin?: number } = {}) {
    this.windowMs = Number.isFinite(options.windowMs) && options.windowMs! > 0 ? options.windowMs! : DEFAULT_RETURN_WINDOW_MS;
    this.maxPerOrigin = Number.isFinite(options.maxPerOrigin) && options.maxPerOrigin! > 0 ? Math.floor(options.maxPerOrigin!) : MAX_RETURNS_PER_ORIGIN;
  }

  /** Idempotent upsert keyed by `(originSessionId, noticeId)`; merges later delivery facts in place. */
  recordReturn(input: RoutingReturnInput): RoutingReturnEntry {
    const list = this.byOrigin.get(input.originSessionId) ?? [];
    this.byOrigin.set(input.originSessionId, list);
    let entry = list.find(item => item.noticeId === input.noticeId);
    if (entry) {
      // Merge the newer facts without touching consumption: an ack that arrives after the router has
      // already re-dispatched must not put the same notice back into the window.
      if (input.deliveredAt && !entry.deliveredAt) entry.deliveredAt = input.deliveredAt;
      if (input.ackedAt) entry.ackedAt = input.ackedAt;
      if (input.traceId) entry.traceId = input.traceId;
      if (input.caseId && !entry.caseId) entry.caseId = input.caseId;
      if (input.fromSessionId && !entry.fromSessionId) entry.fromSessionId = input.fromSessionId;
      return clone(entry);
    }
    entry = {
      originSessionId: input.originSessionId, traceId: input.traceId, jobId: input.jobId, attemptId: input.attemptId,
      noticeId: input.noticeId, recordedAt: new Date().toISOString(),
      ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
      ...(input.caseId ? { caseId: input.caseId } : {}),
      ...(input.deliveredAt ? { deliveredAt: input.deliveredAt } : {}),
      ...(input.ackedAt ? { ackedAt: input.ackedAt } : {}),
    };
    list.push(entry);
    this.trim(list);
    return clone(entry);
  }

  private anchorOf(entry: RoutingReturnEntry): number {
    const value = Date.parse(entry.ackedAt ?? entry.deliveredAt ?? entry.recordedAt);
    return Number.isFinite(value) ? value : Date.now();
  }

  private trim(list: RoutingReturnEntry[]): void {
    while (list.length > this.maxPerOrigin) {
      // Drop already-consumed entries first, then the oldest anchor: the window is a cache, not a log.
      const consumed = list.findIndex(entry => entry.consumedAt !== undefined);
      if (consumed >= 0) list.splice(consumed, 1);
      else list.splice(0, 1);
    }
  }

  /** Un-consumed entries whose anchor is still inside the window, oldest first. Never mutates. */
  peekForDispatch(originSessionId: string, nowMs: number = Date.now()): RoutingReturnCandidate[] {
    const list = this.byOrigin.get(originSessionId) ?? [];
    const output: RoutingReturnCandidate[] = [];
    for (const entry of list) {
      if (entry.consumedAt !== undefined) continue;
      const anchorMs = this.anchorOf(entry);
      if (anchorMs < nowMs - this.windowMs) continue;
      if (anchorMs > nowMs + this.windowMs) continue;
      output.push({ ...clone(entry), anchorMs });
    }
    return output.sort((a, b) => a.anchorMs - b.anchorMs || a.noticeId.localeCompare(b.noticeId));
  }

  /** Mark the given notices consumed (after a successful `ledger.prepare`), leaving others untouched. */
  markConsumed(originSessionId: string, noticeIds: readonly string[], nowMs: number = Date.now()): void {
    const list = this.byOrigin.get(originSessionId);
    if (!list) return;
    const consumedAt = new Date(nowMs).toISOString();
    for (const entry of list) if (noticeIds.includes(entry.noticeId) && entry.consumedAt === undefined) entry.consumedAt = consumedAt;
  }

  /**
   * Atomically take every actionable return for one dispatch. Concurrent returns (fan-in) all come
   * back in one ascending batch, which is exactly what a coordinator waking up to several notices sees.
   */
  consumeForDispatch(originSessionId: string, nowMs: number = Date.now()): RoutingReturnCandidate[] {
    const candidates = this.peekForDispatch(originSessionId, nowMs);
    if (candidates.length) this.markConsumed(originSessionId, candidates.map(entry => entry.noticeId), nowMs);
    return candidates;
  }

  /** Recent return facts for one notice, consumed or not (explicit `causedBy.noticeIds` lookup). */
  peekNotice(originSessionId: string, noticeId: string): RoutingReturnCandidate | undefined {
    const entry = (this.byOrigin.get(originSessionId) ?? []).find(item => item.noticeId === noticeId);
    return entry ? { ...clone(entry), anchorMs: this.anchorOf(entry) } : undefined;
  }

  /** Convenience view for callers that only need the trace identity behind a notice. */
  peekTraceIdForNotice(originSessionId: string, noticeId: string): { traceId: string; jobId: string; attemptId: string; fromSessionId?: string; anchorAt: string } | undefined {
    const entry = this.peekNotice(originSessionId, noticeId);
    if (!entry) return undefined;
    return { traceId: entry.traceId, jobId: entry.jobId, attemptId: entry.attemptId,
      ...(entry.fromSessionId ? { fromSessionId: entry.fromSessionId } : {}), anchorAt: new Date(entry.anchorMs).toISOString() };
  }

  /** Test/ops helper: how many entries an origin still holds (consumed entries included). */
  size(originSessionId: string): number { return (this.byOrigin.get(originSessionId) ?? []).length; }
}

// -------------------------------------------------------------------------------------------------
// Edge storage (JSONL or SQLite proxy) — fail-open, never blocks a dispatch
// -------------------------------------------------------------------------------------------------

export interface TelemetrySqliteStore {
  appendEdge(edge: TopologyEdge): void;
  queryEdges(filter?: TelemetryEdgeFilter): TopologyEdge[];
}

export interface TelemetryEdgeStoreOptions {
  stateDirectory: string;
  sqliteStore?: TelemetrySqliteStore;
  /** Overridable for tests; defaults to the state directory's `telemetry-edges.jsonl`. */
  fileName?: string;
}

/**
 * Append-only edge sink. Telemetry is strictly best-effort: a full disk, a corrupt JSONL line or a
 * closed SQLite handle must never fail a task dispatch or a notice delivery, so every write is
 * wrapped and degraded to one sanitized warning line.
 */
export class TelemetryEdgeStore {
  private readonly file: string;
  private readonly sqliteStore?: TelemetrySqliteStore;
  private readonly known = new Set<string>();
  /** Test/ops counter: how many appends were refused or failed (always fail-open). */
  failures = 0;

  constructor(options: TelemetryEdgeStoreOptions) {
    this.file = path.join(options.stateDirectory, options.fileName ?? 'telemetry-edges.jsonl');
    this.sqliteStore = options.sqliteStore;
    if (!this.sqliteStore) this.loadExisting();
  }

  private loadExisting(): void {
    try {
      if (!existsSync(this.file)) return;
      const lines = readFileSync(this.file, 'utf8').split('\n');
      let skipped = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const edge = sanitizeTopologyEdge(JSON.parse(trimmed) as Record<string, unknown>);
          this.known.add(edge.edgeId);
        } catch { skipped++; }
      }
      if (skipped) console.warn(`[topology-telemetry] skipped ${skipped} unreadable telemetry edge line(s)`);
    } catch (error) {
      console.warn(`[topology-telemetry] could not load telemetry edges: ${errorText(error)}`);
    }
  }

  /** Record one edge. Idempotent per `edgeId`; every failure is swallowed after a warning. */
  append(edge: TopologyEdge): boolean {
    try {
      const clean = sanitizeTopologyEdge(edge as unknown as Record<string, unknown>);
      if (this.known.has(clean.edgeId)) return false;
      if (this.sqliteStore) this.sqliteStore.appendEdge(clean);
      else {
        mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        appendFileSync(this.file, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      this.known.add(clean.edgeId);
      return true;
    } catch (error) {
      this.failures++;
      console.warn(`[topology-telemetry] telemetry edge dropped: ${errorText(error)}`);
      return false;
    }
  }

  /** Read edges for one trace (or one job), oldest first. A read failure yields an empty list. */
  query(filter: TelemetryEdgeFilter = {}): TopologyEdge[] {
    try {
      if (this.sqliteStore) return this.sqliteStore.queryEdges(filter).map(edge => sanitizeTopologyEdge(edge as unknown as Record<string, unknown>));
      if (!existsSync(this.file)) return [];
      const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.max(0, Math.floor(filter.limit)) : undefined;
      const output: TopologyEdge[] = [];
      for (const line of readFileSync(this.file, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let edge: TopologyEdge;
        try { edge = sanitizeTopologyEdge(JSON.parse(trimmed) as Record<string, unknown>); }
        catch { continue; }
        if (filter.traceId !== undefined && edge.traceId !== filter.traceId) continue;
        if (filter.jobId !== undefined && edge.fromJobId !== filter.jobId && edge.toJobId !== filter.jobId) continue;
        output.push(edge);
      }
      output.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt) || a.edgeId.localeCompare(b.edgeId));
      return limit === undefined ? output : output.slice(0, limit);
    } catch (error) {
      console.warn(`[topology-telemetry] telemetry query failed: ${errorText(error)}`);
      return [];
    }
  }
}

/** One sanitized line: never echoes a value, only the error's class/message head. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

// -------------------------------------------------------------------------------------------------
// Pure projection
// -------------------------------------------------------------------------------------------------

export type TraceShape = 'single_hop' | 'sequential' | 'parallel_fanout' | 'rework_loop' | 'hybrid_dag';

export interface TraceAttemptNode {
  attemptId: string;
  executionStatus: string;
  submissionStatus: string;
  sessionId?: string;
  previousAttemptId?: string;
  timing?: AttemptTiming;
  durations: AttemptDurations;
  /** Authoritative host usage for this round (PR-T2). Absent when the host reported nothing. */
  metrics?: AttemptMetrics;
}

export interface TraceJobNode {
  jobId: string;
  traceId: string;
  originSessionId: string;
  executionStatus: string;
  targetId: string;
  title?: string;
  parentJobId?: string;
  createdAt?: string;
  updatedAt: string;
  attempts: TraceAttemptNode[];
}

export interface ConcurrencyGroup {
  /** `origin:<sessionId>` or `parent:<jobId>`. */
  key: string;
  scope: 'origin' | 'parent';
  jobIds: string[];
  startMs: number;
  endMs: number;
  maxConcurrency: number;
}

export interface TraceTimingSummary {
  jobs: number;
  attempts: number;
  earliestPreparedAt?: string;
  latestTerminalAt?: string;
  /** Wall clock of the whole trace (earliest start → latest end), in ms. */
  traceWallMs?: number;
  queueMs: number;
  executionMs: number;
  humanWaitMs: number;
  noticeDeliveryMs: number;
  noticeAckMs: number;
  /** How many attempts still have no terminal timestamp. */
  openAttempts: number;
}

export interface SessionRoleProfile {
  sessionId: string;
  executedAttempts: number;
  executedMs: number;
  /**
   * Provider-reported prompt-side tokens its own attempts consumed (PR-T2): uncached input plus cache
   * reads and writes. Output tokens are billed separately and are NOT included, so this is a
   * prompt-cost figure, not a combined total — compare it against `outputTokens` per attempt when both
   * sides matter. 0 when no host reported any.
   */
  executedTokens: number;
  /** Authoritative spend of its own attempts in USD, when every contributing attempt reported one. */
  executedCostUsd?: number;
  /** Distinct attempts this session caused to run somewhere else (or handed to another session). */
  routedOutCount: number;
  /** Execution milliseconds of the attempts it routed out, when they have a duration. */
  delegatedMs: number;
  /** Authoritative spend of the attempts it routed out, when every contributing attempt reported one. */
  delegatedCostUsd?: number;
  /**
   * Coordination share in [0, 1]:
   *   - 0 when it routed nothing out (a single-hop task is NOT a router, even when it dispatched itself);
   *   - 1 when it only coordinated (no attempt of its own ran);
   *   - `delegatedMs / (executedMs + delegatedMs)` otherwise, falling back to
   *     `routedOutCount / (executedAttempts + routedOutCount)` when no duration is available.
   */
  routerRatio: number;
  /** Display enrichment (PR-T7): set by the gateway, read by the spectrum and role panels. Optional. */
  sessionTitle?: string;
  workspacePath?: string;
  workspaceLabel?: string;
}

export interface TraceTopologyProjection {
  traceId: string;
  nodes: TraceJobNode[];
  edges: TopologyEdge[];
  concurrencyGroups: ConcurrencyGroup[];
  maxConcurrency: number;
  shape: TraceShape;
  parallelSpeedup?: number;
  /**
   * The same fan-out measured in money instead of wall clock (PR-T2):
   * `childrenCostUsdSum / traceWallMs`, i.e. authoritative spend per wall-clock millisecond of the
   * trace.
   *
   * Unit: **USD per millisecond** (USD/ms), NOT a dimensionless ratio — it is the money counterpart of
   * `parallelSpeedup`, whose unit is ms/ms. Both use the same denominator (`traceWallMs`), so the two
   * readings stay comparable side by side: one answers "how much child work per elapsed ms", the other
   * "how much money per elapsed ms". Read it as money density, never as a multiplier: a value of
   * `0.0004` means 0.4 USD per second of trace wall clock.
   *
   * The field name keeps PR-T2's published contract; only this comment documents the dimension.
   * Absent when no child reported a cost, or when the trace has no positive wall clock — never a
   * guessed zero.
   */
  costSpeedup?: number;
  /** Authoritative spend of the whole trace in USD, when every attempt reported a cost. */
  totalCostUsd?: number;
  /** Provider-reported prompt-side tokens of the whole trace (input + cache), when any attempt reported them. */
  totalTokens: number;
  timingSummary: TraceTimingSummary;
  sessionProfiles: SessionRoleProfile[];
  /**
   * Human-readable display enrichment (PR-T7). These are OPTIONAL because the pure projection does not
   * have a session journal or a case store: they are attached by the gateway after it resolves the
   * trace's working directory, coordinator session and titles. The list/detail panels fall back to
   * ids when absent.
   */
  /** Preferred display title: the trace's Case title, the root job's title, or the coordinator session title. */
  title?: string;
  /** Canonical main-workspace path the trace's coordinator ran in (worktrees folded into their main repo). */
  workspacePath?: string;
  /** `basename(workspacePath)`; the label the list groups by. */
  workspaceLabel?: string;
  /** How many distinct git worktrees were folded into `workspacePath` (0 or more). */
  mergedWorktreeCount?: number;
  /** The session id chosen as this trace's "main coordinator" (the PM). */
  coordinatorSessionId?: string;
  /** The coordinator session's title, when the journal has one. */
  coordinatorSessionTitle?: string;
  /** Readable titles for the coordinator session and every collaborator/peer session, non-empty only. */
  sessionTitles?: Record<string, string>;
}

export interface ProjectTraceInput {
  traceId: string;
  jobs: readonly LedgerJob[];
  attempts: readonly LedgerAttempt[];
  edges: readonly TopologyEdge[];
}

// -------------------------------------------------------------------------------------------------
// Read-only aggregation for the HTTP/UI layer (PR-T3)
//
// These functions add NO new measurement: every number below is either read straight off a
// {@link TraceTopologyProjection} or summed from one. PR-T3's routes and the workbench panels call
// them so the list, the detail and the session spectrum can never disagree with `projectTraceTopology`.
// They are pure: no I/O, no clock, no ledger access, and they never invent a zero for an unknown.
// -------------------------------------------------------------------------------------------------

/** One trace as the list route and the list panel show it: identifiers, counts, money and the shape. */
export interface TraceSummary {
  traceId: string;
  /** Earliest attempt start of the trace; absent when no attempt has a start anchor yet. */
  startedAt?: string;
  /** Latest attempt end of the trace; absent while a round is still open. */
  endedAt?: string;
  /** Whole-trace wall clock in ms (earliest start → latest end), when both ends exist. */
  traceWallMs?: number;
  jobs: number;
  attempts: number;
  maxConcurrency: number;
  shape: TraceShape;
  /** Child execution ms per wall-clock ms; the time口径, absent when it cannot be measured. */
  parallelSpeedup?: number;
  /** Child spend per wall-clock ms in **USD/ms**; absent when nothing priced. */
  costSpeedup?: number;
  /** Prompt-side tokens (input + cache) of the whole trace. */
  totalTokens: number;
  /** Authoritative spend of the whole trace, only when every attempt priced itself. */
  totalCostUsd?: number;
  /** Distinct sessions that took part in the trace. */
  sessions: number;
  /** How many attempts still have no terminal timestamp. */
  openAttempts: number;
  /** Newest recorded edge timestamp of the trace, when it has edges. */
  lastEdgeAt?: string;
  /** Display enrichment (PR-T7): forwarded verbatim from the projection. */
  title?: string;
  workspacePath?: string;
  workspaceLabel?: string;
  mergedWorktreeCount?: number;
  coordinatorSessionId?: string;
  coordinatorSessionTitle?: string;
  sessionTitles?: Record<string, string>;
}

/**
 * Project one already-computed topology into the list shape.
 *
 * A trace with zero attempts (a job that never ran, or an edge-only trace) still reports its identity,
 * shape and session count, but every measured value stays absent instead of becoming a measured zero.
 */
export function summarizeTraceTopology(projection: TraceTopologyProjection): TraceSummary {
  const { timingSummary } = projection;
  const startedAt = timingSummary.earliestPreparedAt, endedAt = timingSummary.latestTerminalAt;
  // `projectTraceTopology` already computed the wall clock (earliest start → latest end) from the same
  // two anchors, so reuse it instead of re-deriving a second, potentially divergent value.
  const traceWallMs = timingSummary.traceWallMs;
  const lastEdge = projection.edges.reduce<number | undefined>((latest, edge) => {
    const at = Date.parse(edge.recordedAt);
    if (!Number.isFinite(at)) return latest;
    return latest === undefined ? at : Math.max(latest, at);
  }, undefined);
  return {
    traceId: projection.traceId,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(traceWallMs === undefined ? {} : { traceWallMs }),
    jobs: timingSummary.jobs,
    attempts: timingSummary.attempts,
    maxConcurrency: projection.maxConcurrency,
    shape: projection.shape,
    ...(projection.parallelSpeedup === undefined ? {} : { parallelSpeedup: projection.parallelSpeedup }),
    ...(projection.costSpeedup === undefined ? {} : { costSpeedup: projection.costSpeedup }),
    totalTokens: projection.totalTokens,
    ...(projection.totalCostUsd === undefined ? {} : { totalCostUsd: projection.totalCostUsd }),
    sessions: projection.sessionProfiles.length,
    openAttempts: timingSummary.openAttempts,
    ...(lastEdge === undefined ? {} : { lastEdgeAt: new Date(lastEdge).toISOString() }),
    // PR-T7 display enrichment is copied verbatim so the list row never disagrees with the detail.
    ...(projection.title === undefined ? {} : { title: projection.title }),
    ...(projection.workspacePath === undefined ? {} : { workspacePath: projection.workspacePath }),
    ...(projection.workspaceLabel === undefined ? {} : { workspaceLabel: projection.workspaceLabel }),
    ...(projection.mergedWorktreeCount === undefined ? {} : { mergedWorktreeCount: projection.mergedWorktreeCount }),
    ...(projection.coordinatorSessionId === undefined ? {} : { coordinatorSessionId: projection.coordinatorSessionId }),
    ...(projection.coordinatorSessionTitle === undefined ? {} : { coordinatorSessionTitle: projection.coordinatorSessionTitle }),
    ...(projection.sessionTitles === undefined ? {} : { sessionTitles: projection.sessionTitles }),
  };
}

/**
 * Newest-first ordering for the trace list: last activity, then trace id.
 *
 * "Last activity" is the newest fact the trace itself carries — the latest terminal timestamp, the
 * newest edge, or (for a trace that has not ended) its start — never the wall clock at request time.
 */
export function compareTraceSummaryRecency(a: TraceSummary, b: TraceSummary): number {
  const at = (summary: TraceSummary): number => {
    for (const value of [summary.endedAt, summary.lastEdgeAt, summary.startedAt]) {
      const parsed = value === undefined ? Number.NaN : Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return Number.NEGATIVE_INFINITY;
  };
  return at(b) - at(a) || a.traceId.localeCompare(b.traceId);
}

/** One session's row in the cross-trace spectrum. Sums only; no ratio is recomputed from raw attempts. */
export interface SessionSpectrumEntry {
  sessionId: string;
  /** How many traces this session appears in. */
  traces: number;
  /** Attempts the session executed itself, summed over those traces. */
  executedAttempts: number;
  executedMs: number;
  executedTokens: number;
  /**
   * Only reported when this session executed at least one attempt AND every contributing trace priced
   * that work. A session that executed nothing keeps the field ABSENT (not `0`), exactly like the
   * per-trace {@link SessionRoleProfile} and PR-T2's S6 rule: "no work" is not "measured to be free".
   */
  executedCostUsd?: number;
  /** Distinct attempts it caused to run elsewhere (or handed over), summed over those traces. */
  routedOutCount: number;
  delegatedMs: number;
  /** Same rule as {@link executedCostUsd}: absent when nothing was routed out, or when any hop was unpriced. */
  delegatedCostUsd?: number;
  /**
   * Coordination share in [0, 1] for the aggregated window.
   *
   * Recomputed from the summed milliseconds (or the summed counts when no duration exists), NOT averaged
   * over the per-trace ratios: a long trace must weigh more than a short one. A session that routed
   * nothing out is 0 even when it appears in many traces, which keeps F5's single-hop boundary intact.
   */
  routerRatio: number;
  /** Newest trace activity this session took part in, for stable ordering. */
  lastSeenAt?: string;
  /** A human title for this session from its DSH journal, when one was found (PR-T7). */
  sessionTitle?: string;
  /** Canonical workspace this session's coordinator ran in (optional display enrichment). */
  workspacePath?: string;
  /** `basename(workspacePath)`; the label the spectrum shows beside a session. */
  workspaceLabel?: string;
}

/** What one trace contributes to the spectrum: its identity, its recency and its own per-session rows. */
export interface SessionSpectrumInput {
  traceId: string;
  summary: TraceSummary;
  sessionProfiles: readonly SessionRoleProfile[];
}

export interface SessionSpectrum {
  sessions: SessionSpectrumEntry[];
  /** How many traces the aggregation actually covered. */
  traces: number;
  /** The traces behind the numbers, newest first; the UI links straight to the detail route. */
  traceIds: string[];
}

/**
 * Fold per-trace session profiles into one cross-trace spectrum.
 *
 * Cost stays `undefined` unless every contributing trace reported it: summing a partial set would
 * understate the spend, exactly as `projectTraceTopology` refuses a partial trace total. Token counts
 * add up whenever any host reported them, because a token sum is a lower bound, not a price.
 */
export function aggregateSessionSpectrum(inputs: readonly SessionSpectrumInput[]): SessionSpectrum {
  const ordered = [...inputs].sort((a, b) => compareTraceSummaryRecency(a.summary, b.summary) || a.traceId.localeCompare(b.traceId));
  const byId = new Map<string, SessionSpectrumEntry>();
  /** Cost is withheld for a session when any contributing trace could not price its side. */
  const unpricedExecuted = new Set<string>(), unpricedDelegated = new Set<string>();
  const seenTraces = new Map<string, number>();
  for (const input of ordered) {
    const lastSeenAt = input.summary.endedAt ?? input.summary.lastEdgeAt ?? input.summary.startedAt;
    for (const profile of input.sessionProfiles) {
      let entry = byId.get(profile.sessionId);
      if (!entry) {
        entry = {
          sessionId: profile.sessionId, traces: 0, executedAttempts: 0, executedMs: 0, executedTokens: 0,
          routedOutCount: 0, delegatedMs: 0, routerRatio: 0,
          // PR-T7 display enrichment: seeded from the FIRST (most recently active) profile that names this
          // session, so the spectrum row is not a bare `sessionId`.
          ...(profile.sessionTitle ? { sessionTitle: profile.sessionTitle } : {}),
          ...(profile.workspacePath ? { workspacePath: profile.workspacePath } : {}),
          ...(profile.workspaceLabel ? { workspaceLabel: profile.workspaceLabel } : {}),
        };
        byId.set(profile.sessionId, entry);
      }
      const traces = (seenTraces.get(profile.sessionId) ?? 0) + 1;
      seenTraces.set(profile.sessionId, traces);
      entry.traces = traces;
      entry.executedAttempts += profile.executedAttempts;
      entry.executedMs += Math.max(0, profile.executedMs);
      entry.executedTokens += Math.max(0, profile.executedTokens);
      entry.routedOutCount += profile.routedOutCount;
      entry.delegatedMs += Math.max(0, profile.delegatedMs);
      // Only a side that actually did work can be "unpriced". A profile with no attempt of its own
      // (or no routed-out hop) reports no cost for that side at all, which is the single-trace
      // `SessionRoleProfile` contract — so it must not poison the aggregate with a false "unknown".
      if (profile.executedCostUsd === undefined) {
        if (profile.executedAttempts > 0) unpricedExecuted.add(profile.sessionId);
      } else entry.executedCostUsd = (entry.executedCostUsd ?? 0) + profile.executedCostUsd;
      if (profile.delegatedCostUsd === undefined) {
        if (profile.routedOutCount > 0) unpricedDelegated.add(profile.sessionId);
      } else entry.delegatedCostUsd = (entry.delegatedCostUsd ?? 0) + profile.delegatedCostUsd;
      if (lastSeenAt !== undefined && (entry.lastSeenAt === undefined || lastSeenAt > entry.lastSeenAt)) entry.lastSeenAt = lastSeenAt;
    }
  }
  for (const entry of byId.values()) {
    // Same rule as the per-trace `SessionRoleProfile` (PR-T2 S6/S7): money is reported ONLY when the
    // side actually ran and every contributing attempt priced it. A session that executed nothing has
    // no executed cost — never a written `0`, which would claim "measured to be free" — and a value a
    // contributing profile really reported is never overwritten by such a placeholder.
    if (unpricedExecuted.has(entry.sessionId)) delete entry.executedCostUsd;
    if (unpricedDelegated.has(entry.sessionId)) delete entry.delegatedCostUsd;
    if (entry.routedOutCount === 0) { entry.routerRatio = 0; continue; }
    const denominator = entry.executedMs + entry.delegatedMs;
    const ratio = denominator > 0
      ? entry.delegatedMs / denominator
      : entry.routedOutCount / (entry.executedAttempts + entry.routedOutCount);
    entry.routerRatio = Math.min(1, Math.max(0, ratio));
  }
  // Most-coordinating first, then the busiest, then a stable id order.
  const sessions = [...byId.values()].sort((a, b) => b.routerRatio - a.routerRatio
    || (b.executedAttempts + b.routedOutCount) - (a.executedAttempts + a.routedOutCount)
    || a.sessionId.localeCompare(b.sessionId));
  return { sessions, traces: ordered.length, traceIds: ordered.map(input => input.traceId) };
}

/** Whole-spectrum totals the panel shows above the per-session rows. */
export interface SessionSpectrumTotals {
  sessions: number;
  executedAttempts: number;
  executedMs: number;
  executedTokens: number;
  executedCostUsd?: number;
  routedOutCount: number;
  delegatedMs: number;
  delegatedCostUsd?: number;
  /** Coordination share of the whole window; 0 when nothing was routed. */
  routerRatio: number;
}

/** Roll a spectrum up into one line of totals, keeping the same "unknown is not zero" cost rule. */
export function summarizeSessionSpectrum(spectrum: SessionSpectrum): SessionSpectrumTotals {
  let executedAttempts = 0, executedMs = 0, executedTokens = 0, routedOutCount = 0, delegatedMs = 0;
  let executedCostSum = 0, delegatedCostSum = 0;
  // PR-T4 (CR R1): "priced" has to mean "at least one row really reported a price", not "no row
  // contradicted one". The old flags started at `true` and were only cleared by a row that DID work and
  // had no price, so an all-zero window — no execution at all, or a spectrum whose rows were all
  // placeholders — reported a fabricated `0` for the side nobody measured. That is exactly the S6 claim
  // ("measured to be free") this module refuses everywhere else. Each side now tracks whether it saw a
  // real price AND whether it saw a side that owed one but withheld it.
  let executedPriced = false, delegatedPriced = false;
  let executedUnpriced = false, delegatedUnpriced = false;
  for (const entry of spectrum.sessions) {
    executedAttempts += entry.executedAttempts;
    executedMs += entry.executedMs;
    executedTokens += entry.executedTokens;
    routedOutCount += entry.routedOutCount;
    delegatedMs += entry.delegatedMs;
    if (entry.executedCostUsd === undefined) {
      // A session that did no work on this side owes no price, so it neither prices nor withholds it.
      if (entry.executedAttempts > 0) executedUnpriced = true;
    } else { executedCostSum += entry.executedCostUsd; executedPriced = true; }
    if (entry.delegatedCostUsd === undefined) {
      if (entry.routedOutCount > 0) delegatedUnpriced = true;
    } else { delegatedCostSum += entry.delegatedCostUsd; delegatedPriced = true; }
  }
  const denominator = executedMs + delegatedMs;
  const routerRatio = routedOutCount === 0 ? 0 : Math.min(1, Math.max(0, denominator > 0
    ? delegatedMs / denominator : routedOutCount / (executedAttempts + routedOutCount)));
  return {
    sessions: spectrum.sessions.length,
    executedAttempts,
    executedMs,
    executedTokens,
    // Reported only when the side really priced something and nothing on it was withheld.
    ...(executedPriced && !executedUnpriced ? { executedCostUsd: executedCostSum } : {}),
    routedOutCount,
    delegatedMs,
    ...(delegatedPriced && !delegatedUnpriced ? { delegatedCostUsd: delegatedCostSum } : {}),
    routerRatio,
  };
}

interface Interval { jobId: string; startMs: number; endMs: number }

const executorSessionOf = (job: LedgerJob | undefined, attempt: LedgerAttempt): string | undefined =>
  attempt.backendRunRef?.sessionId ?? job?.sessions?.[attempt.sessionRole ?? 'executor']?.sessionId
  ?? job?.sessions?.executor?.sessionId;

const attemptStartMs = (attempt: LedgerAttempt): number | undefined => {
  const value = Date.parse(attempt.timing?.dispatchedAt ?? attempt.timing?.preparedAt ?? attempt.createdAt ?? '');
  return Number.isFinite(value) ? value : undefined;
};

const attemptEndMs = (attempt: LedgerAttempt): number | undefined => {
  const value = Date.parse(attempt.timing?.terminalAt ?? '');
  return Number.isFinite(value) ? value : undefined;
};

function intervalsOf(job: LedgerJob, attempts: readonly LedgerAttempt[]): Interval | undefined {
  let start = Number.POSITIVE_INFINITY, end = Number.NEGATIVE_INFINITY, open = false;
  for (const attempt of attempts) {
    const from = attemptStartMs(attempt);
    if (from === undefined) continue;
    start = Math.min(start, from);
    const to = attemptEndMs(attempt);
    if (to === undefined) open = true; else end = Math.max(end, to);
  }
  if (!Number.isFinite(start)) return undefined;
  if (open || !Number.isFinite(end)) end = Number.POSITIVE_INFINITY;
  if (end < start) end = start;
  void job;
  return { jobId: job.jobId, startMs: start, endMs: end };
}

/** Max simultaneously open intervals; end is exclusive so a hand-off at the same ms is not overlap. */
function maxConcurrent(intervals: readonly Interval[]): number {
  const events: Array<{ at: number; delta: number }> = [];
  for (const interval of intervals) {
    events.push({ at: interval.startMs, delta: 1 });
    if (Number.isFinite(interval.endMs)) events.push({ at: interval.endMs, delta: -1 });
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let current = 0, best = 0;
  for (const event of events) { current += event.delta; if (current > best) best = current; }
  return best;
}

/** Maximal overlapping components of one sibling scope, keeping only groups of at least two jobs. */
function overlapComponents(intervals: readonly Interval[]): Interval[][] {
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs || a.jobId.localeCompare(b.jobId));
  const components: Interval[][] = [];
  let current: Interval[] = [];
  let reach = Number.NEGATIVE_INFINITY;
  for (const interval of sorted) {
    if (current.length && interval.startMs >= reach) { components.push(current); current = []; reach = Number.NEGATIVE_INFINITY; }
    current.push(interval);
    reach = Math.max(reach, interval.endMs);
  }
  if (current.length) components.push(current);
  return components.filter(component => component.length >= 2);
}

export function projectTraceTopology(input: ProjectTraceInput): TraceTopologyProjection {
  const { traceId } = input;
  const jobs = [...input.jobs];
  const jobById = new Map(jobs.map(job => [job.jobId, job] as const));
  // Async Todo v1: the dedicated aggregate `queue_delivery` attempt is a DELIVERY record, not a round
  // the model ran. Counting it would inflate `attempts`, add an unpriced cost sample and make the
  // executor session look like it executed one more round, so it is excluded at the single source.
  const attempts = input.attempts.filter(attempt => attempt.operation !== 'queue_delivery');
  const attemptsByJob = new Map<string, LedgerAttempt[]>();
  for (const attempt of attempts) {
    const list = attemptsByJob.get(attempt.jobId) ?? [];
    list.push(attempt);
    attemptsByJob.set(attempt.jobId, list);
  }

  // ----- nodes ------------------------------------------------------------------------------------
  const nodes: TraceJobNode[] = jobs
    .map(job => ({
      jobId: job.jobId,
      traceId: job.traceId ?? job.jobId,
      originSessionId: job.originSessionId,
      executionStatus: job.executionStatus,
      targetId: job.targetId,
      ...(job.title ? { title: job.title } : {}),
      ...(job.parentJobRef ? { parentJobId: job.parentJobRef.jobId } : {}),
      ...(job.createdAt ? { createdAt: job.createdAt } : {}),
      updatedAt: job.updatedAt,
      attempts: [...(attemptsByJob.get(job.jobId) ?? [])]
        .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.attemptId.localeCompare(b.attemptId))
        .map(attempt => ({
          attemptId: attempt.attemptId,
          executionStatus: attempt.executionStatus,
          submissionStatus: attempt.submissionStatus,
          ...(executorSessionOf(job, attempt) ? { sessionId: executorSessionOf(job, attempt)! } : {}),
          ...(attempt.previousAttemptId ? { previousAttemptId: attempt.previousAttemptId } : {}),
          ...(attempt.timing ? { timing: clone(attempt.timing) } : {}),
          durations: computeAttemptDurations(attempt.timing),
          ...(attempt.metrics ? { metrics: clone(attempt.metrics) } : {}),
        })),
    }))
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId));

  // ----- concurrency ------------------------------------------------------------------------------
  const intervals: Interval[] = [];
  for (const job of jobs) {
    const interval = intervalsOf(job, attemptsByJob.get(job.jobId) ?? []);
    if (interval) intervals.push(interval);
  }
  const maxConcurrency = jobs.length ? Math.max(1, maxConcurrent(intervals)) : 0;
  const intervalById = new Map(intervals.map(interval => [interval.jobId, interval] as const));
  const groups: ConcurrencyGroup[] = [];
  const scopes = new Map<string, { scope: 'origin' | 'parent'; jobIds: string[] }>();
  for (const job of jobs) {
    const originKey = `origin:${job.originSessionId}`;
    const parentKey = job.parentJobRef ? `parent:${job.parentJobRef.jobId}` : undefined;
    for (const [key, scope] of [[originKey, 'origin'], ...(parentKey ? [[parentKey, 'parent']] : [])] as Array<[string, 'origin' | 'parent']>) {
      const bucket = scopes.get(key) ?? { scope, jobIds: [] };
      bucket.jobIds.push(job.jobId);
      scopes.set(key, bucket);
    }
  }
  const seenGroups = new Set<string>();
  for (const [key, bucket] of scopes) {
    const members = bucket.jobIds.map(id => intervalById.get(id)).filter((value): value is Interval => value !== undefined);
    for (const component of overlapComponents(members)) {
      const jobIds = component.map(item => item.jobId).sort();
      const signature = jobIds.join('\u0000');
      if (seenGroups.has(signature)) continue;
      seenGroups.add(signature);
      groups.push({ key, scope: bucket.scope, jobIds, startMs: Math.min(...component.map(item => item.startMs)),
        endMs: Math.max(...component.map(item => item.endMs)), maxConcurrency: maxConcurrent(component) });
    }
  }
  groups.sort((a, b) => a.startMs - b.startMs || a.key.localeCompare(b.key));

  // ----- timing summary ---------------------------------------------------------------------------
  let earliest: number | undefined, latest: number | undefined, openAttempts = 0;
  let queueMs = 0, executionMs = 0, humanWaitMs = 0, noticeDeliveryMs = 0, noticeAckMs = 0;
  let attemptCount = 0;
  // Whole-trace usage accumulators (PR-T2). Tokens add up whenever any host reported them; money is
  // only reported when every attempt priced itself, because a partial sum would understate the spend.
  let totalCostUsdSum = 0, totalCostIncomplete = false, totalTokens = 0;
  for (const job of jobs) {
    for (const attempt of attemptsByJob.get(job.jobId) ?? []) {
      attemptCount++;
      const durations = computeAttemptDurations(attempt.timing);
      queueMs += durations.queueMs ?? 0;
      executionMs += durations.executionMs ?? 0;
      humanWaitMs += durations.humanWaitMs;
      noticeDeliveryMs += durations.noticeDeliveryMs ?? 0;
      noticeAckMs += durations.noticeAckMs ?? 0;
      const start = attemptStartMs(attempt), end = attemptEndMs(attempt);
      if (start !== undefined) earliest = earliest === undefined ? start : Math.min(earliest, start);
      if (end !== undefined) latest = latest === undefined ? end : Math.max(latest, end);
      if (end === undefined) openAttempts++;
      // Whole-trace usage (PR-T2): tokens add up whenever any host reported them; money only when
      // every attempt priced itself, because a partial sum would understate the real spend.
      const tokens = attempt.metrics?.tokens;
      if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) totalTokens += tokens;
      const cost = attempt.metrics?.costUsd;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) totalCostUsdSum += cost;
      else totalCostIncomplete = true;
    }
  }
  const traceWallMs = earliest !== undefined && latest !== undefined ? Math.max(0, latest - earliest) : undefined;
  const timingSummary: TraceTimingSummary = {
    jobs: jobs.length, attempts: attemptCount,
    ...(earliest !== undefined ? { earliestPreparedAt: new Date(earliest).toISOString() } : {}),
    ...(latest !== undefined ? { latestTerminalAt: new Date(latest).toISOString() } : {}),
    ...(traceWallMs !== undefined ? { traceWallMs } : {}),
    queueMs, executionMs, humanWaitMs, noticeDeliveryMs, noticeAckMs, openAttempts,
  };

  // ----- shape ------------------------------------------------------------------------------------
  const kinds = new Set(input.edges.map(edge => edge.kind));
  // A same-job reroute is a rework loop even when the whole trace is one job with several rounds: the
  // loop lives in the attempts, not in a second job. It therefore outranks `single_hop`.
  const hasRework = input.edges.some(edge => edge.kind === 'reroute' && edge.fromJobId !== undefined && edge.fromJobId === edge.toJobId);
  const routingKinds = [...kinds].filter(kind => ROUTING_EDGE_KINDS.includes(kind));
  const shape: TraceShape = hasRework ? 'rework_loop'
    : jobs.length <= 1 ? 'single_hop'
      : maxConcurrency >= 2 ? 'parallel_fanout'
        : routingKinds.length > 1 ? 'hybrid_dag'
          : 'sequential';

  // ----- parallel speedup -------------------------------------------------------------------------
  const rootJob = [...jobs].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId))
    .find(job => !job.parentJobRef) ?? [...jobs].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId))[0];
  let childrenExecMsSum = 0, childrenCostUsdSum = 0;
  let childrenCostIncomplete = false;
  for (const job of jobs) {
    if (rootJob && job.jobId === rootJob.jobId) continue;
    for (const attempt of attemptsByJob.get(job.jobId) ?? []) {
      childrenExecMsSum += computeAttemptDurations(attempt.timing).executionMs ?? 0;
      const cost = attempt.metrics?.costUsd;
      // A child that reported no price cannot contribute to a money total: summing a partial set
      // would understate the cost of the fan-out and silently rank it as cheap.
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) childrenCostUsdSum += cost;
      else childrenCostIncomplete = true;
    }
  }
  const parallelSpeedup = childrenExecMsSum > 0 && traceWallMs !== undefined && traceWallMs > 0
    ? childrenExecMsSum / traceWallMs : undefined;
  // Cost口径 (PR-T2): authoritative spend of the children per wall-clock ms of the trace. The wall clock
  // is the same denominator as `parallelSpeedup`, so the two readings stay comparable; only the
  // numerator changes from milliseconds to money. Absent — never zero — when nothing priced.
  const costSpeedup = !childrenCostIncomplete && childrenCostUsdSum > 0 && traceWallMs !== undefined && traceWallMs > 0
    ? childrenCostUsdSum / traceWallMs : undefined;
  // Whole-trace spend is only reported when EVERY attempt priced itself; a partial sum is a lie.
  // An EMPTY trace (0 attempts) is not a priced trace either: `totalCostIncomplete` stays false there,
  // so without this guard the accumulator's initial 0 would be published as a measured "free" trace.
  // "No attempt reported a price" and "the trace spent nothing" are different facts (PR-T2 S6).
  const totalCostUsd = totalCostIncomplete || attemptCount === 0 ? undefined : totalCostUsdSum;

  // ----- per-session role profiles ----------------------------------------------------------------
  const profiles = new Map<string, SessionRoleProfile>();
  const profileOf = (sessionId: string): SessionRoleProfile => {
    let profile = profiles.get(sessionId);
    if (!profile) {
      profile = { sessionId, executedAttempts: 0, executedMs: 0, executedTokens: 0, routedOutCount: 0, delegatedMs: 0, routerRatio: 0 };
      profiles.set(sessionId, profile);
    }
    return profile;
  };
  const attemptOwner = new Map<string, string>();  // attemptId -> executing session
  /** A session's cost is only meaningful when every one of its attempts priced itself. */
  const unpricedSessions = new Set<string>();
  const attemptCost = new Map<string, number>();   // attemptId -> authoritative spend
  for (const job of jobs) {
    for (const attempt of attemptsByJob.get(job.jobId) ?? []) {
      const sessionId = executorSessionOf(job, attempt);
      if (!sessionId) continue;
      attemptOwner.set(attempt.attemptId, sessionId);
      const profile = profileOf(sessionId);
      profile.executedAttempts++;
      profile.executedMs += computeAttemptDurations(attempt.timing).executionMs ?? 0;
      const tokens = attempt.metrics?.tokens;
      if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) profile.executedTokens += tokens;
      const cost = attempt.metrics?.costUsd;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
        profile.executedCostUsd = (profile.executedCostUsd ?? 0) + cost;
        attemptCost.set(attempt.attemptId, cost);
      } else unpricedSessions.add(sessionId);
    }
    if (!profiles.has(job.originSessionId)) profileOf(job.originSessionId);
  }
  for (const edge of input.edges) {
    if (edge.fromSessionId) profileOf(edge.fromSessionId);
    if (edge.toSessionId) profileOf(edge.toSessionId);
  }

  // A single-hop trace has no routing loop at all: whoever dispatched the one task is NOT a router,
  // even when the executor is a different session. This is the F5 boundary, written down explicitly.
  const singleHop = jobs.length === 1 && routingKinds.length === 0;

  /** Distinct attempts each session caused to run elsewhere; a `Set` makes re-recording one hop count once. */
  const routedOut = new Map<string, Set<string>>();
  const routedOutMs = new Map<string, number>();
  /** Delegated money is only reported when every distinct routed-out attempt priced itself. */
  const routedOutCost = new Map<string, number>();
  const routedOutUnpriced = new Map<string, boolean>();
  const countRouted = (sessionId: string, key: string, ms: number, cost?: number): void => {
    const set = routedOut.get(sessionId) ?? new Set<string>();
    routedOut.set(sessionId, set);
    if (set.has(key)) return;
    set.add(key);
    routedOutMs.set(sessionId, (routedOutMs.get(sessionId) ?? 0) + Math.max(0, ms));
    if (cost === undefined) routedOutUnpriced.set(sessionId, true);
    else routedOutCost.set(sessionId, (routedOutCost.get(sessionId) ?? 0) + cost);
  };
  if (!singleHop) {
    // Every attempt of every job, not just the current one: a coordinator that re-dispatched the same
    // job three times (rework rounds) routed three attempts out, and each must count once.
    for (const job of jobs) {
      for (const attempt of attemptsByJob.get(job.jobId) ?? []) {
        const targetSession = attemptOwner.get(attempt.attemptId);
        if (!targetSession || targetSession === job.originSessionId) continue;
        countRouted(job.originSessionId, `attempt:${attempt.attemptId}`, computeAttemptDurations(attempt.timing).executionMs ?? 0,
          attemptCost.get(attempt.attemptId));
      }
    }
    for (const edge of input.edges) {
      if (!edge.fromSessionId || !ROUTING_EDGE_KINDS.includes(edge.kind)) continue;
      const targetJob = edge.toJobId ? jobById.get(edge.toJobId) : undefined;
      const targetAttemptId = edge.toAttemptId ?? targetJob?.currentAttemptId;
      // Resolve the DESTINATION session from the attempt that actually runs the work. Falling back to
      // `targetJob.originSessionId` would be wrong: a freshly dispatched task's origin IS the dispatcher
      // (`edge.fromSessionId`), so that fallback would look self-referential and skip every real hop.
      const targetSession = edge.toSessionId ?? (targetAttemptId ? attemptOwner.get(targetAttemptId) : undefined);
      if (targetSession !== undefined && targetSession === edge.fromSessionId) continue;
      // The routed-out unit is the TARGET ATTEMPT when the edge names one, else the target job's current
      // attempt. Keying by attempt (not by edge) is what stops one hop from being counted twice when both
      // the job's origin session and an explicit edge describe it.
      const key = targetAttemptId ? `attempt:${targetAttemptId}`
        : edge.toJobId ? `job:${edge.toJobId}` : `notice:${edge.noticeId ?? edge.edgeId}`;
      const attempt = targetAttemptId ? attempts.find(item => item.attemptId === targetAttemptId) : undefined;
      countRouted(edge.fromSessionId, key, computeAttemptDurations(attempt?.timing).executionMs ?? 0,
        targetAttemptId === undefined ? undefined : attemptCost.get(targetAttemptId));
    }
  }
  for (const profile of profiles.values()) {
    const routed = routedOut.get(profile.sessionId);
    profile.routedOutCount = routed ? routed.size : 0;
    profile.delegatedMs = routedOutMs.get(profile.sessionId) ?? 0;
    // Cost口径 delegation mirrors the millisecond one: report money only when the whole set priced.
    const delegatedCost = routedOutCost.get(profile.sessionId);
    if (delegatedCost !== undefined && !routedOutUnpriced.get(profile.sessionId)) profile.delegatedCostUsd = delegatedCost;
    if (unpricedSessions.has(profile.sessionId)) delete profile.executedCostUsd;
    if (profile.routedOutCount === 0) { profile.routerRatio = 0; continue; }
    const denominator = profile.executedMs + profile.delegatedMs;
    const ratio = denominator > 0
      ? profile.delegatedMs / denominator
      : profile.routedOutCount / (profile.executedAttempts + profile.routedOutCount);
    profile.routerRatio = Math.min(1, Math.max(0, ratio));
  }

  return {
    traceId,
    nodes,
    edges: [...input.edges].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt) || a.edgeId.localeCompare(b.edgeId)),
    concurrencyGroups: groups,
    maxConcurrency,
    shape,
    ...(parallelSpeedup === undefined ? {} : { parallelSpeedup }),
    ...(costSpeedup === undefined ? {} : { costSpeedup }),
    ...(totalCostUsd === undefined ? {} : { totalCostUsd }),
    totalTokens,
    timingSummary,
    sessionProfiles: [...profiles.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
  };
}
