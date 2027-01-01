/**
 * Storage abstraction for the A2A gateway state and the execution ledger.
 *
 * The default backend stays `'json'` (the historical `gateway.json` / `gateway-archive.json` /
 * `session-delivery.json` files) so behavior is unchanged. An explicit `storageBackend: 'sqlite'`
 * (or `A2A_GATEWAY_STORAGE=sqlite`) selects the single-database backend in
 * `gateway-storage-sqlite.ts`, which unifies the gateway wrapper state, the {@link JobLedger} hot
 * state and the `SessionDelivery` queues into one `gateway.sqlite`.
 *
 * Hard rule (stderr cleanliness): this file never statically imports `node:sqlite`, `sqlite-db.ts`,
 * `sqlite-migration.ts` or `gateway-storage-sqlite.ts`. It only loads the SQLite backend through
 * `createRequire(import.meta.url)` when the caller has explicitly selected it, so a plain
 * `a2a invoke` / default-`json` gateway never prints an `ExperimentalWarning`.
 */
import { createRequire } from 'node:module';
import type { GatewaySqliteDatabase } from './sqlite-db.js';
import type {
  BusinessAcceptance, LedgerAttempt, LedgerEvent, LedgerJob, LedgerState, RequestRecord,
} from '../execution/ledger.js';
import type { Handoff, HandoffConvention } from '../execution/handoff.js';
import type { ArtifactSpace } from '../execution/spaces.js';
import type { CaseRecord } from '../execution/cases.js';
import type { CaseFact, CaseReceipt } from '../execution/externals.js';
import type { Ticket } from '../execution/ticket.js';
import type { TicketSubmitIdempotencyRecord } from '../execution/ticket-submission.js';
import type { AsyncTodoBoard } from '../execution/async-todo.js';
import type { TelemetryEdgeFilter, TopologyEdge } from '../execution/topology-telemetry.js';

export type GatewayStorageKind = 'json' | 'sqlite';

/**
 * The incremental ledger delta computed by `JobLedger.mutate()` in SQLite mode: only the records
 * that actually changed in one mutation, plus the append-only event stream. Persisting exactly this
 * (instead of a whole-ledger rewrite) is what lets the gateway write one row per touched record.
 */
export interface LedgerDelta {
  sourceId: string;
  nextSequence: number;
  upsertJobs: LedgerJob[];
  deleteJobIds: string[];
  upsertAttempts: LedgerAttempt[];
  deleteAttemptIds: string[];
  upsertRequests: Record<string, RequestRecord>;
  deleteRequestKeys: string[];
  upsertTicketSubmitRequests?: Record<string, TicketSubmitIdempotencyRecord>;
  deleteTicketSubmitRequestKeys?: string[];
  /** Events appended by this mutation (their physical `ord` is assigned by the backend). */
  appendEvents: LedgerEvent[];
  /** Set instead of {@link appendEvents} when events were removed (rare, e.g. cold commit). */
  replaceEvents?: LedgerEvent[];
  acceptancesChanged: boolean;
  /** Only the acceptance lists whose job key actually changed (a subset, not the whole map). */
  acceptances: Record<string, BusinessAcceptance[]>;
  ticketsChanged: boolean;
  /** Only the ticket keys this mutation changed (a subset), so changing one ticket writes one row. */
  tickets: Record<string, Ticket>;
  handoffsChanged: boolean;
  handoffs: Handoff[];
  conventionsChanged: boolean;
  conventions: HandoffConvention[];
  artifactSpacesChanged: boolean;
  artifactSpaces: ArtifactSpace[];
  casesChanged: boolean;
  /** Only the case keys this mutation changed (a subset), so opening one case writes one row. */
  cases: Record<string, CaseRecord>;
  receiptsChanged: boolean;
  receipts: CaseReceipt[];
  factsChanged: boolean;
  facts: CaseFact[];
  /** True when this mutation touched at least one origin's Async Todo board (PR-A). */
  asyncTodosChanged: boolean;
  /** Only the boards whose origin key actually changed (a subset), so a small edit writes one row. */
  asyncTodos: Record<string, AsyncTodoBoard>;
}

/**
 * The persistence contract a {@link JobLedger} uses in SQLite mode. Kept deliberately small: the
 * ledger still owns all execution semantics and only delegates row persistence + cold point lookups.
 */
export interface LedgerBackend {
  readonly kind: 'sqlite';
  transaction<T>(fn: () => T): T;
  /** Persist one mutation's delta inside the caller's transaction (no commit of its own). */
  persistDelta(delta: LedgerDelta): void;
  /** O(log N) idempotency-key lookup across both hot and cold partitions. */
  findRequest(requestKey: string): RequestRecord | undefined;
  /** P1-6 ticket_submit idempotency lookup (persists independently of dispatch `requests`). */
  findTicketSubmitRequest?(requestKey: string): TicketSubmitIdempotencyRecord | undefined;
  /** Point lookup of a job in either partition (hot or cold). */
  findJob(jobId: string): LedgerJob | undefined;
  findAttempt(attemptId: string): LedgerAttempt | undefined;
  findAttemptsByJob(jobId: string): LedgerAttempt[];
  findEventsByJob(jobId: string): LedgerEvent[];
  /**
   * Point query across BOTH hot and cold `ledger_jobs` rows: does any historical job of this origin
   * still reference `todoId` (as `asyncTodoId`, `asyncTodoQueueId` or a step's `asyncTodoId`)?
   *
   * The Async Todo id namespace must never be re-purposed: once a todo id reached a job, its history
   * belongs to it for good. The in-memory scan alone cannot answer this after the job was archived, and
   * the tombstone FIFO intentionally forgets old deletes — so this cold-aware lookup is what keeps a
   * custom id from being revived with a different goal. Optional so an alternative backend can omit it
   * (the ledger then falls back to its JSON cold archive source).
   */
  hasJobReferencingAsyncTodo?(originSessionId: string, todoId: string): boolean;
  findAttemptByBackend(originSessionId: string, ref: { remote?: string; taskId?: string; flowRunId?: string }): { job: LedgerJob; attempt: LedgerAttempt } | undefined;
  /**
   * Look up all jobs/attempts across BOTH hot and cold partitions associated with any of the given
   * backend session IDs (via `backendRunRef.sessionId` or `job.sessions.*.sessionId`).
   */
  findAttemptsByBackendSession?(sessionIds: readonly string[]): Array<{ job: LedgerJob; attempt: LedgerAttempt }>;
  /**
   * Atomically move one cold job's jobs/attempts/events back to the hot partition (assigning fresh
   * non-conflicting event `ord`s and removing the cold copies) inside the caller's transaction, and
   * return the rehydrated records so the ledger can load them into hot memory.
   */
  rehydrateJob(jobId: string): { job: LedgerJob; attempts: LedgerAttempt[]; events: LedgerEvent[] } | undefined;
}

/** The structural slice of `gateway.ts`'s `State` that the wrapper tables serialize. */
export interface GatewayWrapperState {
  version: number;
  jobs: unknown[];
  notices: unknown[];
  executionNotices?: unknown[];
  executionCancellations?: Record<string, unknown>;
  pptDeliveries?: { version?: number; runs?: Record<string, unknown>; [key: string]: unknown };
  reportReviews?: Record<string, unknown>;
  processRequests?: unknown[];
  subscriptions?: unknown[];
  artifactSpaceRefusals?: Record<string, unknown>;
  worktreeIsolations?: Record<string, unknown>;
  workspaceActivity?: unknown;
  taskHealth?: unknown;
  sessionAliases?: Record<string, unknown>;
  sessionRotations?: Record<string, unknown>;
  logicalSessions?: Record<string, unknown>;
  sessionShellIndex?: Record<string, string>;
  /** Per-origin-session saved option preferences for unified two-step optionMode="last". */
  sessionOptionPreferences?: Record<string, unknown>;
  reviewerSessionBindings?: Record<string, unknown>;
}

/**
 * One cold-partition ledger job reduced to the facts the physical DSH session-archive scanner needs to
 * decide whether it should be restored to hot: the associated origin session, the current attempt's
 * backend session id / remote (read from `ledger_attempts.backend_run_ref_json`), and the parent job id
 * (from `ledger_jobs.parentJobRef`) so a restored child can drag a still-cold parent back hot.
 */
export interface ColdLedgerJobInfo {
  jobId: string;
  originSessionId: string;
  executionStatus: string;
  currentAttemptId?: string;
  backendSessionId?: string;
  remote?: string;
  /** The parent ledger job id (within the same source), for the transitive cold-parent restore closure. */
  parentJobId?: string;
}

/** Counts returned by {@link GatewayStorage.hideJobsForArchivedSessions}. */
export interface HideArchivedSessionsResult {
  hiddenLedgerJobs: number;
  hiddenWrapperJobs: number;
}

/** One ledger job rehydrated from cold back to hot inside {@link GatewayStorage.restoreColdJobs}. */
export interface RestoredLedgerJob {
  job: LedgerJob;
  attempts: LedgerAttempt[];
  events: LedgerEvent[];
}

/** The result of {@link GatewayStorage.restoreColdJobs}: ledger records and wrapper rows now hot. */
export interface RestoreColdJobsResult {
  ledger: RestoredLedgerJob[];
  wrapperJobs: unknown[];
}

/** The hot-to-cold batch produced by `archiveColdState()` in SQLite mode. */
export interface ColdArchiveBatch {
  nowIso: string;
  jobs: unknown[];
  notices: unknown[];
  cancellations: Record<string, unknown>;
  pptRuns: Record<string, unknown>;
  reportRuns: Record<string, unknown>;
  processRequests: unknown[];
  executionNotices: unknown[];
  ledgerJobIds: string[];
}

/**
 * Gateway-level storage. In `'json'` mode this is a thin no-op wrapper: the gateway keeps writing its
 * own JSON files exactly as before. In `'sqlite'` mode it persists the hot wrapper tables, answers
 * cold lookups from the cold partition and moves a hot-to-cold batch atomically.
 */
export interface GatewayStorage {
  readonly kind: GatewayStorageKind;
  readonly healthy: boolean;
  /** The shared database handle in SQLite mode; `undefined` for JSON. */
  readonly db?: GatewaySqliteDatabase;
  /** The ledger backend in SQLite mode; `undefined` for JSON. */
  readonly ledgerBackend?: LedgerBackend;
  transaction<T>(fn: () => T): T;
  /** Persist the current hot gateway wrapper state (no-op for JSON: the gateway writes its own file). */
  persistGatewayState(state: GatewayWrapperState): void;
  /** Load the hot gateway wrapper state + hot ledger state at startup (SQLite only). */
  loadHotState?(): { state: GatewayWrapperState; ledger: LedgerState | undefined };
  /** Cold job lookup by natural key (SQLite only). */
  findColdJob?(params: { originSessionId: string; remote: string; taskId: string }): unknown | undefined;
  /** Move the batch's hot rows to the cold partition in one transaction (SQLite only). */
  archiveColdBatch?(batch: ColdArchiveBatch): void;
  /**
   * List the cold-partition ledger jobs (with their current attempt's backend session/remote) so the
   * physical session-archive scanner can decide which cold tasks to restore to hot. SQLite only.
   */
  listColdLedgerJobs?(): ColdLedgerJobInfo[];
  /**
   * Atomically move the given hot ledger jobs (with their attempts/events) and the matching `a2a_jobs`
   * wrapper rows into the cold partition, stamping `archived_at` and a session-archive marker. Clears
   * the affected wrapper fingerprint cache. SQLite only.
   */
  hideJobsForArchivedSessions?(input: { ledgerJobIds: string[]; nowIso?: string }): HideArchivedSessionsResult;
  /**
   * Atomically rehydrate the given cold ledger jobs back to hot and move their matching cold `a2a_jobs`
   * wrapper rows back, returning the restored ledger records + wrapper rows for in-memory sync. Clears
   * the affected wrapper fingerprint cache. SQLite only.
   */
  restoreColdJobs?(jobIds: string[]): RestoreColdJobsResult;
  /**
   * S1: mark the unified database as owning the SessionDelivery queues. Called only after
   * `SessionDelivery` has been successfully constructed on this database, so a failed start never
   * leaves a stale `session_present='1'` marker behind. No-op for the JSON backend.
   */
  markSessionUnified?(): void;
  /**
   * PR-T1: append one topology edge. Optional so the JSON backend simply leaves telemetry to the
   * `TelemetryEdgeStore` JSONL sink. An implementation MUST fail open: a telemetry write never flips
   * {@link healthy} and never throws into the caller's dispatch path.
   */
  appendTelemetryEdge?(edge: TopologyEdge): void;
  /** PR-T1: read topology edges (trace or job scoped), oldest first. Read failures yield `[]`. */
  queryTelemetryEdges?(filter?: TelemetryEdgeFilter): TopologyEdge[];
  close(): void;
}

/**
 * The default backend. It intentionally does almost nothing: the gateway already owns the atomic
 * `gateway.json` writes, so `persistGatewayState` is a no-op and `transaction` just runs the function.
 */
export class JsonGatewayStorage implements GatewayStorage {
  readonly kind = 'json' as const;
  readonly healthy = true;
  constructor(readonly stateDirectory: string) {}
  transaction<T>(fn: () => T): T { return fn(); }
  persistGatewayState(): void { /* the gateway writes gateway.json itself */ }
  close(): void { /* nothing to release */ }
}

// -------------------------------------------------------------------------------------------------
// Lazy SQLite backend loading (kept out of the static import graph on purpose).
// -------------------------------------------------------------------------------------------------

const requireFromHere = createRequire(import.meta.url);
type SqliteGatewayStorageModule = typeof import('./gateway-storage-sqlite.js');
let cachedSqliteModule: SqliteGatewayStorageModule | undefined;

/** Load the SQLite backend synchronously only when explicitly selected. */
export function loadSqliteGatewayStorageModule(): SqliteGatewayStorageModule {
  if (!cachedSqliteModule) cachedSqliteModule = requireFromHere('./gateway-storage-sqlite.js') as SqliteGatewayStorageModule;
  return cachedSqliteModule;
}

export interface CreateGatewayStorageOptions {
  kind: GatewayStorageKind;
  stateDirectory: string;
}

/**
 * Build the storage for the configured backend. `'json'` never touches `node:sqlite`; `'sqlite'`
 * lazily loads the SQLite module (and therefore `node:sqlite`) only here.
 */
export function createGatewayStorage(options: CreateGatewayStorageOptions): GatewayStorage {
  if (options.kind === 'json') return new JsonGatewayStorage(options.stateDirectory);
  const { SqliteGatewayStorage } = loadSqliteGatewayStorageModule();
  return new SqliteGatewayStorage(options.stateDirectory);
}
