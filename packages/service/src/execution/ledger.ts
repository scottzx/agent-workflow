/** Durable Job/Attempt facts. This module does not execute or schedule work. */
import { createHash, randomUUID } from 'node:crypto';
import type { Handoff, HandoffConvention } from './handoff.js';
import type { ArtifactSpace } from './spaces.js';
import type { CaseRecord } from './cases.js';
import { caseKey, caseOpenSchema } from './cases.js';
import { assertPassedCaseNodesUnchanged, CaseDagError } from './case-dag.js';
import type { CaseFact, CaseReceipt } from './externals.js';
import { TicketError, type Ticket, type TicketChange } from './ticket.js';
import {
  applyExecutorTicketSubmit,
  hasInflightExecutorCompanionTurn,
  stepNeedsStaleCandidateInvalidation,
  ticketSubmitIdempotencyKey,
  findTicketSubmitReplay,
  type ExecutorTicketSubmitPayload,
  type TicketSubmitIdempotencyRecord,
} from './ticket-submission.js';
import type { SafeErrorSummary } from '../safe-error-summary.js';
import type {
  CompletionPolicyPatch,
  TurnCompletionAttribution,
} from './completion-policy.js';
import type { ExplicitSubmissionRecord, ExplicitSubmitStatus } from './explicit-submit.js';
import {
  foldStepsToExecutionStatus, initializeSteps, transitionStep,
  type CompanionSessionRef, type CompanionSessionRole, type JobCompanionSessions,
  type StepAction, type StepDefinition, type StepGatesConfig, type StepRecord, type StepSubmitMode, type StepTransitionResult,
} from './step-orchestration.js';
import { stepWorkflowSchema, type StepWorkflow } from '../rsi/engine.js';
import {
  applyQueueContractChange, buildLockedTailRecords, type CompiledAsyncTodoQueue,
} from './async-todo-compiler.js';
import {
  AsyncTodoError,
  MAX_HEARTBEAT_DEDUPE_KEYS,
  MAX_NON_TOMBSTONE_TODOS,
  MAX_NUDGE_DEDUPE_KEYS,
  MAX_TOMBSTONES,
  MAX_WAVE_SETTLEMENTS,
  RESERVED_SYSTEM_TODO_ID_RE,
  assertTodoDependencyGraph,
  asyncTodoBoardJobId,
  asyncTodoNudgeSlotKey,
  computeTodoContractDigest,
  frozenTodoWaveKey,
  heartbeatConfigSchema,
  heartbeatQuietAnchor,
  isAsyncTodoJob,
  latestReviewStatus,
  normalizeTodoGates,
  queueDeliveryResultRevision,
  projectTodoLifecycle,
  resolveHeartbeatConfig,
  todoJobFactsOf,
  todoUpdateItemInputSchema,
  todoWakePolicySchema,
  type AsyncTodoBoard,
  type AsyncTodoHeartbeatState,
  type AsyncTodoHeartbeatView,
  type QueueDeliveryBinding,
  type TodoAcceptanceSpec,
  type TodoContractFields,
  type TodoItem,
  type TodoItemInput,
  type TodoItemView,
  type TodoJobFacts,
  type TodoJobLink,
  type TodoJobLookup,
  type TodoLifecycle,
  type TodoReviewRecord,
  type TodoUpdateItemInput,
  type TodoWakePolicy,
} from './async-todo.js';
import type { LedgerBackend, LedgerDelta } from '../a2a/gateway-storage.js';
import { hostCostUsd } from '../a2a/result-metadata.js';
import type { AcceptanceLock, MountedSkill } from '../roles/skill-pack.js';
import {
  canConvergeAwaitingOptionsSubmissionUnknown,
  projectExecutionFields,
  resetAwaitingOptionsUnknownAttempt,
  type ExecutionProjectionHints,
  type JobAttemptByClientRequestId,
} from './execution-projection.js';

export type ExecutionStatus = 'not_started' | 'submitted' | 'working' | 'input_required' | 'auth_required' | 'completed' | 'failed' | 'canceled' | 'rejected' | 'unknown';
export type SubmissionStatus = 'prepared' | 'dispatching' | 'accepted' | 'known_not_submitted' | 'submission_unknown';
export interface JobRef { sourceId: string; jobId: string }
export interface LedgerTargetSnapshot {
  targetId: string;
  configVersion?: number;
  targetConfigVersion?: number;
  connectionId?: string;
  connectionVersion?: number;
  provider?: string;
  roleId?: string;
  [key: string]: unknown;
}
export interface BackendRunRef {
  provider?: string; remote?: string; taskId?: string; contextId?: string; sessionId?: string; flowRunId?: string;
  [key: string]: unknown;
}
export interface LedgerResult {
  attemptId: string;
  resultSummary?: string;
  /** Optional bounded completion brief for owner notifications; frozen once written. */
  resultBrief?: string;
  resultBriefMeta?: { source: string; sessionReaderVersion?: string; textArtifactPaths?: string[]; warnings?: string[]; frozenAt: string };
  structuredResultRef?: unknown;
  resultDigest?: string;
  resultRevision?: string;
  artifactLinks: unknown[];
  /** Artifact byte receipts supplied by the execution host, when available. */
  resultArtifacts?: unknown[];
  /** True when the execution host reported running background/ACP tool tasks at turn end. */
  backgroundTasksPending?: boolean;
  /** Structured host failure reason (e.g. `empty-turn`, `max-tokens`, `provider-error-banner`). */
  failureReason?: string;
  resultAvailable: boolean;
  observedAt: string;
}
/** Who acted: a person, a coach agent naming its session, or an application holding the workbench credential. */
export interface LedgerActor {
  kind: 'person' | 'coach' | 'application';
  id?: string;
  agent?: string;
  sessionId?: string;
  /**
   * How this claim reached the ledger. `page` is the gateway's own page session; `relay` is a host
   * forwarding for its page with the shared secret. The two are indistinguishable to the gateway when
   * the caller runs as the same OS user, so the record says which one it was instead of implying both
   * are the same proof.
   */
  via?: 'page' | 'relay';
}
export interface BusinessAcceptance {
  attemptId: string; resultRevision: string; resultDigest: string;
  reviewStatus: 'pending' | 'accepted' | 'changes_requested'; note?: string; recordedAt: string;
  /** Absent on records written before acceptances named who decided. */
  decidedBy?: LedgerActor;
}
export interface AttemptRoutingRecord {
  selected: { provider: string; model: string; deliveryMode?: string; readOnly?: boolean; family?: string };
  fallbacks: { from: string; to: string; trigger: string; elapsedMs: number }[];
  elapsedMs: number;
}
/**
 * The immutable six-segment clock of one round (PR-T1). Every timestamp is written at most once, at
 * the moment the corresponding fact first became true, and no later reconcile/observe/update may
 * overwrite it — otherwise the latency story would drift with every poll. `humanWaitMs` is the one
 * additive field: it accumulates the time the round spent blocked on a person and is subtracted from
 * `executionMs` by `computeAttemptDurations`.
 */
export interface AttemptTiming {
  preparedAt: string;
  dispatchedAt?: string;
  workingStartedAt?: string;
  terminalAt?: string;
  noticeDeliveredAt?: string;
  noticeAckedAt?: string;
  humanWaitMs?: number;
}
/**
 * The execution host's authoritative usage facts for one round (PR-T2). Every field is a number the
 * host itself reported; the gateway only associates and projects, and never estimates on its own.
 * `undefined` means the host had no fact — it never means zero, so a missing sample must not be
 * written as a measured zero. Identifiers, counts, money and durations only: no prompt text, tool
 * arguments, credentials or `.env` values can reach here.
 */
export interface AttemptMetrics {
  /** Provider-reported prompt tokens billed for this round, cache reads/writes included. */
  tokens?: number;
  /** Subset of `tokens` that were prompt input read from the provider's cache. */
  cachedTokens?: number;
  /** Provider-reported output tokens for this round. */
  outputTokens?: number;
  /** Authoritative spend in USD, when the host knows a price for the route it billed. */
  costUsd?: number;
  /**
   * RESERVED, not sampled by this PR: peak model calls the round had in flight at once. DSH runs a
   * turn's steps one after another, so its host sample never carries one. Trace-level concurrency is
   * projected from attempt intervals instead.
   */
  maxConcurrency?: number;
  /** When the host sampled these facts (the round's own end), never a gateway poll time. */
  sampledAt?: string;
}
export interface LedgerAttempt {
  attemptId: string; jobId: string; operation: string; clientRequestId?: string; requestDigest: string;
  targetId: string; targetConfigVersion?: number; connectionId?: string; connectionVersion?: number;
  provider: string; targetSnapshot: LedgerTargetSnapshot; input: unknown; previousAttemptId?: string;
  backendRunRef?: BackendRunRef; submissionStatus: SubmissionStatus; executionStatus: ExecutionStatus;
  providerState?: string; phase?: string; cancellationRequestedAt?: string; checkedAt?: string; stale: boolean;
  createdAt: string | null; updatedAt: string; diagnostic?: string; result?: LedgerResult; resultHistory?: LedgerResult[];
  /** Actual selected model route and dispatch-boundary fallback trail for this attempt. */
  routing?: AttemptRoutingRecord;
  /** The whitelisted failure facts of this round. Absent while the round has not failed. */
  error?: SafeErrorSummary;
  /** The origin stopped waiting on this round before it ended (it timed out, or the caller itself failed); it may still run or have finished unseen. */
  unwatched?: { at: string; reason: string };
  /** Who asked for this round, when the caller named itself. */
  initiatedBy?: LedgerActor;
  /** Step orchestration: which step this attempt runs, its index within the step, and which session carried it. */
  stepId?: string;
  stepAttemptIndex?: number;
  sessionRole?: CompanionSessionRole;
  /** Write-once timing anchors for this round (PR-T1). Absent on records written before it existed. */
  timing?: AttemptTiming;
  /**
   * Authoritative usage the execution host reported for this round (PR-T2). Absent on records written
   * before it existed, and on rounds whose host reported nothing — never a fabricated zero.
   */
  metrics?: AttemptMetrics;
  /**
   * Async Todo attribution for this round (PR-A): the todo whose contract this work belongs to, so
   * events and notifications trace back to the plan without a second lookup table. Absent on every
   * non-Todo attempt and on records written before it existed.
   */
  asyncTodoId?: string;
  /** Lightweight explicit submission recorded via `task_submit` (no ticket required). */
  explicitSubmission?: ExplicitSubmissionRecord;
  /** Durable completion-policy counters & waiting anchor (stored in `extra_json`). */
  completionPolicyNudges?: number;
  completionPolicyRetries?: number;
  backgroundWaitSince?: string;
  completionAttribution?: TurnCompletionAttribution;
  /** Prevents a re-entrant `update()` from re-evaluating an attempt after a nudge/retry continue was already queued. */
  completionPolicyDispatched?: 'nudge' | 'retry';
  /** Set when a later attempt on the same job explicitly superseded this paused/preheat round. */
  supersededByAttemptId?: string;
}
/**
 * Which workflow a job was seeded from, frozen at prepare time. `source: 'file'` names a first-class
 * `.1agents/workflows/<workflowId>.json` asset (the exact bytes that were read), `source: 'inline'`
 * a workflow handed in with the request. The digest is the anchor: editing the file afterwards does
 * not change a running job.
 */
export interface WorkflowRef {
  workflowId?: string;
  version?: string;
  digest: string;
  source: 'file' | 'inline';
}
export interface LedgerJob {
  sourceId: string; jobId: string; title?: string; originSessionId: string; accessScopeRef: string;
  originKind: 'session' | 'legacy'; originRef: string; targetId: string; roleId?: string;
  currentAttemptId: string; executionStatus: ExecutionStatus; inFlightAttemptIds: string[]; unresolvedAttemptIds: string[];
  parentJobRef?: JobRef; parentAttemptId?: string; purpose?: string; resultRevision?: string; replacesJobRef?: JobRef;
  /** Set when the job is part of a case that can share an artifact space and handoffs. Absent on older jobs. */
  caseId?: string;
  jobVersion: number; createdAt: string | null; updatedAt: string; provenance: 'native' | 'legacy'; migratedAt?: string;
  /** Who asked for the task. originSessionId stays the access scope, and many callers share a default one. */
  initiatedBy?: LedgerActor;
  /** Multi-step orchestration state (absent on legacy 1-step jobs, which read as a single implicit step). */
  sessions?: JobCompanionSessions;
  steps?: StepRecord[];
  currentStepId?: string;
  /**
   * The validated step-workflow declaration this job was seeded from (design doc §5.1). Persisted with the
   * job so a gateway restart can resume from the ledger alone — no second copy of step state is kept outside
   * the `JobLedger`. Absent on legacy 1-step jobs.
   */
  stepWorkflow?: StepWorkflow;
  /** Which first-class workflow (or inline workflow) this job was seeded from, frozen for its whole life. */
  workflowRef?: WorkflowRef;
  /** Prompt-loading runtime for the step workflow (`roleDir` / `cwd` / `basePrompt`). Absent on legacy jobs. */
  stepRuntime?: { roleDir?: string; cwd?: string; basePrompt?: string };
  /** Latest source-bound skill projection. A continue may replace this map without changing the frozen acceptance contract. */
  mountedSkills?: Record<string, MountedSkill>;
  /** Acceptance bytes frozen when the job was prepared; later continues may verify but never overwrite this lock. */
  acceptanceLock?: AcceptanceLock;
  /**
   * Read-only provenance left on a job that the physical DSH session-archive scanner moved to the cold
   * partition: when it was hidden, and why. Cleared automatically when the job is restored to hot. Kept
   * in `extra_json`, so it is preserved across export/import without a schema change.
   */
  sessionArchivedAt?: string;
  archiveReason?: 'session_physically_archived';
  /**
   * The causal trace this job belongs to (PR-T1). A root task's trace is its own `jobId`; a delegated,
   * re-routed or continued task inherits its upstream trace. A continue never rewrites it.
   */
  traceId?: string;
  /**
   * Async Todo binding (PR-A). A horizontal single-todo job carries `asyncTodoId`; a vertical queue job
   * carries `asyncTodoQueueId` and its per-step todos live on `steps[].asyncTodoId`, so one job is
   * never forced to bind two todos. Either field marks the job as an Async Todo job.
   */
  asyncTodoId?: string;
  asyncTodoQueueId?: string;
  /** Previous owner session when migrated by `session_rotate` (audit provenance). */
  rotatedFromOriginSessionId?: string;
  /** Ordered chain of prior owner sessions across `session_rotate` hops. */
  originHistory?: string[];
  /** The dynamic queue-tail contract version; absent on a horizontal single-todo job. */
  queueRevision?: number;
  /**
   * The aggregate delivery of a vertical queue job: the single persistent source of truth for the
   * delivery sequence, the dedicated `queue_delivery` attempt and whether the whole-contract
   * `BusinessAcceptance` was already recorded. Never persisted on the todo board.
   */
  queueDelivery?: QueueDeliveryBinding;
  /** Optional job-level submit mode (`turn_end` default when omitted) & completion policy patch. */
  submitMode?: StepSubmitMode;
  completionPolicy?: CompletionPolicyPatch;
}
export interface LedgerEvent {
  eventId: string; sourceId: string; sequence: number; jobId: string; attemptId?: string;
  jobVersion: number; type: string; observedAt: string; data?: unknown;
  /**
   * Set by `events()` on an event that belongs to an origin's Todo BOARD, not to a real Job: its
   * `jobId` is the reserved `async-todo:<originSessionId>` pseudo id. Consumers must never treat that
   * id as a task id. It is a read-side marker only — the persisted event bytes never carry it.
   */
  kind?: 'todo';
}
export interface RequestRecord { digest: string; jobId: string; attemptId: string }
export interface LedgerState {
  version: 1; sourceId: string; jobs: Record<string, LedgerJob>; attempts: Record<string, LedgerAttempt>;
  requests: Record<string, RequestRecord>; events: LedgerEvent[]; nextSequence: number;
  acceptances: Record<string, BusinessAcceptance[]>;
  /** Task tickets by executor jobId; absent in state written before tickets existed. */
  tickets?: Record<string, Ticket>;
  /** ticket-submit:<jobId>:<step>:<round>:<clientRequestId> idempotency (isolated from dispatch `requests`). */
  ticketSubmitRequests?: Record<string, TicketSubmitIdempotencyRecord>;
  /** Absent in state written before handoffs existed. */
  handoffs?: Handoff[];
  conventions?: HandoffConvention[];
  artifactSpaces?: ArtifactSpace[];
  /** One thing, by (originSessionId, caseId). Absent in state written before cases existed. */
  cases?: Record<string, CaseRecord>;
  /** External receipts, one per (channel, remote id). */
  receipts?: CaseReceipt[];
  /** External facts. The platform stores the number; it does not judge it. */
  facts?: CaseFact[];
  /**
   * Session-level Async Todo boards, keyed by `originSessionId` (PR-A). Absent in state written before
   * the Todo ledger existed, and read as an empty collection then — no historical file is rewritten.
   */
  asyncTodos?: Record<string, AsyncTodoBoard>;
}
export interface LedgerPrepareInput {
  originSessionId: string; targetSnapshot: LedgerTargetSnapshot; input: unknown; clientRequestId?: string;
  /** Trusted adapter only: hash the caller request before adding current-attempt defaults. */
  requestDigestInput?: unknown;
  jobId?: string; parentJobRef?: JobRef; parentAttemptId?: string; purpose?: string; title?: string; caseId?: string;
  operation?: string; resultRevision?: string; replacesJobRef?: JobRef; initiatedBy?: LedgerActor;
  /** Open/reuse a Case atomically with this prepare; any validation failure rolls the whole mutation back. */
  autoCase?: { caseId?: string; goal: string; title?: string; createdBy?: LedgerActor };
  /**
   * Optional step orchestration: a fresh linear step list is validated with `initializeSteps` before it is
   * persisted (there is no raw `StepRecord[]` passthrough), and the attempt may be tagged with its step/session.
   */
  stepDefinitions?: readonly StepDefinition[]; sessions?: JobCompanionSessions; stepId?: string; stepAttemptIndex?: number; sessionRole?: CompanionSessionRole;
  /**
   * The validated step-workflow declaration (and its prompt runtime) to persist with a newly seeded job, so the
   * whole multi-step state survives a restart from the ledger alone. Ignored for a continue (the job keeps its
   * original workflow). The gateway validates `stepWorkflowSchema` + `initializeSteps` before calling `prepare`.
   */
  stepWorkflow?: StepWorkflow; stepRuntime?: { roleDir?: string; cwd?: string; basePrompt?: string };
  /** The frozen workflow provenance: a first-class file reference (id/version/digest) or an inline digest. */
  workflowRef?: WorkflowRef;
  /** Source-bound skills projected for this attempt; continues may update the job's mounted map. */
  mountedSkills?: Record<string, MountedSkill>;
  /** Frozen acceptance references/digests. Once set on a job this value is immutable across continues. */
  acceptanceLock?: AcceptanceLock;
  /**
   * The causal trace this job belongs to (PR-T1). Honoured only when a NEW job is created; a continue
   * keeps the job's existing `traceId` (which may be absent on jobs written before PR-T1 — those fall
   * back to their own `jobId` at read time).
   */
  traceId?: string;
  /**
   * The vertical Async Todo queue this job is seeded from (PR-B). Every item is CREATED and BOUND to the
   * job inside the same transaction that creates the Job/Attempt/steps, so a queue can never exist
   * half-bound. `stepId` must equal the compiled step of that todo (the gateway compiles first).
   */
  asyncTodoQueue?: { queueId?: string; contracts: readonly { input: TodoItemInput; stepId: string }[];
    /** PR-C optimistic CAS against `board.boardRevision`, checked inside this same mutation. */
    expectedBoardRevision?: number };
  /**
   * The HORIZONTAL single-todo dispatch (PR-C). The todo is created (or, for an already-planned board
   * todo, re-validated against its frozen contract) AND bound to the new job in the SAME transaction:
   * `job.asyncTodoId` and `todo.jobs[].jobId` are never written apart (§4.1 invariant 1). `stepId` must
   * be the compiled single step of that todo — the gateway compiles it before `prepare`, so the native
   * gates still run for a one-item dispatch.
   */
  asyncTodoSingle?: {
    input: TodoItemInput;
    /** The caller's raw item, so an update keeps its recorded values for keys it did not send. */
    raw?: Record<string, unknown>;
    stepId: string;
    expectedBoardRevision?: number;
    expectedTodoRevision?: number;
  };
  /**
   * Trusted adapter only: converge a no-remote-ref `submission_unknown` on an options-pause round when
   * continuing or replaying under the same `clientRequestId`, without creating a duplicate attempt.
   */
  submissionUnknownConvergence?: 'awaiting_options';
  /** Trusted adapter only: when continuing from an awaiting-options preheat still in submitted/working, also supersede the job's current non-terminal attempt. */
  supersedePreviousAttempt?: boolean;
  /** Optional job-level submit mode and layered completion-policy patch (Tier 2). */
  submitMode?: StepSubmitMode;
  completionPolicy?: CompletionPolicyPatch;
}
export interface LedgerObservation {
  executionStatus?: ExecutionStatus; providerState?: string; phase?: string; checkedAt?: string; stale?: boolean;
  resultSummary?: string; structuredResultRef?: unknown; resultDigest?: string; resultRevision?: string;
  resultBrief?: string;
  resultBriefMeta?: LedgerResult['resultBriefMeta'];
  artifactLinks?: unknown[]; resultArtifacts?: unknown[]; backgroundTasksPending?: boolean; failureReason?: string; resultAvailable?: boolean; diagnostic?: string;
  /** Actual selected route & fallback trail recorded at dispatch acceptance. */
  routing?: AttemptRoutingRecord;
  /** The whitelisted failure facts of a failed round. */
  error?: SafeErrorSummary;
  /** Authoritative host usage for this round (PR-T2). Merged field-by-field, never downgraded. */
  metrics?: AttemptMetrics;
  /** Backfill the execution-host session ID when acceptance happened before the backend created/reported a session. */
  backendSessionId?: string;
  /** Trusted host-side recovery of a failed round after a person manually retried the child session to completion. */
  allowManualRecovery?: boolean;
}
export interface LegacyLedgerRecord {
  originSessionId: string; remote: string; taskId: string; contextId?: string; sessionId?: string;
  cwd?: string; agentPreset?: string; title?: string; executionStatus?: ExecutionStatus; providerState?: string;
  resultSummary?: string; artifactLinks?: unknown[]; createdAt?: string | null; checkedAt?: string; stale?: boolean;
  targetSnapshot?: LedgerTargetSnapshot;
}
export interface LedgerJobView extends LedgerJob {
  attempts: LedgerAttempt[]; children: LedgerJob[]; result?: LedgerResult; resultHistory: LedgerResult[];
  businessAcceptance?: BusinessAcceptance; acceptanceHistory: BusinessAcceptance[];
  /** The whitelisted failure facts of the current round. */
  error?: SafeErrorSummary;
  submissionStatus?: SubmissionStatus;
  awaitingOptions?: true;
  optionSelection?: unknown;
}
/** Terminal job facts moved out of the hot ledger into the gateway archive file, read back on demand. */
export interface ArchivedLedgerRecords {
  jobs: Record<string, LedgerJob>;
  attempts: Record<string, LedgerAttempt>;
  events: LedgerEvent[];
  /** Idempotency keys of the cold jobs, archived alongside them so an old clientRequestId still replays. */
  requests?: Record<string, RequestRecord>;
}
/** A lightweight identity-only projection for hot read paths that must not clone the whole ledger. */
export interface LedgerJobSummary {
  jobId: string; originSessionId: string; currentAttemptId: string; executionStatus: ExecutionStatus; targetId: string; title?: string; updatedAt: string;
  /** The causal trace this job belongs to (PR-T1); callers fall back to `jobId` when absent. */
  traceId?: string;
}

/** Options for one Async Todo batch write (PR-A). */
export interface AsyncTodoUpsertOptions {
  /** Optimistic CAS against `board.boardRevision`; a mismatch rejects the whole batch with 409. */
  expectedBoardRevision?: number;
  /** Idempotency key: a replay returns the recorded revision and never advances the board again. */
  clientRequestId?: string;
  /**
   * The actor that asked for the write, recorded on the board event. The gateway has already refused a
   * `person` claim (only the workbench may write one), so this is audit provenance, never authority.
   */
  decidedBy?: LedgerActor;
  now?: string;
}
export interface AsyncTodoUpsertResult {
  boardRevision: number;
  items: TodoItem[];
  /** True when an idempotent replay answered this call instead of a new write. */
  replayed: boolean;
}
export interface AsyncTodoBindOptions {
  stepId?: string;
  /** Optimistic CAS against `todo.todoRevision`. */
  expectedTodoRevision?: number;
  now?: string;
}
export interface AsyncTodoFilter {
  lifecycle?: TodoLifecycle;
  caseId?: string;
  limit?: number;
  offset?: number;
}

/** One item verdict on a vertical queue (§5.1 item 6). Never a `BusinessAcceptance` by itself. */
export interface AsyncTodoQueueReviewInput {
  todoId: string;
  reviewStatus: 'accepted' | 'changes_requested';
  note?: string;
  decidedBy?: LedgerActor;
  attemptId?: string;
  resultRevision?: string;
  resultDigest?: string;
  now?: string;
}

export interface AsyncTodoQueueReviewResult {
  review: TodoReviewRecord;
  /** The unique whole-contract acceptance, when this single review completed (or returned) the contract. */
  acceptance?: BusinessAcceptance;
  /** True when a `person` Todo keeps the queue at `blocked_human` until the workbench decides. */
  awaitingPerson: boolean;
}

/**
 * One verdict on a HORIZONTAL single-todo job (PR-C). It writes BOTH the item's `TodoReviewRecord` and the
 * ordinary coach `BusinessAcceptance` in one transaction, so a reviewer can never observe a todo that
 * claims a verdict the job's acceptance history does not carry.
 */
export interface AsyncTodoJobReviewInput {
  todoId: string;
  jobId: string;
  reviewStatus: 'accepted' | 'changes_requested';
  note?: string;
  /** Bound round facts; the gateway fills them from the current attempt when the caller omits them. */
  attemptId: string;
  resultRevision: string;
  resultDigest: string;
  decidedBy: LedgerActor;
  now?: string;
}

export interface AsyncTodoJobReviewResult {
  review: TodoReviewRecord;
  acceptance: BusinessAcceptance;
}

/** The whole-contract acceptance of one queue delivery (§5.1 item 6). */
export interface AsyncTodoQueueAcceptInput {
  decidedBy: LedgerActor;
  note?: string;
  attemptId?: string;
  resultRevision?: string;
  resultDigest?: string;
  now?: string;
}

/**
 * A runtime queue-tail mutation (§5.5). `append` is compiled OUTSIDE the transaction (freezes included);
 * the mutation itself is one synchronous CAS over BOTH revisions.
 */
export interface AsyncTodoQueueTailInput {
  expectedJobVersion: number;
  expectedBoardRevision: number;
  append?: CompiledAsyncTodoQueue;
  remove?: readonly string[];
  update?: readonly { todoId: string; goal?: string; gates?: Partial<StepGatesConfig> }[];
  now?: string;
}

export interface AsyncTodoQueueTailResult {
  jobVersion: number;
  queueRevision: number;
  boardRevision: number;
  appendedTodoIds: string[];
  removedTodoIds: string[];
  updatedTodoIds: string[];
}

/** Does this job (hot or archived) already own the Async Todo id? */
const jobReferencesAsyncTodo = (job: Pick<LedgerJob, 'asyncTodoId' | 'asyncTodoQueueId' | 'steps'>, todoId: string): boolean =>
  job.asyncTodoId === todoId || job.asyncTodoQueueId === todoId
  || (Array.isArray(job.steps) && job.steps.some(step => step?.asyncTodoId === todoId));

/** Does this job participate in ANY Async Todo contract (horizontal single or vertical queue)? */
const jobHasAsyncTodoBinding = (job: Pick<LedgerJob, 'asyncTodoId' | 'asyncTodoQueueId' | 'steps'>): boolean =>
  Boolean(job.asyncTodoId || job.asyncTodoQueueId)
  || (Array.isArray(job.steps) && job.steps.some(step => typeof step?.asyncTodoId === 'string'));

const terminal = new Set<ExecutionStatus>(['completed', 'failed', 'canceled', 'rejected']);
/**
 * True when a multi-step flow has fully ended: every step is `passed` or `canceled`.
 * `StepStatus` (step-orchestration.ts) has no `failed` member — a failed executor turn blocks its step
 * (`blocked`), which folds to `input_required` and is NOT terminal; `awaiting_approval` / `blocked` /
 * `locked` / `running` / `checking` therefore keep folding from the steps. This one predicate is shared
 * with the gateway's `stepJobIncomplete()` so the ledger and notice paths can never disagree.
 */
export function stepFlowIsTerminal(steps: readonly Pick<StepRecord, 'status'>[] | undefined | null): boolean {
  return Array.isArray(steps) && steps.length > 0 && steps.every(step => step.status === 'passed' || step.status === 'canceled');
}
/** Prepared and dispatching attempts reserve the round before backend acceptance. */
const inFlight = (attempt: LedgerAttempt): boolean =>
  !terminal.has(attempt.executionStatus) && ['prepared', 'dispatching', 'accepted'].includes(attempt.submissionStatus);
/**
 * Write-once timing anchors (PR-T1). Every provided anchor is applied with `??=` so the FIRST
 * observation wins: a repeated reconcile, a late duplicate callback or a replay can never move a
 * timestamp that was already recorded. `preparedAt` is the only anchor allowed to be back-filled when
 * an older record has no timing object at all.
 */
function stampAttemptTiming(attempt: LedgerAttempt, patch: Partial<AttemptTiming> & { addHumanWaitMs?: number }): void {
  const timing = attempt.timing ??= { preparedAt: patch.preparedAt ?? attempt.createdAt ?? now() };
  timing.preparedAt ??= patch.preparedAt ?? attempt.createdAt ?? now();
  if (patch.dispatchedAt !== undefined) timing.dispatchedAt ??= patch.dispatchedAt;
  if (patch.workingStartedAt !== undefined) timing.workingStartedAt ??= patch.workingStartedAt;
  if (patch.terminalAt !== undefined) timing.terminalAt ??= patch.terminalAt;
  if (patch.noticeDeliveredAt !== undefined) timing.noticeDeliveredAt ??= patch.noticeDeliveredAt;
  if (patch.noticeAckedAt !== undefined) timing.noticeAckedAt ??= patch.noticeAckedAt;
  const wait = patch.addHumanWaitMs ?? patch.humanWaitMs;
  if (wait !== undefined && Number.isFinite(wait) && wait > 0) {
    timing.humanWaitMs = Math.round((timing.humanWaitMs ?? 0) + wait);
  }
}
/**
 * Merge authoritative host usage (PR-T2) without ever downgrading a recorded fact. The host's sample is
 * final for the round it describes, so a repeated reconcile, a replay or a later poll that lost the
 * metrics cannot replace a number with `undefined` or shrink it. Every field is monotonic (a recorded
 * value only ever grows), unusable values are dropped rather than persisted, and the money path reuses
 * the same range/overflow guard the transport boundary applies — a telemetry sample must never be able
 * to fail a ledger write. Returns whether anything actually changed, so an unchanged poll never clones.
 */
function mergeAttemptMetrics(attempt: LedgerAttempt, patch: AttemptMetrics): boolean {
  const previous = attempt.metrics;
  const next: AttemptMetrics = { ...previous };
  let changed = previous === undefined;
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const monotonic = (key: 'tokens' | 'cachedTokens' | 'outputTokens' | 'costUsd' | 'maxConcurrency', value: number | undefined): void => {
    if (value === undefined) return;
    const before = next[key];
    if (before === undefined || value > before) { next[key] = value; changed = true; }
  };
  monotonic('tokens', count(patch.tokens));
  monotonic('outputTokens', count(patch.outputTokens));
  monotonic('maxConcurrency', count(patch.maxConcurrency));
  // S1: the cache bucket obeys the same consistency rule as the transport boundary. It can only be
  // accepted once the prompt total is known, and never when it exceeds that total.
  const cachedTokens = count(patch.cachedTokens);
  const promptTotal = next.tokens;
  if (cachedTokens !== undefined && promptTotal !== undefined && cachedTokens <= promptTotal) monotonic('cachedTokens', cachedTokens);
  const cost = hostCostUsd(patch.costUsd);
  if (cost !== undefined) monotonic('costUsd', cost);
  if (typeof patch.sampledAt === 'string' && Number.isFinite(Date.parse(patch.sampledAt))) {
    if (next.sampledAt === undefined) { next.sampledAt = patch.sampledAt; changed = true; }
  }
  if (!changed) return false;
  // An empty metrics object carries no fact: keep the field absent instead of writing a placeholder.
  if (Object.keys(next).length === 0) return false;
  attempt.metrics = next;
  return true;
}
/** The statuses that may carry failure facts. */
const failedExecutionStatuses = new Set<ExecutionStatus>(['failed', 'canceled', 'rejected']);
const statuses = new Set<ExecutionStatus>(['not_started', 'submitted', 'working', 'input_required', 'auth_required', 'completed', 'failed', 'canceled', 'rejected', 'unknown']);
const clone = <T>(value: T): T => structuredClone(value);
/** Flatten Zod issues into one deterministic, path-qualified message (never a serialized error object). */
const describeIssues = (issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string =>
  issues.map(issue => `${issue.path.map(String).join('.') || '<root>'}: ${issue.message}`).join('; ');
/** Structural equality for plain ledger records (stable-ordered JSON of internally-built objects). */
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Own-property test: prototype names such as `constructor` must never masquerade as stored records. */
const owns = (record: Record<string, unknown> | undefined, key: string): boolean => record !== undefined && Object.hasOwn(record, key);
const now = () => new Date().toISOString();
/** The newest of a record's activity timestamps, in epoch ms (0 when none is set). Shared by the gateway and ledger. */
export const latestTimestampMs = (...values: Array<string | null | undefined>): number =>
  values.reduce((max, value) => { const t = value ? Date.parse(value) : NaN; return Number.isFinite(t) && t > max ? t : max; }, 0);
const resultContent = (result: LedgerResult) => canonical({ resultSummary: result.resultSummary,
  structuredResultRef: result.structuredResultRef, artifactLinks: result.artifactLinks, resultArtifacts: result.resultArtifacts ?? [] });
/** A derived write-once brief attach carries no execution/result fact and must not emit events or re-anchor quiet clocks. */
const isResultBriefOnlyObservation = (input: LedgerObservation): boolean =>
  (input.resultBrief !== undefined || input.resultBriefMeta !== undefined)
  && input.executionStatus === undefined && input.providerState === undefined && input.phase === undefined
  && input.checkedAt === undefined && input.stale === undefined && input.resultSummary === undefined
  && input.structuredResultRef === undefined && input.resultDigest === undefined && input.resultRevision === undefined
  && input.artifactLinks === undefined && input.resultArtifacts === undefined && input.backgroundTasksPending === undefined && input.failureReason === undefined && input.resultAvailable === undefined
  && input.diagnostic === undefined && input.routing === undefined && input.error === undefined
  && input.metrics === undefined && input.backendSessionId === undefined && input.allowManualRecovery === undefined;
function nonempty(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a nonempty string`);
}
/** Canonical JSON, including nested object keys; unsupported values cannot acquire a misleading digest. */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`;
  if (value && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  throw new Error('Ledger request must contain JSON values');
}

/** Canonical idempotency key for a clientRequestId within one origin + operation (shared with gateway replay). */
export function ledgerRequestKey(sourceId: string, originSessionId: string, operation: string, clientRequestId: string): string {
  return canonical([sourceId, originSessionId, operation, clientRequestId]);
}

/** Dedup identity for queue-delivery artifact aggregation; NUL cannot appear in normalized artifact paths. */
export function queueDeliveryArtifactDedupKey(path: string, digest: string): string {
  return `${path}\0${digest}`;
}

export { type ExecutionProjectionHints, type JobAttemptByClientRequestId };

/** A frozen workflow reference: a 64-hex digest names exactly the bytes the job runs. */
function validatedWorkflowRef(ref: WorkflowRef): WorkflowRef {
  if (!ref || typeof ref !== 'object') throw new Error('workflowRef must be an object');
  if (typeof ref.digest !== 'string' || !/^[a-f0-9]{64}$/.test(ref.digest)) throw new Error('workflowRef.digest must be a SHA-256 hex digest');
  if (ref.source !== 'file' && ref.source !== 'inline') throw new Error('workflowRef.source must be "file" or "inline"');
  if (ref.workflowId !== undefined && (typeof ref.workflowId !== 'string' || !ref.workflowId.trim())) throw new Error('workflowRef.workflowId must be a nonempty string');
  if (ref.version !== undefined && (typeof ref.version !== 'string' || !ref.version.trim())) throw new Error('workflowRef.version must be a nonempty string');
  return { ...(ref.workflowId ? { workflowId: ref.workflowId } : {}), ...(ref.version ? { version: ref.version } : {}), digest: ref.digest, source: ref.source };
}

function validatedMountedSkills(skills: Record<string, MountedSkill>): Record<string, MountedSkill> {
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) throw new Error('mountedSkills must be an object');
  const entries = Object.entries(skills);
  if (entries.length > 1000) throw new Error('mountedSkills may contain at most 1000 skills');
  const output: Record<string, MountedSkill> = {};
  for (const [name, skill] of entries) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`Unsafe mounted skill name: ${JSON.stringify(name)}`);
    if (!skill || typeof skill !== 'object' || Array.isArray(skill) || Object.keys(skill).some(key => key !== 'kind' && key !== 'revision')) {
      throw new Error(`Invalid mounted skill record: ${name}`);
    }
    if (skill.kind !== 'atomic' && skill.kind !== 'composite') throw new Error(`Invalid mounted skill kind: ${name}`);
    if (typeof skill.revision !== 'string' || !/^[a-f0-9]{64}$/.test(skill.revision)) throw new Error(`Invalid mounted skill revision: ${name}`);
    output[name] = { kind: skill.kind, revision: skill.revision };
  }
  canonical(output);
  return output;
}

function validatedAcceptanceLock(lock: AcceptanceLock): AcceptanceLock {
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('acceptanceLock must be an object');
  const allowed = new Set(['checklistRef', 'checklistDigest', 'rubricRef', 'rubricDigest', 'lockedAt']);
  if (Object.keys(lock).some(key => !allowed.has(key))) throw new Error('acceptanceLock contains an unknown field');
  if (typeof lock.lockedAt !== 'string' || !Number.isFinite(Date.parse(lock.lockedAt))) throw new Error('acceptanceLock.lockedAt must be an ISO timestamp');
  for (const prefix of ['checklist', 'rubric'] as const) {
    const ref = lock[`${prefix}Ref`], digest = lock[`${prefix}Digest`];
    if (ref === undefined && digest === undefined) continue;
    if (typeof ref !== 'string' || !ref.trim()) throw new Error(`acceptanceLock.${prefix}Ref must be a nonempty string`);
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error(`acceptanceLock.${prefix}Digest must be a SHA-256 hex digest`);
  }
  return { ...(lock.checklistRef !== undefined ? { checklistRef: lock.checklistRef, checklistDigest: lock.checklistDigest } : {}),
    ...(lock.rubricRef !== undefined ? { rubricRef: lock.rubricRef, rubricDigest: lock.rubricDigest } : {}), lockedAt: lock.lockedAt };
}

function safeSnapshot(value: LedgerTargetSnapshot): void {
  nonempty(value.targetId, 'targetId');
  const inspect = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    for (const [key, nested] of Object.entries(item)) {
      if (/^(token|password|secret|authorization|apiKey|accessToken|refreshToken)$/i.test(key) && nested !== undefined) {
        throw new Error(`Plaintext credential field is not allowed in targetSnapshot: ${key}`);
      }
      inspect(nested);
    }
  };
  inspect(value); canonical(value);
}

// -------------------------------------------------------------------------------------------------
// SQLite-mode copy-on-write overlay.
//
// The live `LedgerState` is NEVER cloned or mutated while a mutation runs. Instead a tiny overlay is
// built around it: reading or writing one record clones only that record into the overlay, appending
// an event records only the new event, and the small side collections (handoffs/conventions/cases/...)
// are lazily cloned only when an operation actually touches them. The delta persisted is built from
// exactly the touched records (`O(touched)`, not `O(ledger)`), and the live state is merged back from
// the overlay only after the backend transaction commits. Any failure discards the overlay, so memory
// is untouched and rollback is free — no dirty job/attempt, orphan request key or drifted sequence.
// -------------------------------------------------------------------------------------------------

const ARRAY_FIELDS = ['handoffs', 'conventions', 'artifactSpaces', 'receipts', 'facts'] as const;
type ArrayField = (typeof ARRAY_FIELDS)[number];

/** Copy-on-write view over one live `Record<string,V>` map: reads clone only the touched record. */
class CowMap<V extends object> {
  private readonly dirty = new Map<string, V>();
  private readonly removed = new Set<string>();
  constructor(private readonly live: Record<string, V>) {}
  get(key: string): V | undefined {
    if (this.dirty.has(key)) return this.dirty.get(key);
    if (this.removed.has(key)) return undefined;
    if (!owns(this.live, key)) return undefined;
    const copy = clone(this.live[key]);
    this.dirty.set(key, copy);
    return copy;
  }
  peek(key: string): V | undefined {
    if (this.dirty.has(key)) return this.dirty.get(key);
    if (this.removed.has(key)) return undefined;
    return owns(this.live, key) ? this.live[key] : undefined;
  }
  set(key: string, value: V): void { this.dirty.set(key, value); this.removed.delete(key); }
  delete(key: string): void { this.dirty.delete(key); if (owns(this.live, key)) this.removed.add(key); }
  has(key: string): boolean { return this.dirty.has(key) || (!this.removed.has(key) && owns(this.live, key)); }
  ownKeys(): string[] {
    const keys = Object.keys(this.live).filter(key => !this.removed.has(key));
    for (const key of this.dirty.keys()) if (!owns(this.live, key) && !this.removed.has(key)) keys.push(key);
    return keys;
  }
  changedEntries(): Array<[string, V]> { return [...this.dirty.entries()]; }
  removedKeys(): string[] { return [...this.removed]; }
}

/** Present a {@link CowMap} as a plain `Record` so `state.jobs[key]` / `Object.hasOwn` behave normally. */
function cowMapProxy<V extends object>(map: CowMap<V>): Record<string, V> {
  return new Proxy(Object.create(null) as Record<string, V>, {
    get: (_target, prop) => {
      if (typeof prop !== 'string') return prop === Symbol.toStringTag ? 'Object' : undefined;
      return map.get(prop);
    },
    set: (_target, prop, value) => { if (typeof prop === 'string') { map.set(prop, value as V); return true; } return false; },
    deleteProperty: (_target, prop) => { if (typeof prop === 'string') { map.delete(prop); return true; } return false; },
    has: (_target, prop) => (typeof prop === 'string' ? map.has(prop) : false),
    ownKeys: () => map.ownKeys(),
    getOwnPropertyDescriptor: (_target, prop) => {
      if (typeof prop === 'string' && map.has(prop)) return { configurable: true, enumerable: true, writable: true, value: map.peek(prop) };
      return undefined;
    },
  });
}

/** Append-only view over the live event log: a normal mutation only records the newly pushed events. */
class EventLogOverlay {
  private appended: LedgerEvent[] = [];
  private replaced?: LedgerEvent[];
  constructor(private readonly live: LedgerEvent[]) {}
  get length(): number { return this.replaced ? this.replaced.length : this.live.length + this.appended.length; }
  push(...items: LedgerEvent[]): number {
    if (this.replaced) this.replaced.push(...items); else this.appended.push(...items);
    return this.length;
  }
  private view(): readonly LedgerEvent[] {
    return this.replaced ? this.replaced : (this.appended.length ? [...this.live, ...this.appended] : this.live);
  }
  map<T>(fn: (event: LedgerEvent, index: number) => T): T[] { return this.view().map(fn); }
  filter(fn: (event: LedgerEvent, index: number) => boolean): LedgerEvent[] { return [...this.view()].filter(fn); }
  some(fn: (event: LedgerEvent) => boolean): boolean { return this.view().some(fn); }
  forEach(fn: (event: LedgerEvent) => void): void { this.view().forEach(fn); }
  [Symbol.iterator](): Iterator<LedgerEvent> { return this.view()[Symbol.iterator](); }
  replaceWith(events: LedgerEvent[]): void { this.replaced = events; this.appended = []; }
  get appendedEvents(): LedgerEvent[] { return this.replaced ? [] : this.appended; }
  get replacedEvents(): LedgerEvent[] | undefined { return this.replaced; }
}

/** A whole-mutation working view over one live `LedgerState` that persists only what it touches. */
class LedgerOverlay {
  readonly facade: LedgerState;
  private readonly jobs: CowMap<LedgerJob>;
  private readonly attempts: CowMap<LedgerAttempt>;
  private readonly requests: CowMap<RequestRecord>;
  private readonly ticketSubmitRequests: CowMap<TicketSubmitIdempotencyRecord>;
  private readonly acceptances: CowMap<BusinessAcceptance[]>;
  private readonly tickets: CowMap<Ticket>;
  private readonly cases: CowMap<CaseRecord>;
  private readonly asyncTodos: CowMap<AsyncTodoBoard>;
  private readonly events: EventLogOverlay;
  private readonly jobsProxy: Record<string, LedgerJob>;
  private readonly attemptsProxy: Record<string, LedgerAttempt>;
  private readonly requestsProxy: Record<string, RequestRecord>;
  private readonly ticketSubmitRequestsProxy: Record<string, TicketSubmitIdempotencyRecord>;
  private readonly acceptancesProxy: Record<string, BusinessAcceptance[]>;
  private readonly ticketsProxy: Record<string, Ticket>;
  private readonly casesProxy: Record<string, CaseRecord>;
  private readonly asyncTodosProxy: Record<string, AsyncTodoBoard>;
  private readonly arrayValues = new Map<ArrayField, unknown[]>();
  private readonly scalars: { version: LedgerState['version']; sourceId: string; nextSequence: number };

  constructor(private readonly liveState: LedgerState, private readonly attemptsByJob: Map<string, Set<string>>) {
    this.jobs = new CowMap(liveState.jobs);
    this.attempts = new CowMap(liveState.attempts);
    this.requests = new CowMap(liveState.requests);
    this.ticketSubmitRequests = new CowMap(liveState.ticketSubmitRequests ?? {});
    this.acceptances = new CowMap(liveState.acceptances);
    this.tickets = new CowMap(liveState.tickets ?? {});
    this.cases = new CowMap(liveState.cases ?? {});
    this.asyncTodos = new CowMap(liveState.asyncTodos ?? {});
    this.events = new EventLogOverlay(liveState.events);
    this.jobsProxy = cowMapProxy(this.jobs);
    this.attemptsProxy = cowMapProxy(this.attempts);
    this.requestsProxy = cowMapProxy(this.requests);
    this.ticketSubmitRequestsProxy = cowMapProxy(this.ticketSubmitRequests);
    this.acceptancesProxy = cowMapProxy(this.acceptances);
    this.ticketsProxy = cowMapProxy(this.tickets);
    this.casesProxy = cowMapProxy(this.cases);
    this.asyncTodosProxy = cowMapProxy(this.asyncTodos);
    this.scalars = { version: liveState.version, sourceId: liveState.sourceId, nextSequence: liveState.nextSequence };
    this.facade = this.buildFacade();
  }

  private buildFacade(): LedgerState {
    return new Proxy({} as LedgerState, {
      get: (_target, prop) => this.read(prop),
      set: (_target, prop, value) => { this.write(prop, value); return true; },
      has: (_target, prop) => typeof prop === 'string',
      ownKeys: () => ['version', 'sourceId', 'jobs', 'attempts', 'requests', 'events', 'nextSequence',
        'acceptances', 'tickets', 'ticketSubmitRequests', 'handoffs', 'conventions', 'artifactSpaces', 'cases', 'receipts', 'facts', 'asyncTodos'],
      getOwnPropertyDescriptor: (_target, prop) => {
        if (typeof prop === 'string') return { configurable: true, enumerable: true, writable: true, value: this.read(prop) };
        return undefined;
      },
    });
  }

  private read(prop: string | symbol): unknown {
    if (typeof prop !== 'string') return prop === Symbol.toStringTag ? 'Object' : undefined;
    switch (prop) {
      case 'version': return this.scalars.version;
      case 'sourceId': return this.scalars.sourceId;
      case 'nextSequence': return this.scalars.nextSequence;
      case 'jobs': return this.jobsProxy;
      case 'attempts': return this.attemptsProxy;
      case 'requests': return this.requestsProxy;
      case 'ticketSubmitRequests': return this.ticketSubmitRequestsProxy;
      case 'acceptances': return this.acceptancesProxy;
      case 'tickets': return this.ticketsProxy;
      case 'cases': return this.casesProxy;
      case 'asyncTodos': return this.asyncTodosProxy;
      case 'events': return this.events;
      case 'handoffs': case 'conventions': case 'artifactSpaces': case 'receipts': case 'facts':
        return this.arrayValue(prop);
      default: return undefined;
    }
  }

  private write(prop: string | symbol, value: unknown): void {
    if (typeof prop !== 'string') return;
    switch (prop) {
      case 'nextSequence': this.scalars.nextSequence = Number(value); return;
      case 'version': this.scalars.version = value as LedgerState['version']; return;
      case 'sourceId': this.scalars.sourceId = value as string; return;
      case 'events': this.events.replaceWith(value as LedgerEvent[]); return;
      case 'handoffs': case 'conventions': case 'artifactSpaces': case 'receipts': case 'facts':
        this.arrayValues.set(prop, value as unknown[]); return;
      case 'asyncTodos':
        // A whole-map assignment replaces the visible boards, so a caller that swaps the collection
        // cannot be silently ignored (the default branch below would drop it).
        this.replaceAsyncTodos(value as Record<string, AsyncTodoBoard>); return;
      default:
        // Maps are mutated through their proxy, never reassigned wholesale; ignore any stray write.
        return;
    }
  }

  /** Replace the visible board map in place (used only by a whole-collection write). */
  private replaceAsyncTodos(next: Record<string, AsyncTodoBoard>): void {
    const incoming = next && typeof next === 'object' ? next : {};
    for (const key of this.asyncTodos.ownKeys()) if (!owns(incoming, key)) this.asyncTodos.delete(key);
    for (const [key, board] of Object.entries(incoming)) this.asyncTodos.set(key, board);
  }

  private arrayValue(name: ArrayField): unknown[] | undefined {
    if (this.arrayValues.has(name)) return this.arrayValues.get(name);
    const live = (this.liveState as unknown as Record<string, unknown>)[name] as unknown[] | undefined;
    if (live === undefined) return undefined;
    const copy = clone(live);
    this.arrayValues.set(name, copy);
    return copy;
  }

  /** The attempts of one job, from the O(1) index plus any attempt this mutation created/changed. */
  attemptsForJob(jobId: string): LedgerAttempt[] {
    const ids = new Set<string>(this.attemptsByJob.get(jobId) ?? []);
    const removed = new Set(this.attempts.removedKeys());
    for (const [attemptId, attempt] of this.attempts.changedEntries()) if (attempt.jobId === jobId && !removed.has(attemptId)) ids.add(attemptId);
    for (const attemptId of removed) ids.delete(attemptId);
    const output: LedgerAttempt[] = [];
    for (const attemptId of ids) { const attempt = this.attempts.peek(attemptId); if (attempt && attempt.jobId === jobId) output.push(attempt); }
    return output;
  }

  /** Every attempt visible to this mutation without cloning untouched records (used by legacy migration). */
  peekAllAttempts(): LedgerAttempt[] {
    const removed = new Set(this.attempts.removedKeys());
    const output: LedgerAttempt[] = [];
    const seen = new Set<string>();
    for (const attemptId of Object.keys(this.liveState.attempts)) {
      if (removed.has(attemptId)) continue;
      const attempt = this.attempts.peek(attemptId);
      if (attempt) { output.push(attempt); seen.add(attemptId); }
    }
    for (const [attemptId, attempt] of this.attempts.changedEntries()) if (!seen.has(attemptId) && !removed.has(attemptId)) output.push(attempt);
    return output;
  }

  peekJob(jobId: string): LedgerJob | undefined { return this.jobs.peek(jobId); }

  /**
   * Every job visible to this mutation **without cloning** untouched records. `Object.values(facade
   * .jobs)` would clone each job into the overlay and turn one small write into a whole-ledger write,
   * so any scan (e.g. "is this todoId already referenced by a job?") must go through this.
   */
  peekAllJobs(): LedgerJob[] {
    const removed = new Set(this.jobs.removedKeys());
    const output: LedgerJob[] = [];
    const seen = new Set<string>();
    for (const jobId of Object.keys(this.liveState.jobs)) {
      if (removed.has(jobId)) continue;
      const job = this.jobs.peek(jobId);
      if (job) { output.push(job); seen.add(jobId); }
    }
    for (const [jobId, job] of this.jobs.changedEntries()) if (!seen.has(jobId) && !removed.has(jobId)) output.push(job);
    return output;
  }

  /** Build the incremental delta from exactly the records this mutation touched. */
  buildDelta(rehydratedEventIds?: Set<string>): LedgerDelta {
    const live = this.liveState;
    const upsertJobs = this.changed(this.jobs, live.jobs);
    const deleteJobIds = this.jobs.removedKeys();
    const upsertAttempts = this.changed(this.attempts, live.attempts);
    const deleteAttemptIds = this.attempts.removedKeys();
    const upsertRequests: Record<string, RequestRecord> = {};
    for (const [key, record] of this.requests.changedEntries()) {
      const previous = owns(live.requests, key) ? live.requests[key] : undefined;
      if (!previous || !sameJson(previous, record)) upsertRequests[key] = record;
    }
    const deleteRequestKeys = this.requests.removedKeys();
    const liveTicketSubmit = live.ticketSubmitRequests ?? {};
    const upsertTicketSubmitRequests: Record<string, TicketSubmitIdempotencyRecord> = {};
    for (const [key, record] of this.ticketSubmitRequests.changedEntries()) {
      const previous = owns(liveTicketSubmit, key) ? liveTicketSubmit[key] : undefined;
      if (!previous || !sameJson(previous, record)) upsertTicketSubmitRequests[key] = record;
    }
    const deleteTicketSubmitRequestKeys = this.ticketSubmitRequests.removedKeys();
    const appendEvents = this.events.appendedEvents.filter(event => !(rehydratedEventIds?.has(event.eventId) ?? false));
    const replaceEvents = this.events.replacedEvents;

    const acceptances: Record<string, BusinessAcceptance[]> = {};
    for (const [key, list] of this.acceptances.changedEntries()) {
      const previous = owns(live.acceptances, key) ? live.acceptances[key] : undefined;
      if (!previous || !sameJson(previous, list)) acceptances[key] = list;
    }
    const liveTickets = live.tickets ?? {}, liveCases = live.cases ?? {};
    const tickets: Record<string, Ticket> = {};
    for (const [key, ticket] of this.tickets.changedEntries()) {
      const previous = owns(liveTickets, key) ? liveTickets[key] : undefined;
      if (!previous || !sameJson(previous, ticket)) tickets[key] = ticket;
    }
    const cases: Record<string, CaseRecord> = {};
    for (const [key, record] of this.cases.changedEntries()) {
      const previous = owns(liveCases, key) ? liveCases[key] : undefined;
      if (!previous || !sameJson(previous, record)) cases[key] = record;
    }
    const liveAsyncTodos = live.asyncTodos ?? {};
    const asyncTodos: Record<string, AsyncTodoBoard> = {};
    for (const [key, board] of this.asyncTodos.changedEntries()) {
      const previous = owns(liveAsyncTodos, key) ? liveAsyncTodos[key] : undefined;
      if (!previous || !sameJson(previous, board)) asyncTodos[key] = board;
    }
    const arrayDelta = (name: ArrayField): { changed: boolean; value: unknown[] } => {
      const value = this.arrayValues.get(name);
      if (value === undefined) return { changed: false, value: [] };
      const previous = (live as unknown as Record<string, unknown>)[name] as unknown[] | undefined;
      return { changed: !sameJson(value, previous ?? []), value };
    };
    const handoffs = arrayDelta('handoffs'), conventions = arrayDelta('conventions'), artifactSpaces = arrayDelta('artifactSpaces');
    const receipts = arrayDelta('receipts'), facts = arrayDelta('facts');
    return {
      sourceId: this.scalars.sourceId, nextSequence: this.scalars.nextSequence,
      upsertJobs, deleteJobIds, upsertAttempts, deleteAttemptIds, upsertRequests, deleteRequestKeys,
      ...(Object.keys(upsertTicketSubmitRequests).length ? { upsertTicketSubmitRequests } : {}),
      ...(deleteTicketSubmitRequestKeys.length ? { deleteTicketSubmitRequestKeys } : {}),
      appendEvents, ...(replaceEvents ? { replaceEvents } : {}),
      acceptancesChanged: Object.keys(acceptances).length > 0, acceptances,
      ticketsChanged: Object.keys(tickets).length > 0, tickets,
      handoffsChanged: handoffs.changed, handoffs: handoffs.value as Handoff[],
      conventionsChanged: conventions.changed, conventions: conventions.value as HandoffConvention[],
      artifactSpacesChanged: artifactSpaces.changed, artifactSpaces: artifactSpaces.value as ArtifactSpace[],
      casesChanged: Object.keys(cases).length > 0, cases,
      receiptsChanged: receipts.changed, receipts: receipts.value as CaseReceipt[],
      factsChanged: facts.changed, facts: facts.value as CaseFact[],
      asyncTodosChanged: Object.keys(asyncTodos).length > 0, asyncTodos,
    };
  }

  private changed<V extends object>(map: CowMap<V>, live: Record<string, V>): V[] {
    const output: V[] = [];
    for (const [key, value] of map.changedEntries()) {
      const previous = owns(live, key) ? live[key] : undefined;
      if (!previous || !sameJson(previous, value)) output.push(value);
    }
    return output;
  }

  /** Merge the touched records into the live state and keep the attempts-by-job index in sync. */
  commit(): void {
    const state = this.liveState;
    const removedAttempts = new Set(this.attempts.removedKeys());
    for (const attemptId of removedAttempts) { const attempt = state.attempts[attemptId]; if (attempt) this.unindex(attempt.jobId, attemptId); }
    for (const jobId of this.jobs.removedKeys()) delete state.jobs[jobId];
    for (const [jobId, job] of this.jobs.changedEntries()) state.jobs[jobId] = job;
    for (const attemptId of removedAttempts) delete state.attempts[attemptId];
    for (const [attemptId, attempt] of this.attempts.changedEntries()) { state.attempts[attemptId] = attempt; this.index(attempt.jobId, attemptId); }
    for (const key of this.requests.removedKeys()) delete state.requests[key];
    for (const [key, record] of this.requests.changedEntries()) state.requests[key] = record;
    if (this.ticketSubmitRequests.changedEntries().length || this.ticketSubmitRequests.removedKeys().length) {
      state.ticketSubmitRequests ??= {};
      for (const key of this.ticketSubmitRequests.removedKeys()) delete state.ticketSubmitRequests[key];
      for (const [key, record] of this.ticketSubmitRequests.changedEntries()) state.ticketSubmitRequests[key] = record;
    }
    for (const [key, list] of this.acceptances.changedEntries()) state.acceptances[key] = list;
    if (this.tickets.changedEntries().length) { state.tickets ??= {}; for (const [key, ticket] of this.tickets.changedEntries()) state.tickets[key] = ticket; }
    if (this.cases.changedEntries().length) { state.cases ??= {}; for (const [key, record] of this.cases.changedEntries()) state.cases[key] = record; }
    if (this.asyncTodos.changedEntries().length || this.asyncTodos.removedKeys().length) {
      state.asyncTodos ??= {};
      for (const key of this.asyncTodos.removedKeys()) delete state.asyncTodos[key];
      for (const [key, board] of this.asyncTodos.changedEntries()) state.asyncTodos[key] = board;
    }
    for (const name of ARRAY_FIELDS) if (this.arrayValues.has(name)) (state as unknown as Record<string, unknown>)[name] = this.arrayValues.get(name);
    if (this.events.replacedEvents) state.events = this.events.replacedEvents;
    else if (this.events.appendedEvents.length) state.events.push(...this.events.appendedEvents);
    state.nextSequence = this.scalars.nextSequence;
    state.version = this.scalars.version;
  }

  private index(jobId: string, attemptId: string): void {
    let set = this.attemptsByJob.get(jobId);
    if (!set) { set = new Set(); this.attemptsByJob.set(jobId, set); }
    set.add(attemptId);
  }

  private unindex(jobId: string, attemptId: string): void {
    const set = this.attemptsByJob.get(jobId);
    if (set) { set.delete(attemptId); if (!set.size) this.attemptsByJob.delete(jobId); }
  }
}

export class JobLedger {
  private state: LedgerState;
  /** Cold terminal records (jobs/attempts/events) archived elsewhere; queried read-only for historical lookups. */
  private archiveSource?: () => ArchivedLedgerRecords | undefined;
  /** O(1) in-memory index of archived idempotency keys, supplied by the gateway so a hot miss never re-parses the archive. */
  private archivedRequestLookup?: (requestKey: string) => RequestRecord | undefined;
  /** Per-mutation set of event ids that a {@link LedgerBackend.rehydrateJob} already placed in the hot table. */
  private rehydratedEventIds?: Set<string>;
  /** O(1) index from a job id to the ids of its hot attempts, so `refresh()` never scans the whole attempts map. */
  private readonly attemptsByJob = new Map<string, Set<string>>();
  /** Maps the current SQLite-mode mutation facade back to its overlay, so `refresh()` can use the index. */
  private readonly overlayOf = new WeakMap<object, LedgerOverlay>();
  /**
   * `onCommit` runs AFTER a mutation is durable on EITHER backend (JSON `persist` or the SQLite
   * transaction commit), and is never called for a rolled-back mutation. Observers (the gateway's SSE
   * publisher) hang here so they behave identically on both backends instead of only on JSON.
   */
  constructor(initial: LedgerState | undefined, private readonly persist: (next: LedgerState) => void, private readonly backend?: LedgerBackend,
    private readonly options: { onCommit?: (state: LedgerState) => void } = {}) {
    if (initial) {
      if (initial.version !== 1 || !initial.sourceId || !initial.jobs || !initial.attempts || !initial.requests || !Array.isArray(initial.events)
        || !Number.isSafeInteger(initial.nextSequence) || !initial.acceptances) throw new Error('Invalid execution ledger state');
      this.state = { ...clone(initial), tickets: clone(initial.tickets ?? {}), handoffs: clone(initial.handoffs ?? []),
        ticketSubmitRequests: clone(initial.ticketSubmitRequests ?? {}),
        conventions: clone(initial.conventions ?? []), artifactSpaces: clone(initial.artifactSpaces ?? []),
        cases: clone(initial.cases ?? {}), receipts: clone(initial.receipts ?? []), facts: clone(initial.facts ?? []),
        asyncTodos: clone(initial.asyncTodos ?? {}) };
    } else {
      this.state = { version: 1, sourceId: randomUUID(), jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1, acceptances: {}, tickets: {},
        ticketSubmitRequests: {},
        handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [], asyncTodos: {} };
    }
    for (const [attemptId, attempt] of Object.entries(this.state.attempts)) this.indexAttempt(attempt.jobId, attemptId);
  }
  private indexAttempt(jobId: string, attemptId: string): void {
    let set = this.attemptsByJob.get(jobId);
    if (!set) { set = new Set(); this.attemptsByJob.set(jobId, set); }
    set.add(attemptId);
  }
  private unindexAttempt(jobId: string, attemptId: string): void {
    const set = this.attemptsByJob.get(jobId);
    if (set) { set.delete(attemptId); if (!set.size) this.attemptsByJob.delete(jobId); }
  }
  snapshot(): LedgerState { return clone(this.state); }
  /**
   * A read-only view of the in-memory hot state for in-process projections (workbench reads). Callers must
   * never mutate it; it exists to avoid cloning the whole multi-megabyte ledger on every projection.
   */
  readonlyState(): LedgerState { return this.state; }
  /** The gateway supplies the archived terminal records so historical reads can pass through to cold storage. */
  setArchivedLedgerSource(read: () => ArchivedLedgerRecords | undefined): void { this.archiveSource = read; }
  /**
   * The gateway supplies an O(1) in-memory index of archived idempotency keys. When present, a `replay()` hot
   * miss consults only this index instead of the (potentially tens-of-MB) archive file, so a brand-new
   * `clientRequestId` submit never pays for a full archive re-parse. Only a real hit dereferences the archive.
   */
  setArchivedRequestLookup(lookup: (requestKey: string) => RequestRecord | undefined): void { this.archivedRequestLookup = lookup; }
  private archivedRecords(): ArchivedLedgerRecords | undefined { try { return this.archiveSource?.(); } catch { return undefined; } }
  private hotJob(jobId: string): LedgerJob | undefined { return Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined; }
  private hotAttempt(attemptId: string): LedgerAttempt | undefined { return Object.hasOwn(this.state.attempts, attemptId) ? this.state.attempts[attemptId] : undefined; }
  private archivedJob(jobId: string): LedgerJob | undefined {
    const jobs = this.archivedRecords()?.jobs;
    return owns(jobs, jobId) ? jobs![jobId] : undefined;
  }
  private archivedAttempt(attemptId: string): LedgerAttempt | undefined {
    const attempts = this.archivedRecords()?.attempts;
    return owns(attempts, attemptId) ? attempts![attemptId] : undefined;
  }
  private archivedRequest(requestKey: string): RequestRecord | undefined {
    const requests = this.archivedRecords()?.requests;
    return owns(requests, requestKey) ? requests![requestKey] : undefined;
  }
  /** A job record from the SQLite cold/hot partitions (backend mode) or the JSON archive. */
  private externalJob(jobId: string): LedgerJob | undefined {
    if (this.backend) return this.backend.findJob(jobId);
    return this.archivedJob(jobId);
  }
  /** An attempt record from the SQLite cold/hot partitions (backend mode) or the JSON archive. */
  private externalAttempt(attemptId: string): LedgerAttempt | undefined {
    if (this.backend) return this.backend.findAttempt(attemptId);
    return this.archivedAttempt(attemptId);
  }
  /** A request key from SQLite (both partitions) or the JSON archive index. */
  private externalRequest(requestKey: string): RequestRecord | undefined {
    if (this.backend) return this.backend.findRequest(requestKey);
    return this.archivedRequestLookup ? this.archivedRequestLookup(requestKey) : this.archivedRequest(requestKey);
  }
  /** All attempts of a job from the SQLite backend (hot or cold) — never materializes the whole cold zone. */
  private externalAttemptsFor(jobId: string): LedgerAttempt[] {
    if (this.backend) return this.backend.findAttemptsByJob(jobId);
    return Object.values(this.archivedRecords()?.attempts ?? {}).filter(attempt => attempt.jobId === jobId);
  }
  /**
   * Pull an archived terminal job (with its attempts and events) back into the hot state, so it can be
   * continued, replaced or referenced by a new task. A no-op when the job is already hot or absent from the
   * archive. The archive keeps its own copy; the hot copy is authoritative again until the next archive pass.
   */
  private rehydrateInto(state: LedgerState, jobId: string): void {
    if (Object.hasOwn(state.jobs, jobId)) return;
    if (this.backend) {
      // Move the cold rows back to hot inside the caller's transaction and load them into hot memory.
      const rehydrated = this.backend.rehydrateJob(jobId);
      if (!rehydrated) return;
      state.jobs[jobId] = clone(rehydrated.job);
      for (const attempt of rehydrated.attempts)
        if (!Object.hasOwn(state.attempts, attempt.attemptId)) state.attempts[attempt.attemptId] = clone(attempt);
      const seen = new Set(state.events.map(event => event.eventId));
      for (const event of rehydrated.events)
        if (!seen.has(event.eventId)) { state.events.push(clone(event)); seen.add(event.eventId); this.rehydratedEventIds?.add(event.eventId); }
      return;
    }
    const archived = this.archivedRecords();
    if (!archived || !owns(archived.jobs, jobId)) return;
    state.jobs[jobId] = clone(archived.jobs[jobId]!);
    for (const [attemptId, attempt] of Object.entries(archived.attempts ?? {}))
      if (attempt.jobId === jobId && !Object.hasOwn(state.attempts, attemptId)) state.attempts[attemptId] = clone(attempt);
    const seen = new Set(state.events.map(event => event.eventId));
    for (const event of archived.events ?? [])
      if (event.jobId === jobId && !seen.has(event.eventId)) { state.events.push(clone(event)); seen.add(event.eventId); }
  }
  private attemptsFor(jobId: string): LedgerAttempt[] {
    const hot = Object.values(this.state.attempts).filter(attempt => attempt.jobId === jobId);
    if (hot.length) return hot;
    return this.externalAttemptsFor(jobId);
  }
  /** A single hot (or archived) attempt clone, without cloning the whole ledger. */
  findAttemptReadonly(attemptId: string): LedgerAttempt | undefined {
    const attempt = this.hotAttempt(attemptId) ?? this.externalAttempt(attemptId);
    return attempt ? clone(attempt) : undefined;
  }
  /** A single hot (or archived) job clone, without cloning the whole ledger. */
  findJobReadonly(jobId: string): LedgerJob | undefined {
    const job = this.hotJob(jobId) ?? this.externalJob(jobId);
    return job ? clone(job) : undefined;
  }
  /**
   * Look up all persisted jobs/attempts (hot and cold/archived) matching any of the given backend
   * session IDs (via `attempt.backendRunRef.sessionId` or `job.sessions[role].sessionId`).
   */
  findAttemptsByBackendSession(sessionIds: readonly string[]): Array<{ job: LedgerJob; attempt: LedgerAttempt }> {
    const wanted = new Set(sessionIds.map(s => s.trim()).filter(Boolean));
    if (wanted.size === 0) return [];
    const seenAttemptIds = new Set<string>();
    const out: Array<{ job: LedgerJob; attempt: LedgerAttempt }> = [];

    const matchAttempt = (job: LedgerJob, attempt: LedgerAttempt): boolean => {
      if (attempt.backendRunRef?.sessionId !== undefined) {
        return wanted.has(attempt.backendRunRef.sessionId);
      }
      const roleSession = job.sessions?.[attempt.sessionRole ?? 'executor']?.sessionId
        ?? job.sessions?.executor?.sessionId;
      return roleSession !== undefined && wanted.has(roleSession);
    };

    // 1) Hot memory.
    for (const attempt of Object.values(this.state.attempts)) {
      const job = this.hotJob(attempt.jobId);
      if (!job) continue;
      if (!matchAttempt(job, attempt)) continue;
      seenAttemptIds.add(attempt.attemptId);
      out.push({ job: clone(job), attempt: clone(attempt) });
    }

    // 2) Cold/archived partition (SQLite backend or JSON archive).
    if (this.backend?.findAttemptsByBackendSession) {
      for (const pair of this.backend.findAttemptsByBackendSession([...wanted])) {
        if (seenAttemptIds.has(pair.attempt.attemptId)) continue;
        seenAttemptIds.add(pair.attempt.attemptId);
        out.push({ job: clone(pair.job), attempt: clone(pair.attempt) });
      }
    } else {
      const archived = this.archivedRecords();
      if (archived) {
        for (const attempt of Object.values(archived.attempts ?? {})) {
          if (seenAttemptIds.has(attempt.attemptId)) continue;
          const job = this.hotJob(attempt.jobId) ?? (owns(archived.jobs, attempt.jobId) ? archived.jobs[attempt.jobId] : undefined);
          if (!job || !matchAttempt(job, attempt)) continue;
          seenAttemptIds.add(attempt.attemptId);
          out.push({ job: clone(job), attempt: clone(attempt) });
        }
      }
    }

    return out;
  }
  /** Identity-only job summary for hot read paths (retention/telemetry), never a whole-ledger clone. */
  getJobSummary(jobId: string): LedgerJobSummary | undefined {
    const job = this.hotJob(jobId) ?? this.externalJob(jobId);
    if (!job) return undefined;
    return { jobId: job.jobId, originSessionId: job.originSessionId, currentAttemptId: job.currentAttemptId,
      executionStatus: job.executionStatus, targetId: job.targetId, ...(job.title ? { title: job.title } : {}), updatedAt: job.updatedAt,
      ...(job.traceId ? { traceId: job.traceId } : {}) };
  }
  /** Current owner origin of a hot or archived job without throwing (used by read-only session succession). */
  ownerOriginOfJob(jobId: string): string | undefined {
    return (this.hotJob(jobId) ?? this.externalJob(jobId))?.originSessionId;
  }
  /** True when `originSessionId` already owns any hot job or non-deleted Async Todo item. */
  hasActiveOwnershipForOrigin(originSessionId: string): boolean {
    if (Object.values(this.state.jobs).some(job => job.originSessionId === originSessionId)) return true;
    const board = this.state.asyncTodos && Object.hasOwn(this.state.asyncTodos, originSessionId)
      ? this.state.asyncTodos[originSessionId] : undefined;
    return Boolean(board && Object.keys(board.items).length > 0);
  }
  /**
   * Collects every hot job owned by `originSessionId` that is active OR unsettled:
   * non-terminal execution status, referenced by pending wrapper records (`extraUnsettledJobIds`),
   * referenced by a non-terminal Async Todo item, or `completed` with an available result that has
   * no matching `accepted` business acceptance.
   */
  listUnsettledJobIdsForOrigin(originSessionId: string, extraUnsettledJobIds: ReadonlySet<string> = new Set()): string[] {
    const board = this.state.asyncTodos && Object.hasOwn(this.state.asyncTodos, originSessionId)
      ? this.state.asyncTodos[originSessionId] : undefined;
    const activeTodoJobIds = new Set<string>();
    if (board) {
      for (const todo of Object.values(board.items)) {
        if (todo.lifecycle === 'terminal') continue;
        for (const link of todo.jobs) activeTodoJobIds.add(link.jobId);
      }
    }
    const result: string[] = [];
    for (const job of Object.values(this.state.jobs)) {
      if (job.originSessionId !== originSessionId) continue;
      if (!terminal.has(job.executionStatus)) { result.push(job.jobId); continue; }
      if (extraUnsettledJobIds.has(job.jobId) || activeTodoJobIds.has(job.jobId)) { result.push(job.jobId); continue; }
      if (job.executionStatus === 'completed') {
        const current = this.hotAttempt(job.currentAttemptId) ?? this.externalAttempt(job.currentAttemptId);
        if (current?.result?.resultAvailable) {
          const history = Object.hasOwn(this.state.acceptances, job.jobId) ? this.state.acceptances[job.jobId]! : [];
          const accepted = history.some(item => item.reviewStatus === 'accepted'
            && item.attemptId === current.attemptId
            && item.resultRevision === current.result?.resultRevision
            && item.resultDigest === current.result?.resultDigest);
          if (!accepted) { result.push(job.jobId); continue; }
        }
      }
    }
    return result.sort();
  }
  /**
   * Atomically migrate active/unsettled jobs, matching Async Todo items, enabled heartbeat config, and
   * referenced cases from `fromOriginSessionId` to `toOriginSessionId`. Settled items stay immutably
   * on `fromOriginSessionId` so SQLite/JSON parity and audit history remain intact.
   */
  rotateOriginOwnership(input: {
    fromOriginSessionId: string;
    toOriginSessionId: string;
    jobIds: ReadonlySet<string>;
    rotationId: string;
    reason?: string;
    now?: string;
  }): { migratedJobIds: string[]; migratedTodoCount: number; migratedCaseCount: number; heartbeatMigrated: boolean } {
    const from = input.fromOriginSessionId;
    const to = input.toOriginSessionId;
    const timestamp = input.now ?? now();
    return this.mutate(state => {
      const overlay = this.overlayOf.get(state as object);
      const visibleJobs = overlay ? overlay.peekAllJobs() : Object.values(state.jobs);
      const migratedJobIds = visibleJobs
        .filter(job => job.originSessionId === from && input.jobIds.has(job.jobId))
        .map(job => job.jobId)
        .sort();
      const migratedSet = new Set(migratedJobIds);
      const migratedCaseIds = new Set<string>();
      for (const jobId of migratedJobIds) {
        const job = state.jobs[jobId]!;
        job.originHistory = [...(job.originHistory ?? []), from];
        job.rotatedFromOriginSessionId = from;
        job.originSessionId = to;
        job.accessScopeRef = to;
        job.originRef = to;
        if (job.caseId) migratedCaseIds.add(job.caseId);
        this.event(state, job, undefined, 'job.origin_rotated', {
          rotationId: input.rotationId,
          fromOriginSessionId: from,
          toOriginSessionId: to,
          ...(input.reason ? { reason: input.reason } : {}),
        });
      }

      let migratedTodoCount = 0;
      let heartbeatMigrated = false;
      const fromBoard = this.asyncTodoBoardIn(state, from);
      if (fromBoard) {
        const todoIdsToMove = Object.values(fromBoard.items)
          .filter(todo => todo.lifecycle !== 'terminal' || todo.jobs.some(link => migratedSet.has(link.jobId)))
          .map(todo => todo.todoId)
          .sort();
        let toBoard: AsyncTodoBoard | undefined;
        if (todoIdsToMove.length > 0) {
          toBoard = this.asyncTodoBoard(state, to, timestamp);
          for (const todoId of todoIdsToMove) {
            const moved = clone(fromBoard.items[todoId]!);
            moved.originSessionId = to;
            moved.contractDigest = computeTodoContractDigest({
              todoId: moved.todoId,
              originSessionId: to,
              title: moved.title,
              goal: moved.goal,
              ...(moved.caseId !== undefined ? { caseId: moved.caseId } : {}),
              dependsOn: moved.dependsOn,
              advancePolicy: moved.advancePolicy,
              submitMode: moved.submitMode,
              gates: moved.gates,
              acceptance: moved.acceptance,
              ...(moved.atomicTaskId !== undefined ? { atomicTaskId: moved.atomicTaskId } : {}),
            });
            moved.updatedAt = timestamp;
            if (moved.caseId) migratedCaseIds.add(moved.caseId);
            toBoard.items[todoId] = moved;
            if (moved.order + 1 > toBoard.orderCounter) toBoard.orderCounter = moved.order + 1;
            delete fromBoard.items[todoId];
            migratedTodoCount += 1;
          }
          this.recomputeAsyncTodoLifecycles(state, fromBoard, timestamp);
          fromBoard.boardRevision += 1;
          fromBoard.updatedAt = timestamp;
          this.appendAsyncTodoEvent(state, fromBoard, 'async_todo.rotated_out', {
            kind: 'async_todo.rotated_out', rotationId: input.rotationId, toOriginSessionId: to, count: migratedTodoCount,
          }, timestamp);
          this.recomputeAsyncTodoLifecycles(state, toBoard, timestamp);
          toBoard.boardRevision += 1;
          toBoard.updatedAt = timestamp;
          this.appendAsyncTodoEvent(state, toBoard, 'async_todo.rotated_in', {
            kind: 'async_todo.rotated_in', rotationId: input.rotationId, fromOriginSessionId: from, count: migratedTodoCount,
          }, timestamp);
        }
        if (fromBoard.heartbeat && resolveHeartbeatConfig(fromBoard.heartbeat.config).enabled) {
          toBoard ??= this.asyncTodoBoard(state, to, timestamp);
          toBoard.heartbeat = clone(fromBoard.heartbeat);
          fromBoard.heartbeat = { config: { ...fromBoard.heartbeat.config, enabled: false } };
          heartbeatMigrated = true;
        }
      }

      let migratedCaseCount = 0;
      if (migratedCaseIds.size > 0 && state.cases) {
        for (const caseId of migratedCaseIds) {
          const fromKey = caseKey(from, caseId);
          const toKey = caseKey(to, caseId);
          if (!owns(state.cases, fromKey) || owns(state.cases, toKey)) continue;
          const record = state.cases[fromKey]!;
          state.cases[toKey] = { ...clone(record), originSessionId: to };
          migratedCaseCount += 1;
        }
      }

      return { migratedJobIds, migratedTodoCount, migratedCaseCount, heartbeatMigrated };
    });
  }
  /** Trusted adapter use only; public reads must call scoped get/list. */
  getAttempt(attemptId: string): LedgerAttempt {
    const attempt = this.hotAttempt(attemptId) ?? this.externalAttempt(attemptId);
    if (!attempt) throw new Error('Attempt not found');
    return clone(attempt);
  }
  get sourceId(): string { return this.state.sourceId; }
  /** A crash during dispatch proves neither acceptance nor rejection; never silently send it again. */
  recoverAfterRestart(): string[] {
    const ids = Object.values(this.state.attempts).filter(attempt => attempt.submissionStatus === 'dispatching').map(attempt => attempt.attemptId);
    if (!ids.length) return [];
    return this.mutate(state => {
      for (const attemptId of ids) {
        const attempt = state.attempts[attemptId]!;
        attempt.submissionStatus = 'submission_unknown'; attempt.executionStatus = 'unknown'; attempt.stale = true;
        attempt.diagnostic = 'Gateway restarted before backend acceptance was durably confirmed'; attempt.updatedAt = now();
        this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.submission_unknown', { reason: 'restart_during_dispatch' });
      }
      return ids;
    });
  }
  /**
   * Reconcile historical or drifted `inFlightAttemptIds` entries without touching genuine concurrent work:
   *  - Rule 1: non-current paused (`input_required`/`auth_required`) attempts with a real `previousAttemptId`
   *    successor are closed as `canceled` with `supersededByAttemptId` set to that successor.
   *  - Rule 2: when no cancellation record is still active for the job, orphaned non-terminal attempts on a
   *    `canceled` job (with no active wrapper) or paused attempts on any terminal job (without a real
   *    `previousAttemptId` successor) are closed as `canceled` without fabricating `supersededByAttemptId`.
   *  - Rule 3: any job whose cached `inFlightAttemptIds` drifted from its attempts (including reverse drift
   *    where the cache is `[]` while live in-flight attempts exist) is re-refreshed.
   * Zero-write fast path when nothing needs healing; terminal jobs keep their `executionStatus`, so the
   * Async Todo / Heartbeat quiet window is never reset.
   */
  reconcileStaleInFlightAttempts(options: {
    activeWrapperAttemptIds?: ReadonlySet<string>;
    activeCancellationJobIds?: ReadonlySet<string>;
    now?: string;
  } = {}): { healed: number; attemptIds: string[]; jobIds: string[] } {
    const liveInFlightJobIds = new Set<string>();
    for (const attempt of Object.values(this.state.attempts)) {
      if (inFlight(attempt)) liveInFlightJobIds.add(attempt.jobId);
    }
    const candidateJobIds: string[] = [];
    for (const job of Object.values(this.state.jobs)) {
      if (!job.inFlightAttemptIds.length && !liveInFlightJobIds.has(job.jobId)) continue;
      const attempts = this.attemptsFor(job.jobId);
      const supersededBy = new Map<string, string>();
      for (const attempt of attempts) {
        if (attempt.previousAttemptId) supersededBy.set(attempt.previousAttemptId, attempt.attemptId);
      }
      const cancellationActive = Boolean(options.activeCancellationJobIds?.has(job.jobId));
      let needsHeal = false;
      for (const attempt of attempts) {
        if (!['prepared', 'dispatching', 'accepted'].includes(attempt.submissionStatus) || terminal.has(attempt.executionStatus)) continue;
        const paused = attempt.executionStatus === 'input_required' || attempt.executionStatus === 'auth_required';
        const successorId = supersededBy.get(attempt.attemptId);
        if (attempt.attemptId !== job.currentAttemptId && paused && successorId !== undefined) {
          needsHeal = true; break;
        }
        if (!cancellationActive) {
          if (job.executionStatus === 'canceled' && !options.activeWrapperAttemptIds?.has(attempt.attemptId)) {
            needsHeal = true; break;
          }
          if (terminal.has(job.executionStatus) && paused) {
            needsHeal = true; break;
          }
        }
      }
      if (!needsHeal) {
        const expected = attempts.filter(inFlight).map(attempt => attempt.attemptId);
        if (expected.length !== job.inFlightAttemptIds.length || expected.some((id, index) => job.inFlightAttemptIds[index] !== id)) {
          needsHeal = true;
        }
      }
      if (needsHeal) candidateJobIds.push(job.jobId);
    }
    if (!candidateJobIds.length) return { healed: 0, attemptIds: [], jobIds: [] };
    const timestamp = options.now ?? now();
    return this.mutate(state => {
      const healedAttemptIds: string[] = [];
      const healedJobIds = new Set<string>();
      for (const jobId of candidateJobIds) {
        const job = state.jobs[jobId];
        if (!job) continue;
        const attempts = this.attemptsOf(state, jobId);
        const supersededBy = new Map<string, string>();
        for (const attempt of attempts) {
          if (attempt.previousAttemptId) supersededBy.set(attempt.previousAttemptId, attempt.attemptId);
        }
        const cancellationActive = Boolean(options.activeCancellationJobIds?.has(job.jobId));
        let touched = false;
        for (const attempt of attempts) {
          if (!['prepared', 'dispatching', 'accepted'].includes(attempt.submissionStatus) || terminal.has(attempt.executionStatus)) continue;
          const paused = attempt.executionStatus === 'input_required' || attempt.executionStatus === 'auth_required';
          const successorId = supersededBy.get(attempt.attemptId);
          if (attempt.attemptId !== job.currentAttemptId && paused && successorId !== undefined) {
            if (this.supersedeAttempt(state, job, attempt, successorId, timestamp, 'historical_superseded_reconcile')) {
              healedAttemptIds.push(attempt.attemptId);
              touched = true;
            }
            continue;
          }
          if (cancellationActive) continue;
          if (job.executionStatus === 'canceled' && !options.activeWrapperAttemptIds?.has(attempt.attemptId)) {
            if (this.settleOrphanedAttemptOnTerminalJob(state, job, attempt, timestamp, 'orphaned_on_canceled_job')) {
              healedAttemptIds.push(attempt.attemptId);
              touched = true;
            }
          } else if (terminal.has(job.executionStatus) && paused) {
            if (this.settleOrphanedAttemptOnTerminalJob(state, job, attempt, timestamp, 'paused_on_terminal_job')) {
              healedAttemptIds.push(attempt.attemptId);
              touched = true;
            }
          }
        }
        const expected = attempts.filter(inFlight).map(attempt => attempt.attemptId);
        const drifted = expected.length !== job.inFlightAttemptIds.length
          || expected.some((id, index) => job.inFlightAttemptIds[index] !== id);
        if (touched || drifted) {
          this.refresh(state, job);
          healedJobIds.add(job.jobId);
        }
      }
      return { healed: healedAttemptIds.length, attemptIds: healedAttemptIds, jobIds: [...healedJobIds] };
    });
  }
  /**
   * Attach a fresh linear step list to a job and fold its status. Step 1 starts `running`; the rest are
   * `locked`. Refuses to re-initialize a job that already has steps (fail-closed).
   */
  initializeJobSteps(originSessionId: string, jobId: string, definitions: readonly StepDefinition[], options: { now?: string } = {}): LedgerJob {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      if (job.steps && job.steps.length) throw new Error('Job already has steps; refuse to re-initialize');
      const timestamp = options.now ?? now();
      const steps = initializeSteps(definitions, timestamp);
      job.steps = steps;
      job.currentStepId = steps.find(step => step.status === 'running')?.stepId;
      this.event(state, job, undefined, 'step.unlocked', { stepId: job.currentStepId, index: 0 });
      job.executionStatus = foldStepsToExecutionStatus(steps);
      return job;
    });
  }
  /**
   * Apply one step transition, persist the new steps, append its audit event (plus a `step.unlocked`
   * event when a pass unlocked the next step), and fold the job execution status. The pure rules live
   * in `step-orchestration.ts`; this only persists and records.
   */
  transitionJobStep(originSessionId: string, jobId: string, stepId: string, action: StepAction,
    options: { hasPendingProcessRequest?: boolean; now?: string } = {}): StepTransitionResult {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      if (!job.steps || !job.steps.length) throw new Error('Job has no steps to transition');
      const timestamp = options.now ?? now();
      // Async Todo v1 (§5.4 item 1): the person-only / override guards are derived HERE from the job's
      // own markers and the bound Todo contract. No caller can pass them, so no entry point can bypass
      // them; a traditional (non Async Todo) multi-step job keeps the historical `false`/`false`.
      const transitionOptions = this.stepTransitionOptions(state, job, stepId);
      const result = transitionStep(job.steps, stepId, action, timestamp, transitionOptions);
      job.steps = result.steps;
      const active = result.steps.find(step => ['running', 'checking', 'awaiting_approval', 'blocked'].includes(step.status));
      job.currentStepId = active?.stepId ?? result.steps[result.steps.length - 1]?.stepId;
      const finalStepPassedEverything = Boolean(job.asyncTodoQueueId)
        && result.eventType === 'step.passed'
        && result.steps.every(step => step.status === 'passed');
      if (finalStepPassedEverything) {
        const finalStep = result.steps.find(step => step.stepId === stepId)!;
        // 1) `step.passed` first, WITHOUT folding to `completed` (no mid-way refresh — trace order is real).
        this.appendEvent(state, job, undefined, result.eventType, result.eventData, timestamp);
        if (result.unlockedStepId) this.appendEvent(state, job, undefined, 'step.unlocked', { stepId: result.unlockedStepId }, timestamp);
        // 2) the dedicated aggregate `queue_delivery` attempt + the persisted monotonic binding.
        const binding = this.finalizeStepJobDelivery(state, job, finalStep, action, timestamp);
        // 3) ONE event that folds the job to `completed` after the aggregate delivery is durable.
        this.event(state, job, binding.attemptId, 'queue.delivery_finalized', {
          deliverySeq: binding.deliverySeq, transitionKey: binding.transitionKey, attemptId: binding.attemptId,
          resultRevision: binding.resultRevision, resultDigest: binding.resultDigest,
        });
      } else {
        this.event(state, job, undefined, result.eventType, result.eventData);
        if (result.unlockedStepId) this.event(state, job, undefined, 'step.unlocked', { stepId: result.unlockedStepId });
      }
      // Preserve a pending human request from the current attempt unless the caller explicitly overrides it.
      const currentAttempt = Object.hasOwn(state.attempts, job.currentAttemptId) ? state.attempts[job.currentAttemptId] : undefined;
      const pending = options.hasPendingProcessRequest
        ?? (currentAttempt?.executionStatus === 'input_required' || currentAttempt?.executionStatus === 'auth_required');
      job.executionStatus = foldStepsToExecutionStatus(result.steps, { hasPendingProcessRequest: pending });
      return result;
    });
  }

  /**
   * The state-machine guards of one transition, derived from durable facts only.
   *
   * Every job carrying `asyncTodoId` (horizontal single Todo, including a default `coordinator` one) or
   * `asyncTodoQueueId` (vertical queue) requires a person for `approve` / `recover_takeover_pass`, and
   * only the bound Todo's `acceptance.allowHumanOverride` can let a person skip a configured, unpassed
   * auto gate. Both `recoverBlockedStep()`, the workbench page and every RPC path call this method, so
   * there is no internal bypass. A job with neither marker keeps the pre-v1 behaviour exactly.
   */
  private stepTransitionOptions(state: LedgerState, job: LedgerJob, stepId: string): { requirePersonForApproval: boolean; allowHumanOverride: boolean } {
    if (!isAsyncTodoJob(job)) return { requirePersonForApproval: false, allowHumanOverride: false };
    const todoId = job.asyncTodoId ?? job.steps?.find(step => step.stepId === stepId)?.asyncTodoId;
    const boards = state.asyncTodos;
    const board = boards && Object.hasOwn(boards, job.originSessionId) ? boards[job.originSessionId] : undefined;
    const todo = todoId !== undefined && board && Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
    return { requirePersonForApproval: true, allowHumanOverride: todo?.acceptance.allowHumanOverride === true };
  }

  /**
   * Persist the ONE aggregate delivery of a vertical queue job (§5.1 item 1–4) inside the caller's
   * mutation. It creates a dedicated `operation:'queue_delivery'` attempt that never overwrites a Step
   * attempt, bumps the MONOTONIC `deliverySeq` (never an attempt count), and is idempotent on the
   * final-step transition key.
   */
  private finalizeStepJobDelivery(state: LedgerState, job: LedgerJob, finalStep: StepRecord, action: StepAction,
    timestamp: string): QueueDeliveryBinding {
    const priorDeliverySeq = job.queueDelivery?.deliverySeq ?? 0;
    const transitionKey = createHash('sha256').update(canonical({
      jobId: job.jobId, finalStepId: finalStep.stepId, stepAttemptIndex: finalStep.attemptCount,
      actionType: action.type, stepResultRevision: finalStep.resultRevision ?? null,
      stepResultDigest: finalStep.resultDigest ?? null, priorDeliverySeq,
    })).digest('hex');
    const previous = job.queueDelivery;
    // Exactly the same final-step transition replayed (a duplicate callback) returns the recorded binding.
    if (previous && previous.transitionKey === transitionKey) return clone(previous);
    const deliverySeq = priorDeliverySeq + 1;
    const resultRevision = queueDeliveryResultRevision(job.jobId, deliverySeq);
    // The aggregate is every passed step's frozen artifacts, deduplicated by (path, digest).
    const artifacts: Array<{ path: string; digest: string; size?: number; mediaType?: string; url?: string }> = [];
    const seenArtifacts = new Set<string>();
    for (const step of job.steps ?? []) {
      if (step.status !== 'passed') continue;
      for (const artifact of step.frozenArtifacts ?? []) {
        const key = queueDeliveryArtifactDedupKey(artifact.path, artifact.digest);
        if (seenArtifacts.has(key)) continue;
        seenArtifacts.add(key);
        artifacts.push(clone(artifact));
      }
    }
    const artifactContent = artifacts
      .map(artifact => `${artifact.path}:${artifact.digest}${artifact.size !== undefined ? `:${artifact.size}` : ''}`)
      .sort().join('|');
    const resultDigest = createHash('sha256').update(artifactContent || resultRevision).digest('hex');
    const triggering = Object.hasOwn(state.attempts, job.currentAttemptId) ? state.attempts[job.currentAttemptId] : undefined;
    const attemptId = randomUUID();
    const attempt: LedgerAttempt = {
      attemptId, jobId: job.jobId, operation: 'queue_delivery', requestDigest: transitionKey,
      targetId: job.targetId,
      ...(triggering?.targetConfigVersion !== undefined ? { targetConfigVersion: triggering.targetConfigVersion } : {}),
      ...(triggering?.connectionId !== undefined ? { connectionId: triggering.connectionId } : {}),
      ...(triggering?.connectionVersion !== undefined ? { connectionVersion: triggering.connectionVersion } : {}),
      // The provider is COPIED from the final step's own round; the synthetic delivery never invents one.
      provider: triggering?.provider ?? 'a2a',
      targetSnapshot: clone(triggering?.targetSnapshot ?? { targetId: job.targetId }),
      input: { kind: 'queue_delivery', transitionKey, deliverySeq },
      submissionStatus: 'accepted', executionStatus: 'completed', stale: false,
      createdAt: timestamp, updatedAt: timestamp,
      timing: { preparedAt: timestamp, terminalAt: timestamp },
      result: {
        attemptId, resultRevision, resultDigest, resultAvailable: true, artifactLinks: [], observedAt: timestamp,
        resultArtifacts: artifacts.map(artifact => ({
          path: artifact.path, sha256: artifact.digest,
          ...(artifact.size !== undefined ? { size: artifact.size } : {}),
          ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}),
        })),
      },
    };
    // Deliberately absent: `backendRunRef`, `sessionRole`, `stepId`. The executor slot's contextId stays
    // untouched so a later person rollback still resumes the SAME main session.
    state.attempts[attemptId] = attempt;
    const binding: QueueDeliveryBinding = {
      deliverySeq, transitionKey, attemptId, resultRevision, resultDigest, businessAcceptanceRecorded: false,
    };
    job.queueDelivery = binding;
    job.currentAttemptId = attemptId;
    return clone(binding);
  }
  /** Create or patch one companion-session slot on a job and record the change (`session.updated`). */
  updateCompanionSession(originSessionId: string, jobId: string, role: CompanionSessionRole, patch: Partial<CompanionSessionRef>,
    options: { now?: string } = {}): CompanionSessionRef {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      const sessions = job.sessions ??= {};
      const timestamp = options.now ?? now();
      const current: CompanionSessionRef = sessions[role] ?? { status: 'idle', resetCount: 0 };
      const updated: CompanionSessionRef = { ...structuredClone(current), ...structuredClone(patch), updatedAt: timestamp };
      sessions[role] = updated;
      this.event(state, job, undefined, 'session.updated', {
        role, status: updated.status, resetCount: updated.resetCount, ...(updated.sessionId ? { sessionId: updated.sessionId } : {}),
      });
      // `this.event` -> `refresh()` already folds the correct (pending-aware) status; no override needed.
      return updated;
    });
  }
  /**
   * Lightweight, read-only list of the multi-step jobs still worth driving (not all steps `passed`/`canceled`).
   * The gateway's reconcile pass uses this to resume the step funnel from the ledger alone after a restart —
   * there is no second in-memory step scheduler to rebuild. Returns identity-only rows, never full clones.
   */
  listActiveStepJobs(): Array<{ jobId: string; originSessionId: string; currentStepId?: string; executionStatus: ExecutionStatus }> {
    return Object.values(this.state.jobs)
      .filter(job => Array.isArray(job.steps) && job.steps.length > 0
        && !stepFlowIsTerminal(job.steps))
      .map(job => ({ jobId: job.jobId, originSessionId: job.originSessionId,
        ...(job.currentStepId ? { currentStepId: job.currentStepId } : {}), executionStatus: job.executionStatus }));
  }
  /**
   * Durable local rework of a RUNNING step that did not even clear its own submission precondition (e.g. a
   * `ticket_submit` step whose ticket was not submitted). The pure state machine has no running→running
   * bounce action, so this records the retry directly on the step: increment `attemptCount`, append a
   * `step.bounced` event, and block with `bounce_limit_exceeded` once the local retry budget is exhausted.
   * Returns the new steps plus whether the step blocked (so the driver knows to stop).
   */
  recordStepRework(originSessionId: string, jobId: string, stepId: string,
    input: { note: string; role?: CompanionSessionRole; limit?: number; now?: string }): { steps: StepRecord[]; blocked: boolean; attemptCount: number } {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      if (!job.steps || !job.steps.length) throw new Error('Job has no steps to rework');
      const step = job.steps.find(item => item.stepId === stepId);
      if (!step) throw new Error(`Unknown step: ${stepId}`);
      if (step.status !== 'running') throw new Error(`recordStepRework targets a running step (step '${stepId}' is ${step.status})`);
      const timestamp = input.now ?? now();
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit >= 0 ? input.limit : 3;
      step.attemptCount += 1;
      step.updatedAt = timestamp;
      const exceeded = step.attemptCount - 1 > limit;
      if (exceeded) {
        step.status = 'blocked';
        step.blockedReason = 'bounce_limit_exceeded';
        delete step.blockedSessionRole;
        delete step.reworkNote;
        step.blockedDetail = `step '${stepId}' submit precondition bounced ${step.attemptCount - 1} time(s) (limit ${limit}): ${input.note}`;
      } else {
        step.reworkNote = input.note;
      }
      this.event(state, job, undefined, exceeded ? 'step.blocked' : 'step.bounced', {
        stepId, stage: 'submit', status: step.status, attemptCount: step.attemptCount,
        ...(exceeded ? { blockedReason: 'bounce_limit_exceeded', blockedDetail: step.blockedDetail } : { note: input.note }),
      });
      job.currentStepId = step.status === 'blocked' ? stepId : job.currentStepId;
      job.executionStatus = foldStepsToExecutionStatus(job.steps, { hasPendingProcessRequest: false });
      return { steps: structuredClone(job.steps), blocked: exceeded, attemptCount: step.attemptCount };
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Async Todo ledger (PR-A): the plan is durable here; execution state stays on Job/Step.
  //
  // Every write below runs inside ONE synchronous `mutate()`: the board revision is re-read from the
  // in-memory overlay, compared, and only then written, so JSON and SQLite share exactly one CAS path
  // (no conditional UPDATE, no read-await-write window). A conflict throws and discards the whole
  // overlay, so no partially applied batch can reach either backend.
  // -----------------------------------------------------------------------------------------------

  /** One origin's board, created on demand inside the caller's mutation. */
  private asyncTodoBoard(state: LedgerState, originSessionId: string, timestamp: string): AsyncTodoBoard {
    const boards = state.asyncTodos ??= {};
    const existing = Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (existing) return existing;
    const created: AsyncTodoBoard = {
      schemaVersion: 1, originSessionId, boardRevision: 0, items: {}, orderCounter: 0, todoIdSeq: 0,
      tombstones: {}, watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} },
      createdAt: timestamp, updatedAt: timestamp,
    };
    boards[originSessionId] = created;
    return created;
  }

  /** Job facts for the pure projection, read without cloning (an absent/archived job counts as finished). */
  private asyncTodoJobFacts(state: LedgerState): (jobId: string) => TodoJobFacts | undefined {
    // O(1) in the JSON backend and overlay-indexed in SQLite mode: this lookup runs per todo inside
    // every status-triggered re-projection, so it must NOT scan all attempts.
    const overlay = this.overlayOf.get(state as object);
    return (jobId: string): TodoJobFacts | undefined => {
      const job = this.peekJob(state, jobId);
      if (!job) return undefined;
      const attempt = overlay
        ? overlay.attemptsForJob(jobId).find(item => item.attemptId === job.currentAttemptId)
        : (Object.hasOwn(state.attempts, job.currentAttemptId) ? state.attempts[job.currentAttemptId] : undefined);
      return todoJobFactsOf(job, attempt?.result, attempt);
    };
  }

  private asyncTodoJobFinished(state: LedgerState, jobId: string): boolean {
    const job = this.peekJob(state, jobId);
    // An archived job only survives as a terminal fact, so a missing record is finished, not running.
    return job === undefined || terminal.has(job.executionStatus);
  }

  private asyncTodoHasUnfinishedJob(state: LedgerState, todo: Pick<TodoItem, 'jobs'>): boolean {
    return todo.jobs.some(link => link.active && !this.asyncTodoJobFinished(state, link.jobId));
  }

  /**
   * Refuse a dispatch target that already owns a Job (§4.1 invariants 3 and 6).
   *
   * A todo's contract owns exactly ONE active Job: a concurrent second dispatch sees the first binding
   * and loses with a conflict, so two dispatchers can never both create a Job for one todo (A2). A todo
   * whose Job already finished is equally refused — rework continues that Job, and a genuinely new goal
   * needs a new todo with `replacesTodoId`. Both checks run INSIDE the prepare transaction, so the loser
   * leaves zero orphan Jobs/Attempts behind.
   */
  private assertAsyncTodoDispatchable(state: LedgerState, board: AsyncTodoBoard, todoId: string): void {
    const todo = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
    if (!todo) return; // a brand-new id: `writeAsyncTodo()` validates the namespace and tombstones.
    const activeLink = todo.jobs.find(link => link.active && !this.asyncTodoJobFinished(state, link.jobId));
    if (activeLink) throw new AsyncTodoError('conflict', `Todo ${todoId} is already bound to unfinished job ${activeLink.jobId}`);
    if (todo.jobs.length > 0) {
      throw new AsyncTodoError('conflict', `Todo ${todoId} was already dispatched to job ${todo.jobs[0]!.jobId}; continue that job or create a new todo with replacesTodoId`);
    }
    if (todo.terminalReason !== undefined || todo.terminalAt !== undefined) {
      throw new AsyncTodoError('conflict', `Todo ${todoId} is terminal; create a new todo with replacesTodoId instead of re-dispatching it`);
    }
  }

  /**
   * The todos bound to one job, with their wake policy: the horizontal `asyncTodoId`, or every queue
   * step's `asyncTodoId` for a vertical queue. Read-only and clone-free; used to decide whether an
   * owner terminal notice carries a `TodoSnapshot` and never to drive execution.
   */
  todoBindingsOfJob(originSessionId: string, jobId: string): { todoId: string; wakePolicy: TodoWakePolicy }[] {
    const job = Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined;
    if (!job || job.originSessionId !== originSessionId) return [];
    const todoIds = [...new Set([...(job.asyncTodoId ? [job.asyncTodoId] : []),
      ...(job.steps ?? []).map(step => step.asyncTodoId).filter((todoId): todoId is string => typeof todoId === 'string')])];
    const board = this.getAsyncTodoBoard(originSessionId);
    return todoIds.flatMap(todoId => {
      const todo = board && Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
      return todo ? [{ todoId, wakePolicy: todo.wakePolicy }] : [];
    });
  }

  /**
   * A clone-free Job-fact lookup for the Snapshot projection. An unknown (never seen, or already archived)
   * job answers `undefined`, which the projection deliberately treats as finished: a Snapshot must never
   * resurrect a contract by pretending its Job is still running.
   */
  asyncTodoFactsLookup(originSessionId: string): TodoJobLookup {
    return (jobId: string) => {
      const hot = Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined;
      // A propagated Job is HISTORY, not an unanswerable fact: read the cold archive (or the SQLite cold
      // partition) before reporting "unknown", otherwise a settled wave would look unknown forever
      // (Round 2 CR S2). `externalJob()` answers a missing id cheaply and never rehydrates.
      const job = hot ?? this.externalJob(jobId);
      if (!job || job.originSessionId !== originSessionId) return undefined;
      const attempt = this.hotAttempt(job.currentAttemptId) ?? this.externalAttempt(job.currentAttemptId);
      return todoJobFactsOf(job, attempt?.result);
    };
  }

  /**
   * Recompute the four-state projection for every item of one board (facts only; never the reverse).
   *
   * `terminal` is more than a display state: §4.1 rule 5 says a dependency is satisfied only by an
   * ACCEPTED terminal contract, so the reason has to be durable, not re-derived by each reader. The
   * projection can only return `terminal` from an explicit terminal fact or from a latest `accepted`
   * verdict, so a missing reason is unambiguously `accepted`; the timestamp anchors it once.
   */
  private recomputeAsyncTodoLifecycles(state: LedgerState, board: AsyncTodoBoard, timestamp?: string): void {
    const lookup = this.asyncTodoJobFacts(state);
    for (const todo of Object.values(board.items)) {
      const lifecycle = projectTodoLifecycle(todo, board, lookup);
      todo.lifecycle = lifecycle;
      if (lifecycle === 'terminal' && todo.terminalReason === undefined) {
        todo.terminalReason = 'accepted';
        todo.terminalAt ??= todo.updatedAt;
      }
    }
    // §4.4: everyTodo write that reaches here (upsert / delete / bind / review / tail / dispatch) is REAL
    // business activity, so it opens a new quiet epoch INSIDE this same transaction. The Watchdog's own
    // nudge write-back never calls this, which is what keeps `maxNudges` from being reset by itself.
    if (timestamp !== undefined) this.touchAsyncTodoQuietEpoch(state, board.originSessionId, timestamp);
  }

  /** Append one board event under the reserved pseudo-job id, keeping the ledger's monotonic sequence. */
  private appendAsyncTodoEvent(state: LedgerState, board: AsyncTodoBoard, type: string, data: Record<string, unknown>,
    observedAt: string = board.updatedAt): void {
    state.events.push({
      eventId: randomUUID(), sourceId: state.sourceId, sequence: state.nextSequence++,
      jobId: asyncTodoBoardJobId(board.originSessionId), jobVersion: board.boardRevision, type, observedAt,
      data: clone({ originSessionId: board.originSessionId, boardRevision: board.boardRevision, ...data }),
    });
  }

  /**
   * The stable digest of one normalized upsert request. It is the idempotency identity: replaying a
   * `clientRequestId` with a different batch (another goal, another dependency, a delete instead of an
   * edit) is a caller bug, not a retry, and must be rejected rather than silently swallowed.
   */
  private asyncTodoRequestDigest(originSessionId: string, items: readonly TodoUpdateItemInput[]): string {
    return createHash('sha256').update(canonical({ originSessionId, items })).digest('hex');
  }

  /**
   * A retried `clientRequestId` returns the result recorded when it first succeeded. The record keeps
   * the request digest and a deep snapshot of the items, so a replay can neither smuggle in a different
   * intent nor be stitched together from whatever the board happens to hold now.
   */
  private findAsyncTodoReplay(state: LedgerState, originSessionId: string, clientRequestId: string): { boardRevision: number; requestDigest?: string; items?: TodoItem[] } | undefined {
    const jobId = asyncTodoBoardJobId(originSessionId);
    const events = state.events.filter(event => event.jobId === jobId && event.type === 'async_todo.upserted');
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const data = events[index]?.data as { clientRequestId?: unknown; requestDigest?: unknown; boardRevision?: unknown; itemsSnapshot?: unknown } | undefined;
      if (data?.clientRequestId !== clientRequestId) continue;
      return {
        boardRevision: Number(data.boardRevision ?? 0),
        ...(typeof data.requestDigest === 'string' ? { requestDigest: data.requestDigest } : {}),
        ...(Array.isArray(data.itemsSnapshot) ? { items: clone(data.itemsSnapshot as TodoItem[]) } : {}),
      };
    }
    return undefined;
  }

  /** Validate the whole batch's capacity BEFORE writing anything; a board never truncates after a write. */
  private assertAsyncTodoCapacity(board: AsyncTodoBoard, inputs: readonly TodoUpdateItemInput[]): void {
    let count = Object.keys(board.items).length;
    const creates = new Set<string>();
    for (const input of inputs) {
      if ('delete' in input) { if (Object.hasOwn(board.items, input.todoId)) count -= 1; continue; }
      if (input.todoId !== undefined && Object.hasOwn(board.items, input.todoId)) continue;
      const key = input.todoId ?? `#${creates.size}`;
      if (creates.has(key)) throw new AsyncTodoError('invalid', `todoId ${key} appears twice in one batch`);
      creates.add(key);
    }
    count += creates.size;
    if (count > MAX_NON_TOMBSTONE_TODOS) {
      throw new AsyncTodoError('limit', `An origin holds at most ${MAX_NON_TOMBSTONE_TODOS} todos; this batch would reach ${count}`);
    }
  }

  /** A system-issued id is monotonic: `++todoIdSeq` can never collide with a live item or a tombstone. */
  private issueAsyncTodoId(board: AsyncTodoBoard): string {
    for (;;) {
      board.todoIdSeq += 1;
      const candidate = `todo-${board.todoIdSeq}`;
      if (!Object.hasOwn(board.items, candidate) && !(board.tombstones && Object.hasOwn(board.tombstones, candidate))) return candidate;
    }
  }

  /** Keep at most {@link MAX_TOMBSTONES} tombstones, evicting the earliest `deletedAt` first (FIFO). */
  private trimAsyncTodoTombstones(board: AsyncTodoBoard): void {
    const entries = Object.entries(board.tombstones ?? {});
    if (entries.length <= MAX_TOMBSTONES) return;
    entries.sort((a, b) => (a[1].deletedAt === b[1].deletedAt
      ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
      : (a[1].deletedAt < b[1].deletedAt ? -1 : 1)));
    board.tombstones = Object.fromEntries(entries.slice(entries.length - MAX_TOMBSTONES));
  }

  /**
   * A todo id may never be re-purposed once a job or step referenced it — hot or archived. The hot scan
   * covers live history, the backend's point query covers SQLite cold rows, and the JSON cold archive
   * source covers archived records; the tombstone FIFO is deliberately bounded and therefore cannot be
   * the only memory of a used id.
   */
  private asyncTodoReferencedByHistory(state: LedgerState, originSessionId: string, todoId: string): boolean {
    for (const job of this.peekAllJobs(state)) if (jobReferencesAsyncTodo(job, todoId)) return true;
    if (this.backend?.hasJobReferencingAsyncTodo?.(originSessionId, todoId)) return true;
    const archived = this.archivedRecords();
    if (archived) for (const job of Object.values(archived.jobs ?? {})) if (jobReferencesAsyncTodo(job, todoId)) return true;
    return false;
  }

  /**
   * Did the caller actually send this key? The Todo input schemas apply defaults (`dependsOn: []`,
   * `gates: {}`, `advancePolicy: 'coordinator'`, `submitMode: 'turn_end'`, derived acceptance), so the
   * parsed value alone cannot tell "omitted" from "explicitly set to the default". An update merges
   * against the recorded todo only for the keys that were truly absent, which is why the raw item is
   * consulted here.
   */
  private static provided(raw: Record<string, unknown>, key: string): boolean {
    return raw[key] !== undefined;
  }

  /** The contract body of one input, used for the frozen digest. */
  private asyncTodoContractOf(input: TodoItemInput, todoId: string, originSessionId: string,
    gates: TodoItem['gates'], acceptance: TodoAcceptanceSpec): TodoContractFields {
    return {
      todoId, originSessionId, title: input.title, goal: input.goal,
      ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
      dependsOn: input.dependsOn, advancePolicy: input.advancePolicy, submitMode: input.submitMode,
      ...(input.completionPolicy !== undefined ? { completionPolicy: clone(input.completionPolicy) } : {}),
      gates, acceptance, ...(input.atomicTaskId !== undefined ? { atomicTaskId: input.atomicTaskId } : {}),
    };
  }

  /** An omitted acceptance spec is derived from the goal (§3.5), never left empty. */
  private asyncTodoAcceptanceOf(input: TodoItemInput): TodoAcceptanceSpec {
    if (input.acceptance) return { criteria: [...input.acceptance.criteria],
      ...(input.acceptance.requiredArtifacts ? { requiredArtifacts: [...input.acceptance.requiredArtifacts] } : {}),
      allowHumanOverride: input.acceptance.allowHumanOverride === true };
    const derived = input.goal.length > 2000 ? input.goal.slice(0, 2000) : input.goal;
    return { criteria: [derived], allowHumanOverride: false };
  }

  /**
   * Apply one create or update. Returns the id it touched plus whether the board content actually
   * changed, so a no-op edit never bumps a revision (a board byte change and `boardRevision` stay in
   * lockstep).
   *
   * An update is a **patch**: an omitted optional field (`caseId`/`waveId`/`replacesTodoId`/`order`/
   * `wakePolicy`, all non-contract metadata plus the contract fields that are explicit) keeps its
   * recorded value instead of being silently erased. Contract fields themselves are replaced from the
   * input and guarded by the frozen-contract rule below.
   */
  private writeAsyncTodo(state: LedgerState, board: AsyncTodoBoard, raw: Record<string, unknown>, input: TodoItemInput,
    timestamp: string): { todoId: string; changed: boolean } {
    const existing = input.todoId !== undefined && Object.hasOwn(board.items, input.todoId) ? board.items[input.todoId] : undefined;
    if (input.todoId !== undefined && !existing) {
      // The system namespace is reserved for gateway-issued ids; an existing `todo-<seq>` stays editable
      // and deletable, which is why this check lives here instead of a global schema refine.
      if (RESERVED_SYSTEM_TODO_ID_RE.test(input.todoId)) {
        throw new AsyncTodoError('invalid', `todoId ${input.todoId} is in the gateway-reserved /^todo-[0-9]+$/ namespace; omit todoId to have the gateway issue one`);
      }
      if (board.tombstones && Object.hasOwn(board.tombstones, input.todoId)) {
        throw new AsyncTodoError('conflict', `todoId ${input.todoId} was deleted and can never be reused`);
      }
      // Hot AND cold history both count: an archived job keeps its todo id forever, even after the
      // tombstone that remembered the delete was FIFO-evicted from the board.
      if (this.asyncTodoReferencedByHistory(state, board.originSessionId, input.todoId)) {
        throw new AsyncTodoError('conflict', `todoId ${input.todoId} is already referenced by a historical job or step`);
      }
    }
    const todoId = existing ? existing.todoId : (input.todoId ?? this.issueAsyncTodoId(board));
    if (existing) {
      // Merge FIRST, then digest. A field the caller did not send keeps its recorded value, so re-sending
      // `{todoId, title, goal}` reproduces the frozen contract instead of looking like an edit, and a
      // metadata-only patch (wakePolicy/waveId/order) never trips the frozen-contract guard.
      const provided = (key: string): boolean => JobLedger.provided(raw, key);
      const advancePolicy = provided('advancePolicy') ? input.advancePolicy : existing.advancePolicy;
      const submitMode = provided('submitMode') ? input.submitMode : existing.submitMode;
      const completionPolicy = provided('completionPolicy') ? input.completionPolicy : existing.completionPolicy;
      const dependsOn = provided('dependsOn') ? [...input.dependsOn] : [...existing.dependsOn];
      const caseId = provided('caseId') ? input.caseId : existing.caseId;
      const issueId = provided('issueId') ? input.issueId : existing.issueId;
      const atomicTaskId = provided('atomicTaskId') ? input.atomicTaskId : existing.atomicTaskId;
      const acceptance = provided('acceptance') ? this.asyncTodoAcceptanceOf(input) : existing.acceptance;
      // An omitted gate list keeps its recorded gates; only a *derived* `humanGate` follows a policy change
      // (§3.5), while an explicitly recorded boolean is preserved verbatim.
      const mergedGates = provided('gates')
        ? input.gates
        : {
          ...existing.gates,
          ...(existing.gates.humanGate === (existing.advancePolicy === 'person') ? { humanGate: undefined } : {}),
        };
      const gates = normalizeTodoGates(mergedGates, advancePolicy);
      const digest = computeTodoContractDigest({
        todoId, originSessionId: board.originSessionId, title: input.title, goal: input.goal,
        ...(caseId !== undefined ? { caseId } : {}),
        dependsOn, advancePolicy, submitMode,
        ...(completionPolicy !== undefined ? { completionPolicy: clone(completionPolicy) } : {}),
        gates, acceptance,
        ...(atomicTaskId !== undefined ? { atomicTaskId } : {}),
      });
      const contractChanged = digest !== existing.contractDigest;
      if (contractChanged) {
        // The contract freezes on dispatch and STAYS frozen: a terminal job still owns its goal, since the
        // recorded result/acceptance refers to exactly that contract (A5). Only a new todo can move on.
        const dispatched = existing.jobs.length > 0
          || this.asyncTodoReferencedByHistory(state, board.originSessionId, todoId);
        if (dispatched) {
          const jobId = existing.jobs[0]?.jobId;
          throw new AsyncTodoError('conflict', `Todo ${todoId} was already dispatched${jobId ? ` to job ${jobId}` : ''}; its goal/gates/acceptance are frozen — create a new todo with replacesTodoId`);
        }
        if (existing.terminalReason !== undefined || existing.terminalAt !== undefined) {
          throw new AsyncTodoError('conflict', `Todo ${todoId} is terminal; its contract is immutable — create a new todo with replacesTodoId`);
        }
      }
      const wakePatch = Object.fromEntries(Object.entries(input.wakePolicy ?? {}).filter(([, value]) => value !== undefined));
      const updated: TodoItem = {
        ...existing,
        title: input.title, goal: input.goal,
        ...(caseId !== undefined ? { caseId } : {}),
        ...(issueId !== undefined ? { issueId } : {}),
        dependsOn,
        ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
        ...(input.replacesTodoId !== undefined ? { replacesTodoId: input.replacesTodoId } : {}),
        advancePolicy, submitMode,
        ...(completionPolicy !== undefined ? { completionPolicy: clone(completionPolicy) } : {}),
        gates, acceptance,
        ...(atomicTaskId !== undefined ? { atomicTaskId } : {}),
        contractRevision: existing.contractRevision + (contractChanged ? 1 : 0), contractDigest: digest,
        order: input.order ?? existing.order,
        wakePolicy: input.wakePolicy === undefined
          ? existing.wakePolicy
          : todoWakePolicySchema.parse({ ...existing.wakePolicy, ...wakePatch }),
      };
      if (sameJson(updated, existing)) return { todoId, changed: false };
      board.items[todoId] = { ...updated, todoRevision: existing.todoRevision + 1, updatedAt: timestamp };
      return { todoId, changed: true };
    }
    const gates = normalizeTodoGates(input.gates, input.advancePolicy);
    const acceptance = this.asyncTodoAcceptanceOf(input);
    const digest = computeTodoContractDigest(this.asyncTodoContractOf(input, todoId, board.originSessionId, gates, acceptance));
    const created: TodoItem = {
      todoId, originSessionId: board.originSessionId, title: input.title, goal: input.goal,
      ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
      ...(input.issueId !== undefined ? { issueId: input.issueId } : {}),
      dependsOn: [...input.dependsOn],
      ...(input.waveId !== undefined ? { waveId: input.waveId } : {}),
      ...(input.replacesTodoId !== undefined ? { replacesTodoId: input.replacesTodoId } : {}),
      advancePolicy: input.advancePolicy, submitMode: input.submitMode,
      ...(input.completionPolicy !== undefined ? { completionPolicy: clone(input.completionPolicy) } : {}),
      gates, acceptance,
      ...(input.atomicTaskId !== undefined ? { atomicTaskId: input.atomicTaskId } : {}),
      contractRevision: 1, contractDigest: digest, lifecycle: 'active',
      jobs: [], reviews: [],
      order: input.order ?? (board.orderCounter += 1), wakePolicy: todoWakePolicySchema.parse(input.wakePolicy ?? {}),
      todoRevision: 1, createdAt: timestamp, updatedAt: timestamp,
    };
    board.items[todoId] = created;
    return { todoId, changed: true };
  }

  /** Soft-delete one todo; an unfinished bound job refuses it (409), terminal history stays readable. */
  private deleteAsyncTodo(state: LedgerState, board: AsyncTodoBoard, todoId: string, timestamp: string): string {
    const existing = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
    if (!existing) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
    if (this.asyncTodoHasUnfinishedJob(state, existing)) {
      throw new AsyncTodoError('conflict', `Todo ${todoId} still has an unfinished bound job; finish or cancel it before deleting`);
    }
    delete board.items[todoId];
    const tombstones = board.tombstones ??= {};
    tombstones[todoId] = { todoId, deletedAt: timestamp };
    this.trimAsyncTodoTombstones(board);
    return todoId;
  }

  /**
   * Create / edit / soft-delete a batch of todos in one synchronous transaction.
   *
   * Order is deliberate: idempotent replay first (a retry carries the OLD expected revision and must
   * not look stale), then the CAS comparison, then an all-or-nothing capacity check, then the writes.
   * Any rejection throws and the overlay is discarded: no half batch, no bumped revision, no event.
   */
  upsertAsyncTodos(originSessionId: string, items: readonly TodoUpdateItemInput[], options: AsyncTodoUpsertOptions = {}): AsyncTodoUpsertResult {
    nonempty(originSessionId, 'originSessionId');
    if (!Array.isArray(items) || items.length === 0) throw new AsyncTodoError('invalid', 'async todo upsert requires at least one item');
    if (items.length > 50) throw new AsyncTodoError('invalid', `async todo upsert accepts at most 50 items per batch (got ${items.length})`);
    if (options.clientRequestId !== undefined) nonempty(options.clientRequestId, 'clientRequestId');
    const parsed = items.map((item, index) => {
      const result = todoUpdateItemInputSchema.safeParse(item);
      if (!result.success) throw new AsyncTodoError('invalid', `todo item ${index}: ${describeIssues(result.error.issues)}`);
      return { raw: item as Record<string, unknown>, input: result.data };
    });
    const timestamp = options.now ?? now();
    // The idempotency digest covers the FULL normalized request (defaults included), so two payloads that
    // differ only in an omitted-vs-default key are still the same request.
    const requestDigest = this.asyncTodoRequestDigest(originSessionId, parsed.map(entry => entry.input));
    return this.mutate(state => {
      const board = this.asyncTodoBoard(state, originSessionId, timestamp);
      if (options.clientRequestId !== undefined) {
        const replayed = this.findAsyncTodoReplay(state, originSessionId, options.clientRequestId);
        if (replayed) {
          // A retry must be the SAME request: a different batch under a used idempotency key is a
          // conflict (409), never a silent replay of the old answer.
          if (replayed.requestDigest !== requestDigest) {
            throw new AsyncTodoError('conflict', `clientRequestId ${options.clientRequestId} was already used for a different async todo batch`);
          }
          return {
            boardRevision: replayed.boardRevision,
            items: clone(replayed.items ?? []),
            replayed: true,
          };
        }
      }
      if (options.expectedBoardRevision !== undefined && options.expectedBoardRevision !== board.boardRevision) {
        throw new AsyncTodoError('conflict', `Board revision conflict: expected ${options.expectedBoardRevision}, found ${board.boardRevision}`);
      }
      this.assertAsyncTodoCapacity(board, parsed.map(entry => entry.input));
      const touched: string[] = [];
      let changed = false;
      for (const entry of parsed) {
        if ('delete' in entry.input) {
          touched.push(this.deleteAsyncTodo(state, board, entry.input.todoId, timestamp));
          changed = true;
          continue;
        }
        const written = this.writeAsyncTodo(state, board, entry.raw, entry.input, timestamp);
        touched.push(written.todoId);
        changed = written.changed || changed;
      }
      assertTodoDependencyGraph(board.items);
      if (changed) {
        this.recomputeAsyncTodoLifecycles(state, board, timestamp);
        board.boardRevision += 1;
        board.updatedAt = timestamp;
      }
      const todoIds = [...new Set(touched)];
      const resultItems = todoIds.filter(todoId => Object.hasOwn(board.items, todoId)).map(todoId => clone(board.items[todoId]!));
      // A request record exists for two reasons only: it audited a real change, or it is the durable
      // idempotency evidence of a keyed call. A no-op without a `clientRequestId` writes nothing at all —
      // no event, no consumed sequence number.
      if (changed || options.clientRequestId !== undefined) {
        this.appendAsyncTodoEvent(state, board, 'async_todo.upserted', {
          kind: 'async_todo.upserted', todoIds, requestDigest, itemsSnapshot: resultItems,
          ...(options.clientRequestId !== undefined ? { clientRequestId: options.clientRequestId } : {}),
          // An accepted (non-person) actor is AUDITED here instead of being validated and dropped.
          ...(options.decidedBy !== undefined ? { decidedBy: clone(options.decidedBy) } : {}),
        }, timestamp);
      }
      return { boardRevision: board.boardRevision, items: resultItems, replayed: false };
    });
  }

  /**
   * Soft-delete one todo in its own transaction (§3.3 rule 5, A37).
   *
   * A todo with an UNFINISHED bound job is refused with a conflict — its result/acceptance still refer to
   * that contract. Once the job is terminal the record moves to a bounded tombstone (history stays
   * readable through `todo_get`'s Job projection and the board's own events) and the deleted item is
   * returned so the caller can report exactly what disappeared.
   */
  softDeleteAsyncTodo(originSessionId: string, todoId: string, options: { expectedBoardRevision?: number; now?: string } = {}): { boardRevision: number; item: TodoItem } {
    nonempty(originSessionId, 'originSessionId'); nonempty(todoId, 'todoId');
    const timestamp = options.now ?? now();
    return this.mutate(state => {
      const boards = state.asyncTodos;
      const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      if (options.expectedBoardRevision !== undefined && options.expectedBoardRevision !== board.boardRevision) {
        throw new AsyncTodoError('conflict', `Board revision conflict: expected ${options.expectedBoardRevision}, found ${board.boardRevision}`);
      }
      const existing = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
      if (!existing) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
      const snapshot = clone(existing);
      this.deleteAsyncTodo(state, board, todoId, timestamp);
      // A delete may not orphan a dependency: the remaining board must still be a valid DAG (same rule
      // `upsertAsyncTodos()` applies to a batch that contains a delete).
      assertTodoDependencyGraph(board.items);
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      this.appendAsyncTodoEvent(state, board, 'async_todo.deleted', {
        kind: 'async_todo.deleted', todoId, deletedAt: timestamp, tombstone: true,
      }, timestamp);
      return { boardRevision: board.boardRevision, item: snapshot };
    });
  }

  /** Count the todos matching a filter without cloning any view (the exact `total` of one page). */
  countAsyncTodos(originSessionId: string, filter: AsyncTodoFilter = {}): number {
    const boards = this.state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (!board) return 0;
    let total = 0;
    for (const todo of Object.values(board.items)) {
      if (filter.lifecycle !== undefined && todo.lifecycle !== filter.lifecycle) continue;
      if (filter.caseId !== undefined && todo.caseId !== filter.caseId) continue;
      total += 1;
    }
    return total;
  }

  /**
   * Bind a job that already exists to a todo, in the same transaction as `LedgerJob.asyncTodoId`.
   * A todo accepts one active link, and one job accepts one todo: both directions are checked here,
   * so two concurrent dispatchers cannot both win (the loser sees the first binding and gets 409).
   */
  bindJobToAsyncTodo(originSessionId: string, todoId: string, jobId: string, options: AsyncTodoBindOptions = {}): TodoItem {
    nonempty(originSessionId, 'originSessionId'); nonempty(todoId, 'todoId'); nonempty(jobId, 'jobId');
    const timestamp = options.now ?? now();
    return this.mutate(state => {
      const boards = state.asyncTodos;
      const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      const todo = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
      if (!todo) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
      if (options.expectedTodoRevision !== undefined && options.expectedTodoRevision !== todo.todoRevision) {
        throw new AsyncTodoError('conflict', `Todo revision conflict: expected ${options.expectedTodoRevision}, found ${todo.todoRevision}`);
      }
      const job = this.job(state, originSessionId, jobId);
      const boundTodoId = job.asyncTodoId ?? job.asyncTodoQueueId;
      if (boundTodoId !== undefined && boundTodoId !== todoId) {
        throw new AsyncTodoError('conflict', `Job ${jobId} is already bound to async todo ${boundTodoId}`);
      }
      for (const other of Object.values(board.items)) {
        if (other.todoId === todoId) continue;
        if (other.jobs.some(link => link.jobId === jobId && link.active)) {
          throw new AsyncTodoError('conflict', `Job ${jobId} is already linked to async todo ${other.todoId}`);
        }
      }
      const currentLink = todo.jobs.find(link => link.jobId === jobId);
      const otherActive = todo.jobs.find(link => link.active && link.jobId !== jobId && !this.asyncTodoJobFinished(state, link.jobId));
      if (otherActive) throw new AsyncTodoError('conflict', `Todo ${todoId} is already bound to unfinished job ${otherActive.jobId}`);
      if (currentLink?.active === true && job.asyncTodoId === todoId) {
        // Re-binding the same pair is idempotent. The projected facts may have moved on (a new attempt or
        // a new execution status), but the board may only change when they really did — a board byte
        // change always carries a `boardRevision` bump, and an unchanged board is not rewritten at all.
        const nextAttemptId = job.currentAttemptId || currentLink.lastAttemptId;
        const nextStatus = job.executionStatus;
        const nextStepId = options.stepId !== undefined ? options.stepId : currentLink.stepId;
        const linkChanged = nextAttemptId !== currentLink.lastAttemptId
          || nextStatus !== currentLink.lastExecutionStatus
          || nextStepId !== currentLink.stepId;
        if (!linkChanged) return clone(todo);
        if (nextAttemptId !== undefined) currentLink.lastAttemptId = nextAttemptId;
        currentLink.lastExecutionStatus = nextStatus;
        if (nextStepId !== undefined) currentLink.stepId = nextStepId;
        todo.todoRevision += 1;
        todo.updatedAt = timestamp;
        this.recomputeAsyncTodoLifecycles(state, board, timestamp);
        board.boardRevision += 1;
        board.updatedAt = timestamp;
        this.appendAsyncTodoEvent(state, board, 'async_todo.job_rebound', {
          kind: 'async_todo.job_rebound', todoId, jobId, ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
        }, timestamp);
        return clone(todo);
      }
      // Binding IS the dispatch of this todo: freeze its `on_wave_all` wave membership in the same write,
      // so the settlement scan and the Job binding can never disagree about who belongs to a wave.
      this.freezeAsyncTodoWaveKey(todo);
      const link: TodoJobLink = {
        jobId, active: true, ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
        boundAt: timestamp, ...(job.currentAttemptId ? { lastAttemptId: job.currentAttemptId } : {}),
        lastExecutionStatus: job.executionStatus,
      };
      todo.jobs = currentLink ? todo.jobs.map(item => (item.jobId === jobId ? link : item)) : [...todo.jobs, link];
      job.asyncTodoId = todoId;
      todo.todoRevision += 1;
      todo.updatedAt = timestamp;
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      this.appendAsyncTodoEvent(state, board, 'async_todo.job_bound', {
        kind: 'async_todo.job_bound', todoId, jobId, ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      }, timestamp);
      return clone(todo);
    });
  }

  // -----------------------------------------------------------------------------------------------
  // PR-D: the Async Todo Watchdog's durable facts (§4.4, A24–A26).
  //
  // These writes are deliberately NOT board mutations: a nudge must not bump `boardRevision` or
  // `board.updatedAt` (that would refresh the quiet clock the Watchdog itself reads and silence it
  // forever), and it must not append an `async_todo.*` event (that would publish an SSE `todo_updated`
  // frame as noise). They still go through `mutate()`, so JSON and SQLite agree byte for byte and a
  // restart resumes the same epoch, the same slots and the same counter.
  // -----------------------------------------------------------------------------------------------

  /** The mutable board of one origin, or `undefined` when the origin never wrote a todo. */
  private asyncTodoBoardIn(state: LedgerState, originSessionId: string): AsyncTodoBoard | undefined {
    const boards = state.asyncTodos;
    return boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
  }

  /**
   * Start a NEW quiet epoch (§4.4). Called inside the SAME `mutate()` as the business change it
   * describes, so the epoch advance and the change land atomically: a crash can never leave the new
   * epoch's empty slot table beside the old epoch's counter.
   *
   * `board.updatedAt` is intentionally not touched here — a real caller already moved it, and the
   * Watchdog's own write-backs must never move it.
   */
  private touchAsyncTodoQuietEpoch(state: LedgerState, originSessionId: string, timestamp: string): void {
    const board = this.asyncTodoBoardIn(state, originSessionId);
    if (!board) return;
    const watchdog = board.watchdog;
    watchdog.epoch += 1;
    watchdog.quietSince = timestamp;
    watchdog.nudgesInEpoch = 0;
    watchdog.nudgeSlots = {};
    // `delete`, never `= undefined`: an own property holding `undefined` survives a structured clone but
    // not a JSON round trip, and the board must remain byte-identical across both backends.
    delete watchdog.lastSignature;
    watchdog.circuitOpen = false;
  }

  /**
   * Freeze the wave membership of ONE dispatched `on_wave_all` todo (§4.2).
   *
   * Idempotent: a re-bind or a second dispatch pass never moves an already frozen wave. A todo whose
   * policy is not `on_wave_all` keeps no wave key at all, so the settlement scan cannot see it.
   */
  private freezeAsyncTodoWaveKey(todo: TodoItem): void {
    if (todo.wakePolicy.scope !== 'on_wave_all' || todo.waveKey !== undefined) return;
    todo.waveKey = frozenTodoWaveKey(todo);
  }

  /**
   * Freeze one nudge slot BEFORE its message is enqueued (§4.4/A26).
   *
   * Outcomes:
   *   - `stale`: real activity already opened a NEW epoch after the Watchdog read the board, so this
   *     nudge describes a world that no longer exists — the caller must not enqueue;
   *   - `conflict`: this exact `${epoch}:${nudgeIndex}` slot already holds different bytes, so the
   *     breaker opens for the whole epoch and no further nudge is attempted (A24);
   *   - `duplicate`: the identical slot already existed; a lost delivery may be healed idempotently;
   *   - `recorded`: the slot was written, `nudgesInEpoch` moved to `nudgeIndex`, `lastNudgeAt` stamped.
   */
  recordAsyncTodoNudge(originSessionId: string, input: {
    epoch: number; nudgeIndex: number; boardRevision: number; generatedAt: string; textSha256: string; signature: string; messageId: string;
    /**
     * Per-task dedupe keys this nudge covers. Recorded in the SAME transaction as the slot, so a crash
     * can neither remind a task twice nor lose the fact that it was reminded. They live outside the
     * epoch reset (`nudgeDedupe` is never cleared by {@link touchAsyncTodoQuietEpoch}).
     */
    dedupeKeys?: readonly string[];
  }): { outcome: 'recorded' | 'duplicate' | 'conflict' | 'stale'; epoch: number; nudgesInEpoch: number; circuitOpen: boolean } {
    nonempty(originSessionId, 'originSessionId'); nonempty(input.messageId, 'messageId');
    if (!Number.isSafeInteger(input.nudgeIndex) || input.nudgeIndex < 1) throw new AsyncTodoError('invalid', 'nudgeIndex must be a positive integer');
    if (!/^[a-f0-9]{64}$/.test(input.textSha256)) throw new AsyncTodoError('invalid', 'textSha256 must be a SHA-256 hex digest');
    if (Number.isNaN(Date.parse(input.generatedAt))) throw new AsyncTodoError('invalid', 'generatedAt must be a timestamp');
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      const watchdog = board.watchdog;
      if (watchdog.epoch !== input.epoch) {
        return { outcome: 'stale' as const, epoch: watchdog.epoch, nudgesInEpoch: watchdog.nudgesInEpoch, circuitOpen: watchdog.circuitOpen === true };
      }
      // An open breaker stays closed until real business activity opens the next epoch.
      if (watchdog.circuitOpen === true) {
        return { outcome: 'conflict' as const, epoch: watchdog.epoch, nudgesInEpoch: watchdog.nudgesInEpoch, circuitOpen: true };
      }
      const slotKey = asyncTodoNudgeSlotKey(watchdog.epoch, input.nudgeIndex);
      const existing = Object.hasOwn(watchdog.nudgeSlots, slotKey) ? watchdog.nudgeSlots[slotKey] : undefined;
      if (existing) {
        // A byte-identical slot is the same nudge: the caller may heal a lost delivery idempotently.
        if (existing.textSha256 === input.textSha256 && existing.boardRevision === input.boardRevision
          && existing.generatedAt === input.generatedAt && (existing.messageId ?? input.messageId) === input.messageId) {
          return { outcome: 'duplicate' as const, epoch: watchdog.epoch, nudgesInEpoch: watchdog.nudgesInEpoch, circuitOpen: false };
        }
        watchdog.circuitOpen = true;
        return { outcome: 'conflict' as const, epoch: watchdog.epoch, nudgesInEpoch: watchdog.nudgesInEpoch, circuitOpen: true };
      }
      watchdog.nudgeSlots[slotKey] = {
        boardRevision: input.boardRevision, generatedAt: input.generatedAt,
        textSha256: input.textSha256, messageId: input.messageId,
      };
      watchdog.nudgesInEpoch = Math.max(watchdog.nudgesInEpoch, input.nudgeIndex);
      watchdog.lastNudgeAt = input.generatedAt;
      watchdog.lastSignature = input.signature;
      // The nudge is NOT a quiet anchor: never write quietSince (or board.updatedAt) here, or the
      // Watchdog would refresh the very clock it reads and silence itself forever (P0).
      const dedupeKeys = [...new Set((input.dedupeKeys ?? []).filter(key => typeof key === 'string' && key.length > 0))];
      if (dedupeKeys.length > 0) {
        const dedupe = watchdog.nudgeDedupe ??= {};
        for (const key of dedupeKeys) dedupe[key] = input.generatedAt;
        const entries = Object.entries(dedupe);
        if (entries.length > MAX_NUDGE_DEDUPE_KEYS) {
          entries.sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : (a[1] < b[1] ? -1 : 1)));
          watchdog.nudgeDedupe = Object.fromEntries(entries.slice(entries.length - MAX_NUDGE_DEDUPE_KEYS));
        }
      }
      return { outcome: 'recorded' as const, epoch: watchdog.epoch, nudgesInEpoch: watchdog.nudgesInEpoch, circuitOpen: false };
    });
  }

  /**
   * Record that the gateway just woke the owner (a terminal/owner notice was emitted) for this origin.
   *
   * It is a quiet anchor, NOT business activity: no epoch advance, no counter/slot reset, no
   * board.updatedAt/boardRevision change. The nudge gate reads max(..., lastOwnerWakeAt), so the owner
   * gets a FULL quietGraceMs of silence after any terminal notification. Monotonic: an older timestamp
   * never moves the anchor backwards. Returns whether the anchor moved.
   */
  recordAsyncTodoOwnerWake(originSessionId: string, timestamp: string): boolean {
    nonempty(originSessionId, 'originSessionId');
    if (!Number.isFinite(Date.parse(timestamp))) throw new AsyncTodoError('invalid', 'owner wake timestamp must be an ISO timestamp');
    const current = this.state.asyncTodos;
    if (!current || !Object.hasOwn(current, originSessionId)) return false;
    const previous = current[originSessionId]!.watchdog.lastOwnerWakeAt;
    if (previous !== undefined && Date.parse(previous) >= Date.parse(timestamp)) return false;
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board) return false;
      const last = board.watchdog.lastOwnerWakeAt;
      if (last !== undefined && Date.parse(last) >= Date.parse(timestamp)) return false;
      board.watchdog.lastOwnerWakeAt = timestamp;
      return true;
    });
  }

  /**
   * Open the nudge breaker for the CURRENT epoch (§4.4/A24).
   *
   * Used when the deterministic `messageId` of a nudge collides with different bytes — a fact the slot
   * table cannot see on its own. The breaker is per epoch, so the very next REAL business activity
   * clears it along with the slots and the counter.
   */
  openAsyncTodoWatchdogCircuit(originSessionId: string): boolean {
    nonempty(originSessionId, 'originSessionId');
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board) return false;
      if (board.watchdog.circuitOpen === true) return false;
      board.watchdog.circuitOpen = true;
      return true;
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Session-level idle heartbeat (opt-in, independent from the todo Watchdog).
  //
  // Same board blob and the same `mutate()` CAS as every other board write, but NONE of these methods
  // touch `items`, `boardRevision`, `board.updatedAt`, the Watchdog counters/slots or the SSE event
  // log. The ONLY fact shared with the Watchdog is a READ of `watchdog.lastOwnerWakeAt` for cooldown.
  // -----------------------------------------------------------------------------------------------

  /** Configure (or disable) one origin's session heartbeat. Invalid input throws `invalid` (400). */
  configureHeartbeat(originSessionId: string, config: unknown, at: string): AsyncTodoHeartbeatView {
    nonempty(originSessionId, 'originSessionId');
    if (!Number.isFinite(Date.parse(at))) throw new AsyncTodoError('invalid', 'configureHeartbeat requires a timestamp');
    const parsed = heartbeatConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new AsyncTodoError('invalid', `invalid heartbeat config: ${parsed.error.issues.map(issue => issue.path.join('.') || 'root').join(', ')}`);
    }
    return this.mutate(state => {
      // Reuse (or lazily create) the empty board row; a heartbeat NEVER creates a todo item.
      const board = this.asyncTodoBoard(state, originSessionId, at);
      const resolved = resolveHeartbeatConfig(parsed.data);
      board.heartbeat = {
        config: parsed.data,
        ...(resolved.enabled ? { state: { windowStart: at, nudgesInWindow: 0 } satisfies AsyncTodoHeartbeatState } : {}),
      };
      // Deliberately no boardRevision/updatedAt bump, no quiet-epoch touch, no SSE event.
      return this.heartbeatViewOf(board);
    });
  }

  /** Read resolved heartbeat config + cloned state; a disabled/absent board is the default view. */
  getHeartbeatState(originSessionId: string): AsyncTodoHeartbeatView {
    nonempty(originSessionId, 'originSessionId');
    const boards = this.state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    return board ? this.heartbeatViewOf(board) : { config: resolveHeartbeatConfig(undefined) };
  }

  private heartbeatViewOf(board: AsyncTodoBoard): AsyncTodoHeartbeatView {
    const config = resolveHeartbeatConfig(board.heartbeat?.config);
    const state = board.heartbeat?.state;
    return { config, ...(state ? { state: clone(state) } : {}) };
  }

  /**
   * Record one heartbeat nudge for an idle origin — a no-op when disabled.
   *
   * Gateway contract outcomes:
   *   - `disabled`: no board/config or explicitly disabled; ZERO writes;
   *   - `stale`: `expectedWindowStart` no longer matches a concurrent reconfigure/window advance;
   *   - `conflict`: the window's breaker is open (a message/content collision was detected);
   *   - `duplicate`: this logical reason was already nudged (idempotent delivery heal);
   *   - `throttled`: idle quiet not yet satisfied since window/last nudge/shared owner wake;
   *   - `budget_exhausted`: `maxNudges` spent in the current window;
   *   - `recorded`: budget slot claimed and dedupe key stamped.
   */
  recordHeartbeatNudge(originSessionId: string, input: {
    now: string;
    dedupeKey?: string;
    /** CAS guard: the `windowStart` the caller read; a stale read loses without spending budget. */
    expectedWindowStart?: string;
  }): {
    outcome: 'recorded' | 'duplicate' | 'throttled' | 'budget_exhausted' | 'disabled' | 'stale' | 'conflict';
    view: AsyncTodoHeartbeatView;
  } {
    nonempty(originSessionId, 'originSessionId');
    if (!Number.isFinite(Date.parse(input.now))) throw new AsyncTodoError('invalid', 'heartbeat now must be a timestamp');
    const boards = this.state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (!board) return { outcome: 'disabled', view: { config: resolveHeartbeatConfig(undefined) } };
    if (!resolveHeartbeatConfig(board.heartbeat?.config).enabled) {
      return { outcome: 'disabled', view: this.heartbeatViewOf(board) };
    }
    return this.mutate(state => {
      const target = this.asyncTodoBoardIn(state, originSessionId);
      if (!target) return { outcome: 'disabled' as const, view: { config: resolveHeartbeatConfig(undefined) } };
      const config = resolveHeartbeatConfig(target.heartbeat?.config);
      if (!config.enabled) return { outcome: 'disabled' as const, view: this.heartbeatViewOf(target) };
      const nowMs = Date.parse(input.now);
      const heartbeat = target.heartbeat ??= { config: { enabled: false } };
      const state0 = heartbeat.state ??= { windowStart: input.now, nudgesInWindow: 0 } satisfies AsyncTodoHeartbeatState;
      // CAS: a caller that read an older window must re-read instead of spending a slot.
      if (input.expectedWindowStart !== undefined && input.expectedWindowStart !== state0.windowStart) {
        return { outcome: 'stale' as const, view: this.heartbeatViewOf(target) };
      }
      // M1: the quiet gate is measured on the PRE-advance state. A window advance moves `windowStart`
      // to `now`, so anchoring this round on the NEW windowStart would make `now - anchor` zero and
      // throttle every claim at a window boundary forever (with the default quietGraceMs == intervalMs
      // the heartbeat could never fire at all). The anchor therefore reflects the REAL idle time — the
      // old window start, the last heartbeat and the shared owner wake.
      const quietAnchor = heartbeatQuietAnchor(state0, target.watchdog.lastOwnerWakeAt);
      // A fresh window clears the budget AND the breaker; dedupe keys deliberately survive it.
      if (nowMs - Date.parse(state0.windowStart) >= config.intervalMs) {
        state0.windowStart = input.now;
        state0.nudgesInWindow = 0;
        delete state0.circuitOpen;
      }
      if (state0.circuitOpen === true) return { outcome: 'conflict' as const, view: this.heartbeatViewOf(target) };
      if (input.dedupeKey !== undefined && state0.nudgeDedupe && Object.hasOwn(state0.nudgeDedupe, input.dedupeKey)) {
        return { outcome: 'duplicate' as const, view: this.heartbeatViewOf(target) };
      }
      // Owner cooldown is READ from the watchdog only; heartbeat code never writes it.
      if (Number.isFinite(quietAnchor) && nowMs - quietAnchor < config.quietGraceMs) {
        return { outcome: 'throttled' as const, view: this.heartbeatViewOf(target) };
      }
      if (state0.nudgesInWindow >= config.maxNudges) {
        return { outcome: 'budget_exhausted' as const, view: this.heartbeatViewOf(target) };
      }
      state0.nudgesInWindow += 1;
      state0.lastNudgeAt = input.now;
      if (input.dedupeKey !== undefined) {
        const dedupe = state0.nudgeDedupe ??= {};
        dedupe[input.dedupeKey] = input.now;
        const entries = Object.entries(dedupe);
        if (entries.length > MAX_HEARTBEAT_DEDUPE_KEYS) {
          entries.sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : (a[1] < b[1] ? -1 : 1)));
          state0.nudgeDedupe = Object.fromEntries(entries.slice(entries.length - MAX_HEARTBEAT_DEDUPE_KEYS));
        }
      }
      return { outcome: 'recorded' as const, view: this.heartbeatViewOf(target) };
    });
  }

  /** Open the heartbeat breaker for the current window (a collision was detected by the caller). */
  openHeartbeatCircuit(originSessionId: string): boolean {
    nonempty(originSessionId, 'originSessionId');
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board?.heartbeat?.state) return false;
      if (board.heartbeat.state.circuitOpen === true) return false;
      board.heartbeat.state.circuitOpen = true;
      return true;
    });
  }

  /** Explicitly open a fresh heartbeat budget window (e.g. the gateway's start-of-day tick). */
  resetHeartbeatWindow(originSessionId: string, at: string): boolean {
    nonempty(originSessionId, 'originSessionId');
    if (!Number.isFinite(Date.parse(at))) throw new AsyncTodoError('invalid', 'resetHeartbeatWindow requires a timestamp');
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board?.heartbeat?.state || !resolveHeartbeatConfig(board.heartbeat.config).enabled) return false;
      const heartbeat = board.heartbeat.state;
      heartbeat.windowStart = at;
      heartbeat.nudgesInWindow = 0;
      delete heartbeat.circuitOpen;
      return true;
    });
  }

  /**
   * Record ONE settled `on_wave_all` wave together with its dedupe key (§4.2/A26).
   *
   * `alreadySettled` means this exact terminal set was woken before and must not wake again; a member
   * reaching a different terminal status produces a different `dedupeKey`, which is a genuinely new
   * fact and therefore wakes once more. The key ring is bounded like every other Todo-side map.
   */
  settleAsyncTodoWave(originSessionId: string, input: {
    waveKey: string; dedupeKey: string; jobIds: readonly string[]; terminalStatuses: Readonly<Record<string, string>>; settledAt: string;
  }): { settled: boolean; alreadySettled: boolean } {
    nonempty(originSessionId, 'originSessionId'); nonempty(input.waveKey, 'waveKey'); nonempty(input.dedupeKey, 'dedupeKey');
    return this.mutate(state => {
      const board = this.asyncTodoBoardIn(state, originSessionId);
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      const settlements = board.waveSettlements ??= {};
      if (Object.hasOwn(settlements, input.dedupeKey)) return { settled: false, alreadySettled: true };
      settlements[input.dedupeKey] = input.settledAt;
      const entries = Object.entries(settlements);
      if (entries.length > MAX_WAVE_SETTLEMENTS) {
        entries.sort((a, b) => (a[1] === b[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : (a[1] < b[1] ? -1 : 1)));
        board.waveSettlements = Object.fromEntries(entries.slice(entries.length - MAX_WAVE_SETTLEMENTS));
      }
      return { settled: true, alreadySettled: false };
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Vertical queue acceptance (PR-B §5.1 item 6): the ONE whole-contract BusinessAcceptance.
  // The shared `acceptance()` above is untouched: a non-queue job keeps its exact historical contract.
  // -----------------------------------------------------------------------------------------------

  /** The vertical queue job plus its finalized aggregate delivery, or a fail-closed error. */
  private queueDeliveryJob(state: LedgerState, originSessionId: string, jobId: string):
    { job: LedgerJob; binding: QueueDeliveryBinding; board: AsyncTodoBoard } {
    const job = this.job(state, originSessionId, jobId);
    if (!job.asyncTodoQueueId) throw new AsyncTodoError('invalid', `Job ${jobId} is not a vertical Async Todo queue job`);
    const binding = job.queueDelivery;
    if (!binding) throw new AsyncTodoError('conflict', `Job ${jobId} has no finalized aggregate delivery yet`);
    const boards = state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
    return { job, binding, board };
  }

  /** The queue's todo ids in compiled step order (the plan order, never a board sort). */
  private queueTodoIds(job: LedgerJob): string[] {
    return (job.steps ?? []).map(step => step.asyncTodoId).filter((value): value is string => value !== undefined);
  }

  /** Refuse to write a second acceptance for one aggregate result revision. */
  private assertQueueAcceptanceUnwritten(state: LedgerState, job: LedgerJob, binding: QueueDeliveryBinding): void {
    if (binding.businessAcceptanceRecorded) {
      throw new AsyncTodoError('conflict', `Aggregate delivery ${binding.resultRevision} already has its whole-contract acceptance`);
    }
    const existing = (state.acceptances[job.jobId] ?? []).find(item => item.attemptId === binding.attemptId
      && item.resultRevision === binding.resultRevision && item.resultDigest === binding.resultDigest);
    if (existing) {
      binding.businessAcceptanceRecorded = true;
      throw new AsyncTodoError('conflict', `Aggregate delivery ${binding.resultRevision} already has a ${existing.reviewStatus} acceptance`);
    }
  }

  /** Write the unique whole-contract acceptance and flip the persisted "already recorded" flag. */
  private writeQueueAcceptance(state: LedgerState, job: LedgerJob, binding: QueueDeliveryBinding, input: {
    reviewStatus: 'accepted' | 'changes_requested'; note?: string; decidedBy?: LedgerActor; timestamp: string;
  }): BusinessAcceptance {
    this.assertQueueAcceptanceUnwritten(state, job, binding);
    const record: BusinessAcceptance = {
      attemptId: binding.attemptId, resultRevision: binding.resultRevision, resultDigest: binding.resultDigest,
      reviewStatus: input.reviewStatus, recordedAt: input.timestamp,
      ...(input.note ? { note: input.note } : {}), ...(input.decidedBy ? { decidedBy: clone(input.decidedBy) } : {}),
    };
    (state.acceptances[job.jobId] ??= []).push(record);
    binding.businessAcceptanceRecorded = true;
    this.event(state, job, binding.attemptId, 'job.acceptance_recorded', record);
    return clone(record);
  }

  /**
   * Record ONE item verdict of a vertical queue and apply the dual-branch whole-contract rule:
   *
   *   - `changes_requested` on a not-yet-accepted aggregate revision immediately writes the SINGLE
   *     `BusinessAcceptance(changes_requested)` (its note names the `asyncTodoId`) and never opens a
   *     convention;
   *   - `accepted` writes the whole-contract `accepted` ONLY when every queue item's latest verdict is
   *     `accepted` AND no queue item is `advancePolicy:'person'`. A queue containing a person item stays
   *     at `blocked_human` for the authenticated workbench (`acceptAsyncTodoQueueJob`).
   */
  reviewAsyncTodoQueueItem(originSessionId: string, jobId: string, input: AsyncTodoQueueReviewInput): AsyncTodoQueueReviewResult {
    nonempty(originSessionId, 'originSessionId'); nonempty(jobId, 'jobId'); nonempty(input.todoId, 'todoId');
    if (input.reviewStatus !== 'accepted' && input.reviewStatus !== 'changes_requested') {
      throw new AsyncTodoError('invalid', 'A queue item review must be accepted or changes_requested');
    }
    const timestamp = input.now ?? now();
    return this.mutate(state => {
      const { job, binding, board } = this.queueDeliveryJob(state, originSessionId, jobId);
      if (input.attemptId !== undefined && input.attemptId !== binding.attemptId) throw new AsyncTodoError('conflict', 'Review attempt does not match the aggregate delivery attempt');
      if (input.resultRevision !== undefined && input.resultRevision !== binding.resultRevision) throw new AsyncTodoError('conflict', 'Review result revision does not match the aggregate delivery');
      if (input.resultDigest !== undefined && input.resultDigest !== binding.resultDigest) throw new AsyncTodoError('conflict', 'Review result digest does not match the aggregate delivery');
      this.assertQueueAcceptanceUnwritten(state, job, binding);
      if (!this.queueTodoIds(job).includes(input.todoId)) throw new AsyncTodoError('not_found', `Todo ${input.todoId} is not part of queue job ${jobId}`);
      const todo = Object.hasOwn(board.items, input.todoId) ? board.items[input.todoId] : undefined;
      if (!todo) throw new AsyncTodoError('not_found', `No async todo ${input.todoId} in origin scope`);
      const review: TodoReviewRecord = {
        reviewId: randomUUID(), attemptId: binding.attemptId, resultRevision: binding.resultRevision,
        resultDigest: binding.resultDigest, reviewStatus: input.reviewStatus, recordedAt: timestamp,
        ...(input.note ? { note: input.note } : {}), ...(input.decidedBy ? { decidedBy: clone(input.decidedBy) } : {}),
      };
      todo.reviews = [...todo.reviews, review];
      todo.todoRevision += 1;
      todo.updatedAt = timestamp;
      this.appendAsyncTodoEvent(state, board, 'async_todo.reviewed', {
        kind: 'async_todo.reviewed', todoId: input.todoId, jobId, reviewId: review.reviewId,
        reviewStatus: review.reviewStatus, attemptId: binding.attemptId, resultRevision: binding.resultRevision,
        resultDigest: binding.resultDigest,
      }, timestamp);
      let acceptance: BusinessAcceptance | undefined;
      let awaitingPerson = false;
      if (input.reviewStatus === 'changes_requested') {
        acceptance = this.writeQueueAcceptance(state, job, binding, {
          reviewStatus: 'changes_requested',
          note: `${input.note ? `${input.note} ` : ''}(asyncTodoId=${input.todoId})`,
          ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}), timestamp,
        });
      } else {
        const todoIds = this.queueTodoIds(job);
        const allAccepted = todoIds.length > 0 && todoIds.every(todoId => {
          const item = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
          return item !== undefined && latestReviewStatus(item) === 'accepted';
        });
        const hasPersonItem = todoIds.some(todoId => board.items[todoId]?.advancePolicy === 'person');
        if (allAccepted && hasPersonItem) {
          // A person's Todo can only be finalized through the authenticated workbench, never by a coach.
          awaitingPerson = true;
        } else if (allAccepted) {
          acceptance = this.writeQueueAcceptance(state, job, binding, {
            reviewStatus: 'accepted', ...(input.note ? { note: input.note } : {}),
            ...(input.decidedBy ? { decidedBy: input.decidedBy } : {}), timestamp,
          });
        }
      }
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      return { review: clone(review), ...(acceptance ? { acceptance } : {}), awaitingPerson };
    });
  }

  /**
   * Write the unique whole-contract `accepted` from the authenticated workbench (or its trusted relay).
   *
   * Preconditions (§5.1 item 6): the aggregate delivery exists and is not yet recorded, EVERY queue item's
   * latest verdict is `accepted`, and a queue containing an `advancePolicy:'person'` item requires a
   * real `decidedBy.kind === 'person'`. No second acceptance for the same revision is ever written.
   */
  acceptAsyncTodoQueueJob(originSessionId: string, jobId: string, input: AsyncTodoQueueAcceptInput): BusinessAcceptance {
    nonempty(originSessionId, 'originSessionId'); nonempty(jobId, 'jobId');
    if (!input.decidedBy) throw new AsyncTodoError('invalid', 'acceptAsyncTodoQueueJob requires decidedBy');
    const timestamp = input.now ?? now();
    return this.mutate(state => {
      const { job, binding, board } = this.queueDeliveryJob(state, originSessionId, jobId);
      if (input.attemptId !== undefined && input.attemptId !== binding.attemptId) throw new AsyncTodoError('conflict', 'Acceptance attempt does not match the aggregate delivery attempt');
      if (input.resultRevision !== undefined && input.resultRevision !== binding.resultRevision) throw new AsyncTodoError('conflict', 'Acceptance result revision does not match the aggregate delivery');
      if (input.resultDigest !== undefined && input.resultDigest !== binding.resultDigest) throw new AsyncTodoError('conflict', 'Acceptance result digest does not match the aggregate delivery');
      this.assertQueueAcceptanceUnwritten(state, job, binding);
      const todoIds = this.queueTodoIds(job);
      if (!todoIds.length) throw new AsyncTodoError('invalid', `Queue job ${jobId} has no todo items`);
      const items = todoIds.map(todoId => {
        const todo = Object.hasOwn(board.items, todoId) ? board.items[todoId] as TodoItem : undefined;
        if (!todo) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
        return todo;
      });
      const missing = items.filter(todo => latestReviewStatus(todo) !== 'accepted').map(todo => todo.todoId);
      if (missing.length) {
        throw new AsyncTodoError('conflict', `Every queue item must be accepted before the whole contract: ${missing.join(', ')}`);
      }
      if (items.some(todo => todo.advancePolicy === 'person') && input.decidedBy.kind !== 'person') {
        throw new AsyncTodoError('invalid', 'This queue contains an advancePolicy=person todo; only an authenticated person (workbench page or trusted relay) may write the whole-contract acceptance');
      }
      const acceptance = this.writeQueueAcceptance(state, job, binding, {
        reviewStatus: 'accepted', ...(input.note ? { note: input.note } : {}), decidedBy: input.decidedBy, timestamp,
      });
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      return acceptance;
    });
  }

  /**
   * Record ONE verdict on a horizontal single-todo job and, in the SAME transaction, the coach
   * `BusinessAcceptance` that verdict implies (§4.1, §6.1 `async_todo_review`).
   *
   * The job must be the todo's bound horizontal Job (`job.asyncTodoId === todoId`); a queue job has its
   * own per-item path (`reviewAsyncTodoQueueItem`). The bound round facts are re-validated exactly like
   * `acceptance()` does — the current completed attempt with an available result at that revision and
   * digest — so a reviewer cannot accept a stale or unrelated round. A second `accepted` for the same
   * aggregate revision is refused: one result version owns at most one acceptance record.
   */
  reviewAsyncTodoJob(originSessionId: string, input: AsyncTodoJobReviewInput): AsyncTodoJobReviewResult {
    nonempty(originSessionId, 'originSessionId'); nonempty(input.todoId, 'todoId'); nonempty(input.jobId, 'jobId');
    nonempty(input.attemptId, 'attemptId'); nonempty(input.resultRevision, 'resultRevision'); nonempty(input.resultDigest, 'resultDigest');
    if (input.reviewStatus !== 'accepted' && input.reviewStatus !== 'changes_requested') {
      throw new AsyncTodoError('invalid', 'A todo job review must be accepted or changes_requested');
    }
    const timestamp = input.now ?? now();
    return this.mutate(state => {
      const job = this.job(state, originSessionId, input.jobId);
      if (job.asyncTodoQueueId) {
        throw new AsyncTodoError('conflict', `Job ${input.jobId} is a vertical queue; review each item through reviewAsyncTodoQueueItem()`);
      }
      if (job.asyncTodoId !== input.todoId) {
        throw new AsyncTodoError('conflict', `Job ${input.jobId} is not bound to todo ${input.todoId}${job.asyncTodoId ? ` (it is bound to ${job.asyncTodoId})` : ''}`);
      }
      const boards = state.asyncTodos;
      const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      const todo = Object.hasOwn(board.items, input.todoId) ? board.items[input.todoId] : undefined;
      if (!todo) throw new AsyncTodoError('not_found', `No async todo ${input.todoId} in origin scope`);
      // The same binding rules `acceptance()` enforces: current attempt, completed, result available,
      // and an exact revision/digest match. A stale reviewer can therefore never settle this version.
      const attempt = this.attempt(state, input.attemptId);
      if (attempt.jobId !== input.jobId || attempt.attemptId !== job.currentAttemptId || attempt.executionStatus !== 'completed' || !attempt.result?.resultAvailable) {
        throw new AsyncTodoError('conflict', 'Todo review must reference the current completed attempt with an available result');
      }
      if (attempt.result?.resultRevision !== input.resultRevision || attempt.result?.resultDigest !== input.resultDigest) {
        throw new AsyncTodoError('conflict', 'Todo review does not match the recorded result revision and digest');
      }
      // §3.4 / §5.1 item 6: one aggregate result version owns AT MOST ONE `BusinessAcceptance`, whatever
      // its verdict. Checking only an earlier `accepted` would let `changes_requested → accepted` and
      // `accepted → changes_requested` append a second record (and re-fire `continueByConvention()`),
      // leaving two contradictory verdicts for one version and a drifting `terminalReason`.
      const alreadyDecided = (state.acceptances[input.jobId] ?? []).find(record => record.attemptId === input.attemptId
        && record.resultRevision === input.resultRevision && record.resultDigest === input.resultDigest);
      if (alreadyDecided) {
        throw new AsyncTodoError('conflict', `Result revision ${input.resultRevision} of job ${input.jobId} was already ${alreadyDecided.reviewStatus}; a result version owns exactly one acceptance`);
      }
      const review: TodoReviewRecord = {
        reviewId: randomUUID(), attemptId: input.attemptId, resultRevision: input.resultRevision,
        resultDigest: input.resultDigest, reviewStatus: input.reviewStatus, recordedAt: timestamp,
        ...(input.note ? { note: input.note } : {}), decidedBy: clone(input.decidedBy),
      };
      todo.reviews = [...todo.reviews, review];
      todo.todoRevision += 1;
      todo.updatedAt = timestamp;
      const record: BusinessAcceptance = { attemptId: input.attemptId, resultRevision: input.resultRevision,
        resultDigest: input.resultDigest, reviewStatus: input.reviewStatus, ...(input.note ? { note: input.note } : {}),
        decidedBy: clone(input.decidedBy), recordedAt: timestamp };
      (state.acceptances[input.jobId] ??= []).push(record);
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      this.appendAsyncTodoEvent(state, board, 'async_todo.reviewed', {
        kind: 'async_todo.reviewed', todoId: input.todoId, jobId: input.jobId, reviewId: review.reviewId,
        reviewStatus: review.reviewStatus, attemptId: input.attemptId, resultRevision: input.resultRevision,
        resultDigest: input.resultDigest,
      }, timestamp);
      this.event(state, job, input.attemptId, 'job.acceptance_recorded', record);
      return { review: clone(review), acceptance: clone(record) };
    });
  }

  // -----------------------------------------------------------------------------------------------
  // Runtime queue tail (§5.5): async pre-check + ONE synchronous double-revision CAS.
  // -----------------------------------------------------------------------------------------------

  /**
   * Append / update / remove the still-`locked` tail of a running vertical queue in ONE mutation.
   *
   * The caller has already done the async pre-check (dependency graph, linear chain, and every atomic
   * package loaded with the Job-level cwd). This method re-reads BOTH revisions from the in-memory
   * overlay, rejects a terminal queue or any non-tail edit, and then double-writes `job.steps` AND
   * `job.stepWorkflow.steps` so the driver's runtime read (`resolveStepContext`) always sees both.
   * `workflowRef.digest` is never rewritten: the append is described by new events + `queueRevision`.
   */
  appendAsyncTodoQueueTail(originSessionId: string, jobId: string, input: AsyncTodoQueueTailInput): AsyncTodoQueueTailResult {
    nonempty(originSessionId, 'originSessionId'); nonempty(jobId, 'jobId');
    if (!Number.isSafeInteger(input.expectedJobVersion) || input.expectedJobVersion < 0) throw new AsyncTodoError('invalid', 'expectedJobVersion must be a non-negative integer');
    if (!Number.isSafeInteger(input.expectedBoardRevision) || input.expectedBoardRevision < 0) throw new AsyncTodoError('invalid', 'expectedBoardRevision must be a non-negative integer');
    const append = input.append;
    if (append) {
      // The batch was compiled with the Job-level cwd + freezes OUTSIDE the transaction. Here we only
      // re-check the structural identity a reader/append agrees on: one unique todoId per new step, and
      // the step really belongs to that todo. Cross-batch `dependsOn` is intentionally not re-validated
      // here (the compiled linear chain already encodes the only dependency that matters).
      const seen = new Set<string>();
      for (const contract of append.todos) {
        if (!contract.todoId) throw new AsyncTodoError('invalid', 'An appended queue todo requires an explicit stable todoId');
        if (seen.has(contract.todoId)) throw new AsyncTodoError('invalid', `Duplicate todoId in one append batch: ${contract.todoId}`);
        seen.add(contract.todoId);
        if (!append.workflow.steps.some(step => step.id === contract.stepId && step.asyncTodoId === contract.todoId)) {
          throw new AsyncTodoError('invalid', `Appended todo ${contract.todoId} has no compiled step '${contract.stepId}' bound to it`);
        }
      }
    }
    if (!append && !(input.remove?.length) && !(input.update?.length)) throw new AsyncTodoError('invalid', 'A queue tail mutation must append, update or remove something');
    const timestamp = input.now ?? now();
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      if (!job.asyncTodoQueueId) throw new AsyncTodoError('invalid', `Job ${jobId} is not a vertical Async Todo queue job`);
      if (!job.stepWorkflow || !job.steps?.length) throw new AsyncTodoError('invalid', `Job ${jobId} has no frozen workflow to append to`);
      // Dual-revision CAS, re-read from the in-memory overlay inside this one synchronous mutation.
      if (job.jobVersion !== input.expectedJobVersion) {
        throw new AsyncTodoError('conflict', `Job version conflict: expected ${input.expectedJobVersion}, found ${job.jobVersion}`);
      }
      const boards = state.asyncTodos;
      const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
      if (!board) throw new AsyncTodoError('not_found', 'No async todo board for this origin');
      if (board.boardRevision !== input.expectedBoardRevision) {
        throw new AsyncTodoError('conflict', `Board revision conflict: expected ${input.expectedBoardRevision}, found ${board.boardRevision}`);
      }
      // A terminal queue can only continue as a NEW contract job (a settled scan must never be widened).
      if (terminal.has(job.executionStatus) || stepFlowIsTerminal(job.steps)) {
        throw new AsyncTodoError('conflict', `Queue job ${jobId} is terminal; open a new contract job (optionally with replacesJobRef)`);
      }
      const lastUnlockedIndex = job.steps.reduce((acc, step, index) => (step.status === 'locked' ? acc : index), -1);
      const tailIndexes = new Set<number>();
      for (let index = lastUnlockedIndex + 1; index < job.steps.length; index += 1) tailIndexes.add(index);
      const stepIndexOf = (todoId: string): number => job.steps!.findIndex(step => step.asyncTodoId === todoId);
      const attempts = this.attemptsOf(state, jobId);
      const assertLockedTail = (todoId: string, action: string): number => {
        const index = stepIndexOf(todoId);
        if (index < 0) throw new AsyncTodoError('not_found', `Todo ${todoId} is not part of queue job ${jobId}`);
        if (!tailIndexes.has(index)) {
          throw new AsyncTodoError('conflict', `Cannot ${action} todo ${todoId}: only the locked tail after the current step may change (step '${job.steps![index]!.stepId}' is ${job.steps![index]!.status})`);
        }
        const step = job.steps![index]!;
        if (step.status !== 'locked') throw new AsyncTodoError('conflict', `Cannot ${action} todo ${todoId}: step '${step.stepId}' is ${step.status}`);
        if (attempts.some(attempt => attempt.stepId === step.stepId)) throw new AsyncTodoError('conflict', `Cannot ${action} todo ${todoId}: step '${step.stepId}' already has an execution attempt`);
        const ticket = state.tickets?.[jobId];
        if (ticket && (ticket.items.some(item => item.stepId === step.stepId) || (ticket.selfChecks ?? []).some(check => check.stepId === step.stepId))) {
          throw new AsyncTodoError('conflict', `Cannot ${action} todo ${todoId}: step '${step.stepId}' is referenced by the task ticket`);
        }
        return index;
      };
      const removedTodoIds: string[] = [];
      const updatedTodoIds: string[] = [];
      const removedStepIds = new Set<string>();
      const workflowSteps = job.stepWorkflow.steps.map(step => ({ ...step }));
      for (const todoId of input.remove ?? []) {
        assertLockedTail(todoId, 'remove');
        removedTodoIds.push(todoId);
        removedStepIds.add(job.steps[stepIndexOf(todoId)]!.stepId);
        const todo = Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
        if (todo) {
          delete board.items[todoId];
          const tombstones = board.tombstones ??= {};
          tombstones[todoId] = { todoId, deletedAt: timestamp };
          this.trimAsyncTodoTombstones(board);
        }
      }
      for (const patch of input.update ?? []) {
        const index = assertLockedTail(patch.todoId, 'update');
        const step = job.steps[index]!;
        const workflowIndex = workflowSteps.findIndex(item => item.id === step.stepId);
        if (workflowIndex < 0) throw new AsyncTodoError('conflict', `Step '${step.stepId}' is missing from the frozen workflow`);
        const todo = Object.hasOwn(board.items, patch.todoId) ? board.items[patch.todoId] : undefined;
        const advancePolicy = todo?.advancePolicy ?? 'coordinator';
        // S2: normalize ONCE here, so the Todo board, the StepRecord and the frozen workflow step all
        // carry the same explicit boolean `humanGate` (never `undefined`).
        const gates = patch.gates !== undefined ? normalizeTodoGates(patch.gates, advancePolicy) : undefined;
        const next = applyQueueContractChange(workflowSteps[workflowIndex]!, step, {
          ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
          ...(gates !== undefined ? { gates } : {}),
        }, advancePolicy, timestamp);
        workflowSteps[workflowIndex] = next.workflowStep;
        job.steps[index] = next.step;
        if (todo) {
          todo.gates = next.step.gates;
          if (patch.goal !== undefined) todo.goal = patch.goal;
          todo.contractRevision += 1;
          todo.contractDigest = computeTodoContractDigest({
            todoId: todo.todoId, originSessionId, title: todo.title, goal: todo.goal,
            ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}), dependsOn: todo.dependsOn,
            advancePolicy: todo.advancePolicy, submitMode: todo.submitMode, gates: todo.gates,
            acceptance: todo.acceptance, ...(todo.atomicTaskId !== undefined ? { atomicTaskId: todo.atomicTaskId } : {}),
          });
          todo.todoRevision += 1;
          todo.updatedAt = timestamp;
        }
        updatedTodoIds.push(patch.todoId);
      }
      const appendedTodoIds: string[] = [];
      if (append) {
        if (removedStepIds.size) throw new AsyncTodoError('invalid', 'A single queue tail mutation cannot both remove and append (split into two CAS writes)');
        const previousStepId = job.steps[job.steps.length - 1]?.stepId;
        const firstAppended = append.workflow.steps[0];
        if (!firstAppended) throw new AsyncTodoError('invalid', 'The appended batch is empty');
        if ((firstAppended.dependsOn ?? []).length !== 1 || firstAppended.dependsOn![0] !== previousStepId) {
          throw new AsyncTodoError('invalid', `The first appended step must depend on the current tail step '${String(previousStepId)}' (recompile with previousStepId)`);
        }
        const records = buildLockedTailRecords(append.workflow, timestamp);
        // The board items are created FIRST: the job already exists, and its own new steps must not look
        // like pre-existing history to the "a used todo id can never be reused" guard.
        for (const contract of append.todos) {
          if (Object.hasOwn(board.items, contract.todoId)) throw new AsyncTodoError('conflict', `Todo ${contract.todoId} already exists on the board; a queued todo id is never reused`);
          this.writeAsyncTodo(state, board, contract.input as unknown as Record<string, unknown>, contract.input, timestamp);
          // An appended `on_wave_all` member joins the wave it declares; the key is frozen right here,
          // beside the rest of the append, so the settlement scan sees a consistent membership.
          this.freezeAsyncTodoWaveKey(board.items[contract.todoId]!);
        }
        for (const record of records) {
          if (job.steps.some(step => step.stepId === record.stepId)) throw new AsyncTodoError('conflict', `Step ${record.stepId} already exists on queue job ${jobId}`);
          job.steps.push(record);
          appendedTodoIds.push(record.asyncTodoId!);
        }
        for (const step of append.workflow.steps) workflowSteps.push({ ...step });
        for (const contract of append.todos) {
          const todo = board.items[contract.todoId]!;
          todo.jobs = [{ jobId, active: true, stepId: contract.stepId, boundAt: timestamp,
            lastAttemptId: job.currentAttemptId, lastExecutionStatus: job.executionStatus }];
          todo.todoRevision += 1;
          todo.updatedAt = timestamp;
        }
      }
      const keptSteps = job.steps.filter(step => !removedStepIds.has(step.stepId));
      let keptWorkflowSteps = workflowSteps.filter(step => !removedStepIds.has(step.id));
      if (removedStepIds.size > 0) {
        // S1: removing an item from the middle of the locked tail leaves a hole in the linear chain.
        // Re-link every later item to its NEW immediate predecessor on BOTH lists so the queue stays a
        // valid phase-1 chain (and `job.stepWorkflow` still parses against `stepWorkflowSchema`).
        job.steps = keptSteps.map((step, index) => ({
          ...step, dependsOn: index === 0 ? [] : [keptSteps[index - 1]!.stepId], updatedAt: timestamp,
        }));
        keptWorkflowSteps = keptWorkflowSteps.map((step, index) => {
          const { dependsOn: _stale, ...rest } = step;
          return index === 0 ? rest : { ...rest, dependsOn: [keptWorkflowSteps[index - 1]!.id] };
        });
      } else {
        job.steps = keptSteps;
      }
      const nextWorkflow: StepWorkflow = { ...job.stepWorkflow, steps: keptWorkflowSteps };
      // Fail closed if the re-linked declaration is not a valid linear workflow.
      stepWorkflowSchema.parse(nextWorkflow);
      job.stepWorkflow = nextWorkflow;
      // `currentStepId` is untouched: a tail append can never move the running/checking item.
      job.queueRevision = (job.queueRevision ?? 1) + 1;
      // Events AFTER the revision check, so a conflict writes nothing at all.
      for (const todoId of removedTodoIds) this.event(state, job, undefined, 'step.removed', { todoId });
      for (const todoId of updatedTodoIds) this.event(state, job, undefined, 'step.contract_changed', { todoId });
      for (const todoId of appendedTodoIds) this.event(state, job, undefined, 'step.appended', { todoId });
      this.recomputeAsyncTodoLifecycles(state, board, timestamp);
      board.boardRevision += 1;
      board.updatedAt = timestamp;
      this.appendAsyncTodoEvent(state, board, 'async_todo.queue_tail_changed', {
        kind: 'async_todo.queue_tail_changed', jobId, queueRevision: job.queueRevision,
        appended: appendedTodoIds, removed: removedTodoIds, updated: updatedTodoIds,
      }, timestamp);
      return {
        jobVersion: job.jobVersion, queueRevision: job.queueRevision, boardRevision: board.boardRevision,
        appendedTodoIds, removedTodoIds, updatedTodoIds,
      };
    });
  }

  /** One origin's board (a clone; callers cannot mutate the live ledger through it). */
  getAsyncTodoBoard(originSessionId: string): AsyncTodoBoard | undefined {
    const boards = this.state.asyncTodos;
    if (!boards || !Object.hasOwn(boards, originSessionId)) return undefined;
    return clone(boards[originSessionId]!);
  }

  /** One todo with its links projected as {@link TodoItemView} (queueDelivery read live from the job). */
  getAsyncTodo(originSessionId: string, todoId: string): TodoItemView | undefined {
    const boards = this.state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    const todo = board && Object.hasOwn(board.items, todoId) ? board.items[todoId] : undefined;
    return todo ? this.projectAsyncTodoView(todo) : undefined;
  }

  /** Ordered, filtered, bounded list of one origin's todos (order, then todoId for a stable tie-break). */
  listAsyncTodos(originSessionId: string, filter: AsyncTodoFilter = {}): TodoItemView[] {
    const boards = this.state.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (!board) return [];
    const offset = Number.isSafeInteger(filter.offset) && filter.offset! > 0 ? filter.offset! : 0;
    const limit = Number.isSafeInteger(filter.limit) && filter.limit! > 0 ? Math.min(filter.limit!, MAX_NON_TOMBSTONE_TODOS) : MAX_NON_TOMBSTONE_TODOS;
    return Object.values(board.items)
      .filter(todo => (filter.lifecycle === undefined || todo.lifecycle === filter.lifecycle)
        && (filter.caseId === undefined || todo.caseId === filter.caseId))
      .sort((a, b) => (a.order === b.order ? (a.todoId < b.todoId ? -1 : a.todoId > b.todoId ? 1 : 0) : a.order - b.order))
      .slice(offset, offset + limit)
      .map(todo => this.projectAsyncTodoView(todo));
  }

  private projectAsyncTodoView(todo: TodoItem): TodoItemView {
    return {
      ...clone(todo),
      jobs: todo.jobs.map(link => {
        const job = this.hotJob(link.jobId) ?? this.externalJob(link.jobId);
        return { ...clone(link), ...(job?.queueDelivery ? { queueDelivery: clone(job.queueDelivery) } : {}) };
      }),
    };
  }

  /** Notify the post-commit observer exactly once per committed mutation; a throwing observer is contained. */
  private commitObserver(): void {
    const observer = this.options.onCommit;
    if (!observer) return;
    try { observer(this.state); }
    catch { /* an observer must never turn a committed ledger write into a caller-visible failure */ }
  }
  private mutate<T>(operation: (next: LedgerState) => T): T {
    // Default JSON mode: mutate a single full working clone, persist it, then publish it. Unchanged for
    // compatibility; the SQLite path below never pays this whole-state clone.
    if (!this.backend) {
      const next = clone(this.state);
      const value = operation(next);
      this.persist(next);
      this.state = next;
      this.commitObserver();
      return clone(value);
    }
    // SQLite mode: run the mutation over a lightweight copy-on-write overlay and persist only the touched
    // records in one transaction. The live state is merged from the overlay ONLY after the transaction
    // commits, so any failure (the operation or a SQL statement) discards the overlay and leaves memory
    // and disk consistent — no dirty job/attempt, orphan request key or drifted nextSequence.
    const overlay = new LedgerOverlay(this.state, this.attemptsByJob);
    this.overlayOf.set(overlay.facade, overlay);
    this.rehydratedEventIds = new Set();
    try {
      const value = this.backend.transaction(() => {
        const result = operation(overlay.facade);
        this.backend!.persistDelta(overlay.buildDelta(this.rehydratedEventIds));
        return result;
      });
      overlay.commit();
      this.commitObserver();
      return clone(value);
    } finally {
      this.rehydratedEventIds = undefined;
      this.overlayOf.delete(overlay.facade);
    }
  }
  /** The attempts of one job: O(touched) through the overlay index, or a filtered scan for an in-memory clone. */
  private attemptsOf(state: LedgerState, jobId: string): LedgerAttempt[] {
    const overlay = this.overlayOf.get(state as object);
    if (overlay) return overlay.attemptsForJob(jobId);
    return Object.values(state.attempts).filter(attempt => attempt.jobId === jobId);
  }
  /** Every attempt visible to the current mutation without cloning untouched records (legacy migration). */
  private peekAllAttempts(state: LedgerState): LedgerAttempt[] {
    const overlay = this.overlayOf.get(state as object);
    if (overlay) return overlay.peekAllAttempts();
    return Object.values(state.attempts);
  }
  /** Every job visible to the current mutation without cloning untouched records (Async Todo scans). */
  private peekAllJobs(state: LedgerState): LedgerJob[] {
    const overlay = this.overlayOf.get(state as object);
    if (overlay) return overlay.peekAllJobs();
    return Object.values(state.jobs);
  }
  private peekJob(state: LedgerState, jobId: string): LedgerJob | undefined {
    const overlay = this.overlayOf.get(state as object);
    if (overlay) return overlay.peekJob(jobId);
    return Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
  }
  private job(state: LedgerState, origin: string, jobId: string): LedgerJob {
    const job = state.jobs[jobId];
    if (!job || job.originSessionId !== origin) throw new Error('Job not found in origin scope');
    return job;
  }
  private attempt(state: LedgerState, attemptId: string): LedgerAttempt {
    const attempt = Object.hasOwn(state.attempts, attemptId) ? state.attempts[attemptId] : undefined;
    if (!attempt) throw new Error('Attempt not found');
    return attempt;
  }
  /**
   * Append one audit event WITHOUT folding the job status first. The Async Todo aggregate delivery needs
   * `step.passed` to be durable strictly BEFORE the job folds to `completed` (design §5.1 item 1), so it
   * writes the event and the dedicated `queue_delivery` attempt in one mutation and folds afterwards.
   */
  private appendEvent(state: LedgerState, job: LedgerJob, attemptId: string | undefined, type: string, data: unknown,
    timestamp: string): void {
    job.jobVersion++; job.updatedAt = timestamp;
    state.events.push({ eventId: randomUUID(), sourceId: state.sourceId, sequence: state.nextSequence++, jobId: job.jobId,
      attemptId, jobVersion: job.jobVersion, type, observedAt: timestamp, ...(data === undefined ? {} : { data: clone(data) }) });
  }
  private event(state: LedgerState, job: LedgerJob, attemptId: string | undefined, type: string, data?: unknown): void {
    this.appendEvent(state, job, attemptId, type, data, now());
    this.refresh(state, job);
  }
  private refresh(state: LedgerState, job: LedgerJob): void {
    const previousStatus = job.executionStatus;
    const attempts = this.attemptsOf(state, job.jobId);
    const current = attempts.find(attempt => attempt.attemptId === job.currentAttemptId);
    // A multi-step job folds its execution status up from its steps (single-step pass != whole-job done);
    // a legacy job keeps the historical "current attempt's status" rule. A pending human request on the
    // current attempt must survive the fold, so it is not silently reverted to `working`.
    if (job.steps && job.steps.length) {
      const hasPendingProcessRequest = current?.executionStatus === 'input_required' || current?.executionStatus === 'auth_required';
      // A completed step flow can still receive an explicit `continue` round (rework after the whole flow).
      // Those passed steps stay frozen history, so the fresh continue attempt owns the job-level status
      // until it ends; folding all-passed steps here would immediately lock the job back to `completed`.
      // An unfinished flow — including a rollback that re-opened a step — keeps folding from its steps.
      const stepsAllTerminal = stepFlowIsTerminal(job.steps);
      job.executionStatus = stepsAllTerminal && current?.operation === 'continue'
        ? current.executionStatus
        : foldStepsToExecutionStatus(job.steps, {
          hasPendingProcessRequest,
          ...(current ? { currentAttempt: current } : {}),
        });
    } else {
      if (!current) throw new Error('Current attempt not found for job');
      job.executionStatus = current.executionStatus;
    }
    job.inFlightAttemptIds = attempts.filter(inFlight).map(attempt => attempt.attemptId);
    job.unresolvedAttemptIds = attempts.filter(attempt => attempt.submissionStatus === 'submission_unknown' || attempt.executionStatus === 'unknown').map(attempt => attempt.attemptId);
    // §4.4 + PR-D Round 2 CR M1: a REAL status change of an origin's bound Job is business activity.
    // Inside THIS mutation we re-project the four-state lifecycle from the fresh facts, so a `person` gate
    // or an `input_required` Job is never left looking dispatchable on the board, and `recompute` also
    // starts a new quiet epoch (re-arming the nudge budget and clearing an open breaker). Progress-only
    // events that leave the status untouched are ignored, so a chatty executor can never reset the
    // breaker. `board.updatedAt`/`boardRevision` are deliberately NOT touched: this is a cache refresh,
    // not a board write. A RESULT-only change cannot be seen here (the attempt was already mutated in
    // place before the event), so `observe()`/`accept()` report it themselves — see
    // {@link noteAsyncTodoJobFactsChanged}.
    if (previousStatus === job.executionStatus) return;
    this.noteAsyncTodoJobFactsChanged(state, job);
  }

  /**
   * Re-project one origin's Todo board after a Job-side fact moved, inside the CALLER'S mutation
   * (§4.4 / PR-D Round 2 CR M1+S3).
   *
   * Idempotent and cheap when nothing is bound. The re-projection can only lower or raise the cached
   * `lifecycle`/`terminalReason` from live facts; it never dispatches, never writes a board event and
   * never touches `board.updatedAt`, so it cannot look like a plan change to a reader.
   */
  private noteAsyncTodoJobFactsChanged(state: LedgerState, job: LedgerJob): void {
    if (!jobHasAsyncTodoBinding(job)) return;
    const board = this.asyncTodoBoardIn(state, job.originSessionId);
    if (!board) return;
    this.recomputeAsyncTodoLifecycles(state, board, job.updatedAt);
  }
  private checkRef(state: LedgerState, origin: string, ref: JobRef, name: string): LedgerJob {
    if (ref.sourceId !== state.sourceId) throw new Error(`${name} must use the same ledger source`);
    return this.job(state, origin, ref.jobId);
  }
  private requestIdentity(input: LedgerPrepareInput): { operation: string; digest: string; requestKey?: string } {
    nonempty(input.originSessionId, 'originSessionId'); nonempty(input.targetSnapshot.targetId, 'targetId');
    if (input.clientRequestId !== undefined) nonempty(input.clientRequestId, 'clientRequestId');
    const operation = input.operation ?? (input.jobId ? 'continue' : 'submit');
    nonempty(operation, 'operation');
    const request = { operation, targetId: input.targetSnapshot.targetId,
      input: input.requestDigestInput === undefined ? input.input : input.requestDigestInput, jobId: input.jobId,
      parentJobRef: input.parentJobRef, parentAttemptId: input.parentAttemptId, purpose: input.purpose,
      title: input.title, resultRevision: input.resultRevision, replacesJobRef: input.replacesJobRef, caseId: input.caseId };
    const digest = createHash('sha256').update(canonical(request)).digest('hex');
    const requestKey = input.clientRequestId === undefined ? undefined : canonical([this.state.sourceId, input.originSessionId, operation, input.clientRequestId]);
    return { operation, digest, requestKey };
  }
  /** Read-only idempotency check before resolving current target configuration or contacting a Provider. */
  replay(input: LedgerPrepareInput): { job: LedgerJob; attempt: LedgerAttempt; idempotent: true } | undefined {
    const { digest, requestKey } = this.requestIdentity(input);
    // A request key may itself have moved cold with its job. When the gateway supplies an O(1) in-memory
    // index, consult only that on a hot miss (no archive re-parse for every new submit); otherwise fall
    // back to the archive source for direct ledger users. A real hit is the only path that reads the archive.
    const existing = requestKey
      ? (this.state.requests[requestKey] ?? this.externalRequest(requestKey))
      : undefined;
    if (existing) {
      if (existing.digest !== digest) throw new Error('clientRequestId conflicts with an existing request');
      const job = this.state.jobs[existing.jobId] ?? this.externalJob(existing.jobId);
      const attempt = this.state.attempts[existing.attemptId] ?? this.externalAttempt(existing.attemptId);
      if (!job || job.originSessionId !== input.originSessionId) throw new Error('Job not found in origin scope');
      if (!attempt) throw new Error('Attempt not found');
      return { job: clone(job), attempt: clone(attempt), idempotent: true };
    }
    return undefined;
  }

  private convergeAwaitingOptionsUnknown(
    state: LedgerState,
    originSessionId: string,
    job: LedgerJob,
    attempt: LedgerAttempt,
  ): LedgerAttempt {
    if (!canConvergeAwaitingOptionsSubmissionUnknown(attempt)) {
      throw new Error('Attempt is not eligible for awaiting-options submission_unknown convergence');
    }
    resetAwaitingOptionsUnknownAttempt(attempt);
    attempt.updatedAt = now();
    this.event(state, job, attempt.attemptId, 'attempt.submission_unknown_converged', { kind: 'awaiting_options' });
    return attempt;
  }

  private tryAwaitingOptionsConvergence(
    state: LedgerState,
    input: LedgerPrepareInput,
  ): { job: LedgerJob; attempt: LedgerAttempt; idempotent: true } | undefined {
    if (!input.jobId || input.submissionUnknownConvergence !== 'awaiting_options' || !input.clientRequestId) return undefined;
    this.rehydrateInto(state, input.jobId);
    const job = this.job(state, input.originSessionId, input.jobId);
    const match = this.attemptsOf(state, job.jobId).find(attempt => attempt.clientRequestId === input.clientRequestId
      && canConvergeAwaitingOptionsSubmissionUnknown(attempt));
    if (!match) return undefined;
    this.convergeAwaitingOptionsUnknown(state, input.originSessionId, job, match);
    return { job: clone(job), attempt: clone(match), idempotent: true };
  }

  private supersedeAttempt(
    state: LedgerState,
    job: LedgerJob,
    attempt: LedgerAttempt,
    supersededByAttemptId: string,
    timestamp: string,
    reason: string,
  ): boolean {
    if (terminal.has(attempt.executionStatus) || !['prepared', 'dispatching', 'accepted'].includes(attempt.submissionStatus)) {
      return false;
    }
    const previousExecutionStatus = attempt.executionStatus;
    const previousSubmissionStatus = attempt.submissionStatus;
    if (attempt.submissionStatus === 'prepared') attempt.submissionStatus = 'known_not_submitted';
    attempt.executionStatus = 'canceled';
    attempt.supersededByAttemptId = supersededByAttemptId;
    if (!attempt.diagnostic) attempt.diagnostic = `Superseded by attempt ${supersededByAttemptId} (${reason})`;
    attempt.updatedAt = timestamp;
    stampAttemptTiming(attempt, { terminalAt: timestamp });
    this.appendEvent(state, job, attempt.attemptId, 'attempt.superseded', {
      previousExecutionStatus, previousSubmissionStatus, supersededByAttemptId, reason,
    }, timestamp);
    return true;
  }

  private settleOrphanedAttemptOnTerminalJob(
    state: LedgerState,
    job: LedgerJob,
    attempt: LedgerAttempt,
    timestamp: string,
    reason: string,
  ): boolean {
    if (terminal.has(attempt.executionStatus) || !['prepared', 'dispatching', 'accepted'].includes(attempt.submissionStatus)) {
      return false;
    }
    const previousExecutionStatus = attempt.executionStatus;
    const previousSubmissionStatus = attempt.submissionStatus;
    if (attempt.submissionStatus === 'prepared') attempt.submissionStatus = 'known_not_submitted';
    attempt.executionStatus = 'canceled';
    if (!attempt.diagnostic) attempt.diagnostic = `Reconciled stale in-flight attempt on ${job.executionStatus} job (${reason})`;
    attempt.updatedAt = timestamp;
    stampAttemptTiming(attempt, { terminalAt: timestamp });
    this.appendEvent(state, job, attempt.attemptId, 'attempt.stale_in_flight_reconciled', {
      previousExecutionStatus, previousSubmissionStatus, jobExecutionStatus: job.executionStatus, reason,
    }, timestamp);
    return true;
  }

  prepare(input: LedgerPrepareInput): { job: LedgerJob; attempt: LedgerAttempt; idempotent: boolean; supersededAttemptIds?: string[] } {
    safeSnapshot(input.targetSnapshot);
    let autoCase: CaseRecord | undefined;
    if (input.autoCase) {
      const parsed = caseOpenSchema.parse({ originSessionId: input.originSessionId, ...input.autoCase });
      autoCase = { caseId: parsed.caseId ?? `case-${randomUUID()}`, originSessionId: parsed.originSessionId,
        goal: parsed.goal, ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}), createdAt: now(), updatedAt: now() };
      input = { ...input, caseId: input.caseId ?? autoCase.caseId };
    }
    if (input.jobId && input.asyncTodoQueue) {
      throw new AsyncTodoError('invalid', 'asyncTodoQueue is only honoured when a NEW queue job is created; a running queue appends through appendAsyncTodoQueueTail()');
    }
    if (input.jobId && input.asyncTodoSingle) {
      throw new AsyncTodoError('invalid', 'asyncTodoSingle is only honoured when a NEW job is created; a bound todo continues its existing job');
    }
    const mountedSkills = input.mountedSkills === undefined ? undefined : validatedMountedSkills(input.mountedSkills);
    const acceptanceLock = input.acceptanceLock === undefined ? undefined : validatedAcceptanceLock(input.acceptanceLock);
    const replay = this.replay(input);
    if (replay) {
      if (input.submissionUnknownConvergence === 'awaiting_options'
        && canConvergeAwaitingOptionsSubmissionUnknown(replay.attempt)) {
        return this.mutate(state => {
          this.rehydrateInto(state, replay.job.jobId);
          const job = this.job(state, input.originSessionId, replay.job.jobId);
          const attempt = this.attempt(state, replay.attempt.attemptId);
          this.convergeAwaitingOptionsUnknown(state, input.originSessionId, job, attempt);
          return { job: clone(job), attempt: clone(attempt), idempotent: true };
        });
      }
      return replay;
    }
    const { operation, digest, requestKey } = this.requestIdentity(input);
    return this.mutate(state => {
      if (input.jobId) {
        const converged = this.tryAwaitingOptionsConvergence(state, input);
        if (converged) return { ...converged, idempotent: true };
      }
      const timestamp = now();
      let job: LedgerJob;
      let seededSteps: StepRecord[] | undefined;
      let queuePlan: { queueId: string; board: AsyncTodoBoard; entries: Array<{ input: TodoItemInput; stepId: string; todoId: string }> } | undefined;
      let singlePlan: { board: AsyncTodoBoard; todoId: string; stepId: string } | undefined;
      if (input.jobId) {
        // A continue may target a job whose terminal record already moved cold: bring it back hot first.
        this.rehydrateInto(state, input.jobId);
        job = this.job(state, input.originSessionId, input.jobId);
        if (job.targetId !== input.targetSnapshot.targetId) throw new Error('Continue must preserve the original target');
        if (job.acceptanceLock) {
          if (acceptanceLock && !sameJson(job.acceptanceLock, acceptanceLock)) throw new Error('acceptanceLock is immutable after execution_submit');
        } else if (acceptanceLock) job.acceptanceLock = clone(acceptanceLock);
        if (mountedSkills) job.mountedSkills = clone(mountedSkills);
        if (this.attemptsOf(state, job.jobId).some(attempt => attempt.submissionStatus === 'submission_unknown')) {
          const converging = input.submissionUnknownConvergence === 'awaiting_options' && input.clientRequestId;
          if (converging) {
            const pendingUnknown = this.attemptsOf(state, job.jobId)
              .filter(attempt => canConvergeAwaitingOptionsSubmissionUnknown(attempt));
            const match = pendingUnknown.find(attempt => attempt.clientRequestId === input.clientRequestId)
              ?? (pendingUnknown.length === 1 && pendingUnknown[0]!.attemptId === job.currentAttemptId
                ? pendingUnknown[0] : undefined);
            if (!match) throw new Error('Job has submission_unknown; reconcile before dispatching another attempt');
            this.convergeAwaitingOptionsUnknown(state, input.originSessionId, job, match);
          } else {
            throw new Error('Job has submission_unknown; reconcile before dispatching another attempt');
          }
        }
        if (input.parentJobRef && canonical(input.parentJobRef) !== canonical(job.parentJobRef ?? null)
          || input.parentAttemptId && input.parentAttemptId !== job.parentAttemptId) throw new Error('A job cannot change its parent');
        if (input.caseId && job.caseId && input.caseId !== job.caseId) throw new Error('A job cannot change its case');
        if (input.caseId && !job.caseId) job.caseId = input.caseId;
      } else {
        if (Boolean(input.parentJobRef) !== Boolean(input.parentAttemptId)) throw new Error('parentJobRef and parentAttemptId are required together');
        if (input.parentJobRef) {
          // A new task may point at an archived parent: rehydrate it so the reference resolves and stays hot.
          this.rehydrateInto(state, input.parentJobRef.jobId);
          const parent = this.checkRef(state, input.originSessionId, input.parentJobRef, 'parentJobRef');
          if (this.attempt(state, input.parentAttemptId!).jobId !== parent.jobId) throw new Error('parentAttemptId does not belong to parent job');
        }
        if (input.replacesJobRef) { this.rehydrateInto(state, input.replacesJobRef.jobId); this.checkRef(state, input.originSessionId, input.replacesJobRef, 'replacesJobRef'); }
        // Validate any seeded step list up front; a raw StepRecord[] cannot be injected past validation.
        seededSteps = input.stepDefinitions ? initializeSteps(input.stepDefinitions, timestamp) : undefined;
        // A vertical queue's todos are CREATED here — still before the job exists in `state.jobs`, so the
        // "an id referenced by any job history can never be reused" rule cannot reject this very job's
        // own ids. They are bound to the job + attempt a few lines below, in the same transaction.
        if (input.asyncTodoQueue) {
          const queue = input.asyncTodoQueue;
          const queueId = typeof queue.queueId === 'string' && queue.queueId.trim() ? queue.queueId.trim() : `queue-${randomUUID()}`;
          if (!Array.isArray(queue.contracts) || queue.contracts.length === 0) throw new AsyncTodoError('invalid', 'asyncTodoQueue requires at least one todo contract');
          const board = this.asyncTodoBoard(state, input.originSessionId, timestamp);
          if (queue.expectedBoardRevision !== undefined && queue.expectedBoardRevision !== board.boardRevision) {
            throw new AsyncTodoError('conflict', `Board revision conflict: expected ${queue.expectedBoardRevision}, found ${board.boardRevision}`);
          }
          const seenIds = new Set<string>();
          const entries: Array<{ input: TodoItemInput; stepId: string; todoId: string }> = [];
          for (const contract of queue.contracts) {
            const todoId = contract.input.todoId;
            if (!todoId) throw new AsyncTodoError('invalid', 'A vertical queue todo requires an explicit stable todoId');
            if (seenIds.has(todoId)) throw new AsyncTodoError('invalid', `Duplicate todoId in one queue: ${todoId}`);
            seenIds.add(todoId);
            if (!seededSteps?.some(step => step.stepId === contract.stepId && step.asyncTodoId === todoId)) {
              throw new AsyncTodoError('invalid', `Queue todo ${todoId} has no compiled step '${contract.stepId}' bound to it`);
            }
            this.assertAsyncTodoDispatchable(state, board, todoId);
            this.writeAsyncTodo(state, board, contract.input as unknown as Record<string, unknown>, contract.input, timestamp);
            entries.push({ input: contract.input, stepId: contract.stepId, todoId });
          }
          queuePlan = { queueId, board, entries };
        }
        if (input.asyncTodoSingle) {
          // A HORIZONTAL single-todo dispatch. Everything below runs inside this one transaction, so a
          // rejected dispatch leaves zero Jobs, zero Attempts AND zero half-bound todos (§4.1 invariant 1).
          const spec = input.asyncTodoSingle;
          const board = this.asyncTodoBoard(state, input.originSessionId, timestamp);
          if (spec.expectedBoardRevision !== undefined && spec.expectedBoardRevision !== board.boardRevision) {
            throw new AsyncTodoError('conflict', `Board revision conflict: expected ${spec.expectedBoardRevision}, found ${board.boardRevision}`);
          }
          const declaredId = spec.input.todoId;
          // A dispatch compiles the todo into a step BEFORE this transaction, so the todo id must already
          // be known: the gateway never issues one on the dispatch path (see async_todo_dispatch).
          if (declaredId === undefined) throw new AsyncTodoError('invalid', 'A dispatched todo requires an explicit stable todoId');
          this.assertAsyncTodoDispatchable(state, board, declaredId);
          if (spec.expectedTodoRevision !== undefined) {
            const recorded = Object.hasOwn(board.items, declaredId) ? board.items[declaredId] : undefined;
            if (!recorded || recorded.todoRevision !== spec.expectedTodoRevision) {
              throw new AsyncTodoError('conflict', `Todo revision conflict: expected ${spec.expectedTodoRevision}, found ${recorded?.todoRevision ?? 'absent'}`);
            }
          }
          const written = this.writeAsyncTodo(state, board, spec.raw ?? (spec.input as unknown as Record<string, unknown>), spec.input, timestamp);
          if (!seededSteps?.some(step => step.stepId === spec.stepId && step.asyncTodoId === written.todoId)) {
            throw new AsyncTodoError('invalid', `Todo ${written.todoId} has no compiled step '${spec.stepId}' bound to it`);
          }
          // Defence in depth (§4.1 rule 5, A4): the gateway pre-checks the batch, but the DISPATCH write
          // path must never be able to persist a self-dependency, a cycle or an unknown dependency either.
          // This runs inside the same transaction, so a rejection leaves zero Jobs, Attempts and bindings.
          assertTodoDependencyGraph(board.items);
          singlePlan = { board, todoId: written.todoId, stepId: spec.stepId };
        }
        if (autoCase) {
          const list = state.cases ??= {};
          const key = caseKey(autoCase.originSessionId, autoCase.caseId);
          const prior = list[key];
          if (prior && prior.goal !== autoCase.goal) throw new Error('This case already exists with another goal');
          if (!prior) list[key] = { ...autoCase, createdAt: timestamp, updatedAt: timestamp };
        }
        job = { sourceId: state.sourceId, jobId: randomUUID(), originSessionId: input.originSessionId, accessScopeRef: input.originSessionId,
          originKind: 'session', originRef: input.originSessionId, targetId: input.targetSnapshot.targetId, currentAttemptId: '',
          executionStatus: 'not_started', inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 0, createdAt: timestamp,
          updatedAt: timestamp, provenance: 'native', ...(input.title ? { title: input.title } : {}),
          ...(input.targetSnapshot.roleId ? { roleId: input.targetSnapshot.roleId } : {}),
          ...(input.parentJobRef ? { parentJobRef: clone(input.parentJobRef), parentAttemptId: input.parentAttemptId } : {}),
          ...(input.purpose ? { purpose: input.purpose } : {}), ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
          ...(input.replacesJobRef ? { replacesJobRef: clone(input.replacesJobRef) } : {}),
          ...(input.caseId ? { caseId: input.caseId } : {}),
          ...(input.initiatedBy ? { initiatedBy: clone(input.initiatedBy) } : {}),
          ...(seededSteps ? { steps: seededSteps, currentStepId: seededSteps.find(step => step.status === 'running')?.stepId } : {}),
          ...(input.stepWorkflow ? { stepWorkflow: clone(input.stepWorkflow) } : {}),
          ...(input.workflowRef ? { workflowRef: validatedWorkflowRef(input.workflowRef) } : {}),
          ...(input.stepRuntime ? { stepRuntime: clone(input.stepRuntime) } : {}),
          ...(input.sessions ? { sessions: clone(input.sessions) } : {}),
          ...(queuePlan ? { asyncTodoQueueId: queuePlan.queueId, queueRevision: 1 } : {}),
          ...(singlePlan ? { asyncTodoId: singlePlan.todoId } : {}),
          ...(mountedSkills ? { mountedSkills: clone(mountedSkills) } : {}),
          ...(acceptanceLock ? { acceptanceLock: clone(acceptanceLock) } : {}),
          ...(input.submitMode ? { submitMode: input.submitMode } : {}),
          ...(input.completionPolicy ? { completionPolicy: clone(input.completionPolicy) } : {}) };
        // A brand-new job roots its own trace unless the caller resolved an upstream one. A continue
        // (the branch above) never reaches here, so an existing traceId is never overwritten.
        job.traceId = input.traceId ?? job.jobId;
        state.jobs[job.jobId] = job;
      }
      const attempt: LedgerAttempt = { attemptId: randomUUID(), jobId: job.jobId, operation, requestDigest: digest,
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}), targetId: input.targetSnapshot.targetId,
        targetConfigVersion: input.targetSnapshot.configVersion ?? input.targetSnapshot.targetConfigVersion,
        connectionId: input.targetSnapshot.connectionId, connectionVersion: input.targetSnapshot.connectionVersion,
        provider: input.targetSnapshot.provider ?? 'a2a', targetSnapshot: clone(input.targetSnapshot), input: clone(input.input),
        ...(job.currentAttemptId ? { previousAttemptId: job.currentAttemptId } : {}), submissionStatus: 'prepared',
        executionStatus: 'not_started', stale: false, createdAt: timestamp, updatedAt: timestamp,
        ...(input.initiatedBy ? { initiatedBy: clone(input.initiatedBy) } : {}),
        ...(input.stepId ? { stepId: input.stepId } : {}),
        ...(input.stepAttemptIndex !== undefined ? { stepAttemptIndex: input.stepAttemptIndex } : {}),
        ...(input.sessionRole ? { sessionRole: input.sessionRole } : {}),
        // PR-T1: the first anchor of the immutable six-segment clock. Later transitions only fill in
        // the segments they actually observe (write-once `??=`), never rewrite this one.
        timing: { preparedAt: timestamp } };
      const previousAttemptId = job.currentAttemptId;
      const supersededAttemptIds: string[] = [];
      if (input.jobId) {
        const existingAttempts = this.attemptsOf(state, job.jobId);
        for (const prior of existingAttempts) {
          if (!['prepared', 'dispatching', 'accepted'].includes(prior.submissionStatus) || terminal.has(prior.executionStatus)) continue;
          if (prior.executionStatus === 'input_required' || prior.executionStatus === 'auth_required') {
            if (this.supersedeAttempt(state, job, prior, attempt.attemptId, timestamp, prior.executionStatus)) {
              supersededAttemptIds.push(prior.attemptId);
            }
          } else if (input.supersedePreviousAttempt === true && prior.attemptId === previousAttemptId) {
            if (this.supersedeAttempt(state, job, prior, attempt.attemptId, timestamp, 'awaiting_options_continue')) {
              supersededAttemptIds.push(prior.attemptId);
            }
          }
        }
      }
      state.attempts[attempt.attemptId] = attempt; job.currentAttemptId = attempt.attemptId;
      if (requestKey) state.requests[requestKey] = { digest, jobId: job.jobId, attemptId: attempt.attemptId };
      if (queuePlan) {
        // The other half of the same transaction: durable Todo -> Job links, one board revision, one event.
        for (const entry of queuePlan.entries) {
          const todo = queuePlan.board.items[entry.todoId]!;
          // §4.2: an `on_wave_all` member's wave is FROZEN here, in the dispatch transaction, so the
          // settlement scan can never be confused by a later `dependsOn`/`waveId` edit.
          this.freezeAsyncTodoWaveKey(todo);
          todo.jobs = [{ jobId: job.jobId, active: true, stepId: entry.stepId, boundAt: timestamp,
            lastAttemptId: attempt.attemptId, lastExecutionStatus: job.executionStatus }];
          todo.todoRevision += 1;
          todo.updatedAt = timestamp;
        }
        this.recomputeAsyncTodoLifecycles(state, queuePlan.board, timestamp);
        queuePlan.board.boardRevision += 1;
        queuePlan.board.updatedAt = timestamp;
        this.appendAsyncTodoEvent(state, queuePlan.board, 'async_todo.queue_bound', {
          kind: 'async_todo.queue_bound', queueId: queuePlan.queueId, jobId: job.jobId,
          todoIds: queuePlan.entries.map(entry => entry.todoId), stepIds: queuePlan.entries.map(entry => entry.stepId),
        }, timestamp);
      }
      if (singlePlan) {
        const todo = singlePlan.board.items[singlePlan.todoId]!;
        this.freezeAsyncTodoWaveKey(todo);
        todo.jobs = [{ jobId: job.jobId, active: true, stepId: singlePlan.stepId, boundAt: timestamp,
          lastAttemptId: attempt.attemptId, lastExecutionStatus: job.executionStatus }];
        todo.todoRevision += 1;
        todo.updatedAt = timestamp;
        this.recomputeAsyncTodoLifecycles(state, singlePlan.board, timestamp);
        singlePlan.board.boardRevision += 1;
        singlePlan.board.updatedAt = timestamp;
        this.appendAsyncTodoEvent(state, singlePlan.board, 'async_todo.dispatched', {
          kind: 'async_todo.dispatched', todoId: singlePlan.todoId, jobId: job.jobId, stepId: singlePlan.stepId,
        }, timestamp);
      }
      this.event(state, job, attempt.attemptId, input.jobId ? 'attempt.prepared' : 'job.created', { operation, ...(input.initiatedBy ? { initiatedBy: input.initiatedBy } : {}) });
      // Keep the audit chain consistent with initializeJobSteps: a seeded first step starts running/unlocked.
      if (seededSteps) this.event(state, job, attempt.attemptId, 'step.unlocked', { stepId: job.currentStepId, index: 0 });
      return { job, attempt, idempotent: false, ...(supersededAttemptIds.length ? { supersededAttemptIds } : {}) };
    });
  }
  markDispatching(attemptId: string): LedgerAttempt {
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      if (attempt.submissionStatus !== 'prepared') throw new Error('Only a prepared attempt may begin dispatch');
      attempt.submissionStatus = 'dispatching'; attempt.updatedAt = now();
      // An attempt written before PR-T1 has no timing yet; back-fill its prepared anchor from `createdAt`
      // so the dispatch segment is measurable without inventing a timestamp.
      stampAttemptTiming(attempt, { preparedAt: attempt.createdAt ?? now(), dispatchedAt: attempt.updatedAt });
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.dispatching'); return attempt;
    });
  }
  accept(attemptId: string, backendRunRef: BackendRunRef, observation: LedgerObservation = {}): LedgerAttempt {
    canonical(backendRunRef);
    if (![backendRunRef.taskId, backendRunRef.flowRunId, backendRunRef.runId].some(value => typeof value === 'string' && value.trim())) throw new Error('Backend acceptance requires a run reference');
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      if (!['dispatching', 'submission_unknown', 'accepted'].includes(attempt.submissionStatus)) throw new Error('Attempt is not awaiting backend acceptance');
      if (attempt.backendRunRef) {
        for (const [key, value] of Object.entries(attempt.backendRunRef)) {
          if (backendRunRef[key] !== undefined && canonical(backendRunRef[key]) !== canonical(value)) throw new Error('Backend run reference cannot be replaced');
        }
      }
      const previousStatus = attempt.executionStatus;
      const previousResultRevision = attempt.result?.resultRevision;
      const previousResultDigest = attempt.result?.resultDigest;
      attempt.backendRunRef = { ...attempt.backendRunRef, ...clone(backendRunRef) }; attempt.submissionStatus = 'accepted';
      this.applyObservation(attempt, { ...observation, executionStatus: observation.executionStatus ?? (attempt.executionStatus === 'not_started' ? 'submitted' : attempt.executionStatus) });
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.accepted', { backendRunRef: attempt.backendRunRef, ...(attempt.routing ? { routing: attempt.routing } : {}) });
      // S3: the status signal is `refresh()`'s job; a result-only change has to be reported from here,
      // because the attempt record was already updated in place before the event ran.
      if (attempt.executionStatus === previousStatus
        && (attempt.result?.resultRevision !== previousResultRevision || attempt.result?.resultDigest !== previousResultDigest)) {
        this.noteAsyncTodoJobFactsChanged(state, state.jobs[attempt.jobId]!);
      }
      return attempt;
    });
  }
  knownNotSubmitted(attemptId: string, input: { executionStatus: 'failed' | 'rejected' | 'canceled'; diagnostic?: string }): LedgerAttempt {
    if (!['failed', 'rejected', 'canceled'].includes(input.executionStatus)) throw new Error('A dispatch failure requires an execution terminal status');
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      if (!['prepared', 'dispatching', 'submission_unknown'].includes(attempt.submissionStatus)) throw new Error('An accepted attempt cannot become not submitted');
      attempt.submissionStatus = 'known_not_submitted'; attempt.executionStatus = input.executionStatus;
      attempt.diagnostic = input.diagnostic; attempt.updatedAt = now();
      // A clean pre-dispatch rejection is terminal for this round: stamp the end of the clock once.
      stampAttemptTiming(attempt, { terminalAt: attempt.updatedAt });
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.submission_failed', input); return attempt;
    });
  }
  markUnknown(attemptId: string, diagnostic?: string): LedgerAttempt {
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      if (!['dispatching', 'submission_unknown'].includes(attempt.submissionStatus)) throw new Error('Only an uncertain dispatch can become submission_unknown');
      attempt.submissionStatus = 'submission_unknown'; attempt.executionStatus = 'unknown'; attempt.stale = true;
      attempt.diagnostic = diagnostic; attempt.updatedAt = now();
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.submission_unknown', { diagnostic }); return attempt;
    });
  }
  private applyObservation(attempt: LedgerAttempt, input: LedgerObservation): boolean {
    const timestamp = input.checkedAt ?? now(), completedBefore = attempt.executionStatus === 'completed'; let conflict = false;
    if (isResultBriefOnlyObservation(input)) {
      if (attempt.result?.resultBrief || input.resultBrief === undefined) return false;
      const previous = attempt.result;
      attempt.result = {
        ...(previous ?? { attemptId: attempt.attemptId, artifactLinks: [], resultAvailable: true, observedAt: timestamp }),
        resultBrief: input.resultBrief,
        ...(input.resultBriefMeta !== undefined ? { resultBriefMeta: clone(input.resultBriefMeta) } : {}),
      };
      return false;
    }
    let manualRecovery = false;
    if (input.executionStatus !== undefined) {
      if (!statuses.has(input.executionStatus)) throw new Error('Unknown execution status');
      const previous = attempt.executionStatus, next = input.executionStatus;
      manualRecovery = Boolean(input.allowManualRecovery && previous === 'failed' && next === 'completed');
      if ((!manualRecovery && terminal.has(previous) && next !== previous) || previous === 'working' && ['not_started', 'submitted'].includes(next)
        || previous !== 'not_started' && next === 'not_started') {
        attempt.diagnostic = `Conflicting execution observation: ${previous} -> ${next}`; conflict = true;
      } else {
        attempt.executionStatus = next;
        if (manualRecovery && input.diagnostic === undefined) delete attempt.diagnostic;
      }
    }
    if (input.backendSessionId !== undefined && !conflict) {
      const sessionId = input.backendSessionId.trim();
      if (sessionId && (!attempt.backendRunRef?.sessionId || !attempt.backendRunRef.sessionId.trim())) {
        attempt.backendRunRef = { ...(attempt.backendRunRef ?? {}), sessionId };
      }
    }
    if (input.providerState !== undefined && !conflict) attempt.providerState = input.providerState;
    if (input.phase !== undefined && !conflict) attempt.phase = input.phase;
    if (input.diagnostic !== undefined && !conflict) attempt.diagnostic = input.diagnostic;
    if (input.routing !== undefined && !conflict) attempt.routing = clone(input.routing);
    if (input.error !== undefined && !conflict) attempt.error = clone(input.error);
    // PR-T2: host usage is a measurement of the round, not a status transition. A conflicting status
    // observation must not erase it, and `mergeAttemptMetrics` keeps every recorded field.
    if (input.metrics !== undefined) mergeAttemptMetrics(attempt, input.metrics);
    // A non-conflicting transition into a non-failed status carries no failure facts.
    if (!conflict && input.executionStatus !== undefined && !failedExecutionStatuses.has(input.executionStatus)) delete attempt.error;
    // Manual recovery (failed -> completed) invalidates any previously frozen failure brief so a fresh completion brief can be frozen.
    if (!conflict && manualRecovery && attempt.result && input.resultBrief === undefined) {
      delete attempt.result.resultBrief;
      delete attempt.result.resultBriefMeta;
    }
    attempt.stale = input.stale ?? false; attempt.checkedAt = timestamp; attempt.updatedAt = timestamp;
    // PR-T1: fill the write-once timing anchors the new status implies. A conflicting observation is
    // ignored (it does not move the round forward), and `??=` keeps a repeated poll from rewriting them.
    if (!conflict) {
      if (attempt.executionStatus === 'working') stampAttemptTiming(attempt, { workingStartedAt: timestamp });
      if (terminal.has(attempt.executionStatus)) stampAttemptTiming(attempt, { terminalAt: timestamp });
    }
    if (!conflict && (input.resultSummary !== undefined || input.structuredResultRef !== undefined || input.resultDigest !== undefined
      || input.artifactLinks !== undefined || input.resultArtifacts !== undefined || input.backgroundTasksPending !== undefined || input.failureReason !== undefined || input.resultAvailable !== undefined || input.resultRevision !== undefined
      || input.resultBrief !== undefined)) {
      const previous = attempt.result;
      const result: LedgerResult = { ...previous, attemptId: attempt.attemptId, artifactLinks: clone(input.artifactLinks ?? previous?.artifactLinks ?? []),
        resultAvailable: input.resultAvailable ?? previous?.resultAvailable ?? true, observedAt: timestamp,
        ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
        ...(input.structuredResultRef !== undefined ? { structuredResultRef: clone(input.structuredResultRef) } : {}),
        ...(input.resultArtifacts !== undefined ? { resultArtifacts: clone(input.resultArtifacts) } : {}),
        ...(input.backgroundTasksPending !== undefined ? { backgroundTasksPending: input.backgroundTasksPending } : {}),
        ...(input.failureReason !== undefined ? { failureReason: input.failureReason } : {}),
        ...(input.resultDigest !== undefined ? { resultDigest: input.resultDigest } : {}),
        ...(input.resultRevision !== undefined ? { resultRevision: input.resultRevision } : {}) };
      if (manualRecovery) {
        delete result.resultBrief;
        delete result.resultBriefMeta;
        if (input.resultBrief !== undefined) {
          result.resultBrief = input.resultBrief;
          result.resultBriefMeta = input.resultBriefMeta;
        }
      } else if (previous?.resultBrief) {
        result.resultBrief = previous.resultBrief;
        result.resultBriefMeta = previous.resultBriefMeta;
      } else if (input.resultBrief !== undefined) {
        result.resultBrief = input.resultBrief;
        result.resultBriefMeta = input.resultBriefMeta;
      }
      if (attempt.executionStatus === 'completed' && result.resultAvailable) {
        if (input.resultRevision !== undefined) nonempty(input.resultRevision, 'resultRevision');
        const content = resultContent(result), unchanged = previous && resultContent(previous) === content;
        result.resultDigest = input.resultDigest ?? (unchanged ? previous.resultDigest : undefined)
          ?? createHash('sha256').update(content).digest('hex');
        nonempty(result.resultDigest, 'resultDigest');
        const history = attempt.resultHistory ??= [];
        if (!history.length && completedBefore && previous?.resultRevision && previous.resultDigest) history.push(clone(previous));
        result.resultRevision = input.resultRevision ?? (unchanged && previous.resultDigest === result.resultDigest ? previous.resultRevision : undefined);
        if (!result.resultRevision) {
          let sequence = history.length + 1;
          while (history.some(item => item.resultRevision === `result-${sequence}`)) sequence++;
          result.resultRevision = `result-${sequence}`;
        }
        nonempty(result.resultRevision, 'resultRevision');
        const existing = history.find(item => item.resultRevision === result.resultRevision);
        if (existing && (existing.resultDigest !== result.resultDigest || resultContent(existing) !== content
          || previous?.resultRevision !== result.resultRevision)) throw new Error('A result revision cannot be overwritten or reused after supersession');
        if (!existing) history.push(clone(result));
      }
      attempt.result = result;
    }
    return conflict;
  }
  /** The core facts an observation can change; `checkedAt`/`observedAt` are deliberately excluded. */
  private observationFacts(item: LedgerAttempt) {
    return { status: item.executionStatus, providerState: item.providerState, phase: item.phase, stale: item.stale,
      diagnostic: item.diagnostic, error: item.error, timing: item.timing, metrics: item.metrics,
      backendSessionId: item.backendRunRef?.sessionId,
      result: item.result ? { ...item.result, observedAt: undefined } : undefined };
  }
  observe(attemptId: string, input: LedgerObservation): { attempt: LedgerAttempt; persisted: boolean } {
    const existing = this.hotAttempt(attemptId);
    // A terminal attempt already moved cold is read-only: serve the archived clone without touching hot state
    // or the cold bytes, so historical reads never crash on `Attempt not found`.
    if (!existing) {
      const archived = this.externalAttempt(attemptId);
      if (archived && terminal.has(archived.executionStatus)) return { attempt: clone(archived), persisted: false };
      throw new Error('Attempt not found');
    }
    if (existing.submissionStatus !== 'accepted') throw new Error('Observe requires confirmed backend acceptance');
    const briefOnly = isResultBriefOnlyObservation(input);
    if (briefOnly && (existing.result?.resultBrief || input.resultBrief === undefined)) {
      return { attempt: clone(existing), persisted: false };
    }
    // Dry-run the observation on a single-attempt clone: only a real fact change is worth cloning the whole
    // ledger and rewriting the (multi-megabyte) state file. Repeated idle polling just refreshes checkedAt.
    const candidate = clone(existing), conflict = this.applyObservation(candidate, input);
    if (canonical(this.observationFacts(existing)) === canonical(this.observationFacts(candidate))) {
      if (!briefOnly) existing.checkedAt = candidate.checkedAt;
      return { attempt: clone(existing), persisted: false };
    }
    const attempt = this.mutate(state => {
      const live = this.attempt(state, attemptId);
      const previous = clone(live);
      this.applyObservation(live, input);
      // Freezing a derived resultBrief is metadata-only: persist it without emitting an event,
      // advancing resultRevision/resultDigest, or resetting the Async Todo watchdog quiet clock.
      if (briefOnly) return live;
      const statusChanged = previous.executionStatus !== live.executionStatus;
      const resultChanged = previous.result?.resultRevision !== live.result?.resultRevision
        || previous.result?.resultDigest !== live.result?.resultDigest;
      this.event(state, state.jobs[live.jobId]!, attemptId,
        conflict ? 'attempt.observation_conflict' : statusChanged ? 'attempt.state_changed' : 'attempt.result_updated',
        live.result?.resultRevision && previous.result?.resultRevision !== live.result.resultRevision
          ? { resultRevision: live.result.resultRevision, resultDigest: live.result.resultDigest, previousResultRevision: previous.result?.resultRevision } : undefined);
      // S3 (Round 2 CR): a NEW result version is real business activity even when the status stays
      // `completed`. `refresh()` cannot observe it (the attempt was already updated in place), so the
      // re-projection and the quiet-epoch advance happen here, in the same mutation.
      if (resultChanged && !statusChanged) this.noteAsyncTodoJobFactsChanged(state, state.jobs[live.jobId]!);
      return live;
    });
    return { attempt, persisted: true };
  }
  /**
   * Fill in timing anchors the execution driver observed out of band (notice delivery/ack, human wait).
   * Every timestamp is write-once (`??=`); `addHumanWaitMs` accumulates instead. An unknown attempt id or
   * a patch that changes nothing is a silent no-op — telemetry must never fail a business transition and
   * must never trigger a pointless ledger write.
   */
  recordAttemptTiming(attemptId: string, patch: { workingStartedAt?: string; terminalAt?: string;
    noticeDeliveredAt?: string; noticeAckedAt?: string; addHumanWaitMs?: number }): LedgerAttempt | undefined {
    const existing = this.hotAttempt(attemptId);
    if (!existing) return undefined;
    const wait = patch.addHumanWaitMs;
    const nextWait = Number.isFinite(wait) && wait! > 0 ? Math.round((existing.timing?.humanWaitMs ?? 0) + wait!) : existing.timing?.humanWaitMs;
    const unchanged = (patch.workingStartedAt === undefined || existing.timing?.workingStartedAt !== undefined)
      && (patch.terminalAt === undefined || existing.timing?.terminalAt !== undefined)
      && (patch.noticeDeliveredAt === undefined || existing.timing?.noticeDeliveredAt !== undefined)
      && (patch.noticeAckedAt === undefined || existing.timing?.noticeAckedAt !== undefined)
      && nextWait === existing.timing?.humanWaitMs;
    if (unchanged) return undefined;
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      stampAttemptTiming(attempt, patch);
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.timing_recorded',
        { ...(patch.workingStartedAt ? { workingStartedAt: patch.workingStartedAt } : {}),
          ...(patch.terminalAt ? { terminalAt: patch.terminalAt } : {}),
          ...(patch.noticeDeliveredAt ? { noticeDeliveredAt: patch.noticeDeliveredAt } : {}),
          ...(patch.noticeAckedAt ? { noticeAckedAt: patch.noticeAckedAt } : {}),
          ...(patch.addHumanWaitMs ? { addHumanWaitMs: patch.addHumanWaitMs } : {}) });
      return attempt;
    });
  }
  requestCancellation(attemptId: string): LedgerAttempt {
    const existing = this.hotAttempt(attemptId);
    if (!existing) {
      // A terminal attempt already moved cold is idempotent: hand back the archived record without mutating it.
      const archived = this.externalAttempt(attemptId);
      if (archived && terminal.has(archived.executionStatus)) return clone(archived);
      throw new Error('Attempt not found');
    }
    if (existing.cancellationRequestedAt) return clone(existing);
    return this.mutate(state => {
      const attempt = this.attempt(state, attemptId);
      attempt.cancellationRequestedAt ??= now(); attempt.updatedAt = now();
      this.event(state, state.jobs[attempt.jobId]!, attemptId, 'attempt.cancellation_requested'); return attempt;
    });
  }
  get(originSessionId: string, jobId: string): LedgerJobView {
    const job = this.hotJob(jobId) ?? this.externalJob(jobId);
    if (!job || job.originSessionId !== originSessionId) throw new Error('Job not found in origin scope');
    const attempts = this.attemptsFor(jobId), current = attempts.find(item => item.attemptId === job.currentAttemptId);
    const history = Object.hasOwn(this.state.acceptances, jobId) ? this.state.acceptances[jobId]! : [];
    const acceptance = current?.executionStatus === 'completed' && current.result?.resultAvailable && [...history].reverse().find(item => item.attemptId === current.attemptId
      && item.resultRevision === current.result?.resultRevision && item.resultDigest === current.result?.resultDigest);
    const projected = projectExecutionFields(job, current);
    return clone({ ...job, ...projected, attempts,
      children: Object.values(this.state.jobs).filter(item => item.parentJobRef?.sourceId === this.sourceId && item.parentJobRef.jobId === jobId),
      ...(current?.result ? { result: current.result } : {}), resultHistory: current?.resultHistory ?? [],
      ...(current?.error ? { error: current.error } : {}),
      ...(acceptance ? { businessAcceptance: acceptance } : {}), acceptanceHistory: history });
  }

  /**
   * Read-only reverse lookup for a prior prepare/continue idempotency key (hot or archived/SQLite requests).
   */
  findJobAttemptByClientRequestId(
    originSessionId: string,
    clientRequestId: string,
    operation = 'continue',
    hints?: ExecutionProjectionHints,
  ): JobAttemptByClientRequestId | undefined {
    nonempty(originSessionId, 'originSessionId');
    nonempty(clientRequestId, 'clientRequestId');
    nonempty(operation, 'operation');
    const requestKey = ledgerRequestKey(this.sourceId, originSessionId, operation, clientRequestId);
    const record = this.state.requests[requestKey] ?? this.externalRequest(requestKey);
    if (!record) return undefined;
    const job = this.hotJob(record.jobId) ?? this.externalJob(record.jobId);
    if (!job || job.originSessionId !== originSessionId) return undefined;
    const attempt = this.hotAttempt(record.attemptId) ?? this.externalAttempt(record.attemptId);
    if (!attempt) return undefined;
    const projected = projectExecutionFields(job, attempt, hints);
    return {
      jobId: job.jobId,
      attemptId: attempt.attemptId,
      executionStatus: job.executionStatus,
      submissionStatus: attempt.submissionStatus,
      ...(projected.awaitingOptions ? { awaitingOptions: true as const } : {}),
    };
  }

  /** `execution_get`-style read-only view with optional gateway-owned options hints. */
  getExecutionView(originSessionId: string, jobId: string, hints?: ExecutionProjectionHints): LedgerJobView {
    const view = this.get(originSessionId, jobId);
    const current = view.attempts.find(item => item.attemptId === view.currentAttemptId);
    return { ...view, ...projectExecutionFields(view, current, hints) };
  }
  list(originSessionId: string): LedgerJobView[] {
    return Object.values(this.state.jobs).filter(job => job.originSessionId === originSessionId).map(job => this.get(originSessionId, job.jobId));
  }
  events(originSessionId: string, jobId?: string, afterSequence = 0): LedgerEvent[] {
    // The Todo board owns its events under a reserved pseudo-job id (never a real Job). It is not in
    // `jobs`, so without this branch its audit trail would be invisible to the origin-scoped reader.
    const boardJobId = asyncTodoBoardJobId(originSessionId);
    // §6.5: an origin-scoped read (no real `jobId`) includes this origin's board events, and marks them
    // `kind:'todo'` so no consumer can mistake the pseudo id for a task id. A query naming a REAL job
    // still answers only that job's events, exactly as before.
    const markBoardEvents = (events: LedgerEvent[]): LedgerEvent[] =>
      events.map(event => (event.jobId === boardJobId ? { ...event, kind: 'todo' as const } : event));
    if (jobId === boardJobId) {
      return markBoardEvents(clone(this.state.events.filter(event => event.jobId === boardJobId && event.sequence > afterSequence)));
    }
    const hotJob = jobId ? this.hotJob(jobId) : undefined;
    // SQLite mode: a cold job's events are answered by the backend point query, never by loading the
    // whole cold partition into memory.
    if (jobId && !hotJob && this.backend) {
      const job = this.backend.findJob(jobId);
      if (!job || job.originSessionId !== originSessionId) throw new Error('Job not found in origin scope');
      return clone(this.backend.findEventsByJob(jobId).filter(event => event.sequence > afterSequence));
    }
    const archived = jobId && !hotJob ? this.archivedRecords() : undefined;
    const job = hotJob ?? (jobId && archived && Object.hasOwn(archived.jobs, jobId) ? archived.jobs[jobId] : undefined);
    if (jobId && (!job || job.originSessionId !== originSessionId)) throw new Error('Job not found in origin scope');
    const pool = jobId && archived ? [...this.state.events, ...archived.events] : this.state.events;
    return markBoardEvents(clone(pool.filter(event => event.sequence > afterSequence && (!jobId || event.jobId === jobId)
      && (this.hotJob(event.jobId)?.originSessionId === originSessionId
        || event.jobId === boardJobId
        || (archived && Object.hasOwn(archived.jobs, event.jobId) && archived.jobs[event.jobId]?.originSessionId === originSessionId)))));
  }
  findByBackend(originSessionId: string, ref: { remote?: string; taskId?: string; flowRunId?: string }): { job: LedgerJob; attempt: LedgerAttempt } | undefined {
    if (!ref.taskId && !ref.flowRunId) throw new Error('Backend lookup requires a run ID');
    if (this.backend) {
      const found = this.backend.findAttemptByBackend(originSessionId, ref);
      return found ? clone(found) : undefined;
    }
    const attempt = Object.values(this.state.attempts).find(item => this.state.jobs[item.jobId]?.originSessionId === originSessionId
      && Object.entries(ref).every(([key, value]) => value === undefined || item.backendRunRef?.[key] === value));
    return attempt ? clone({ job: this.state.jobs[attempt.jobId]!, attempt }) : undefined;
  }
  /**
   * The origin stopped waiting on the job's current round while it was still running. The round itself is unchanged:
   * the workbench lists the job as abnormal until a re-query finds the round ended.
   */
  unwatch(originSessionId: string, jobId: string, reason: string): LedgerAttempt {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId), attempt = this.attempt(state, job.currentAttemptId);
      nonempty(reason, 'reason');
      if (!terminal.has(attempt.executionStatus) && !attempt.unwatched) {
        attempt.unwatched = { at: now(), reason };
        this.event(state, job, attempt.attemptId, 'attempt.unwatched', { reason });
      }
      return clone(attempt);
    });
  }
  acceptance(originSessionId: string, jobId: string, input: Omit<BusinessAcceptance, 'recordedAt'>): BusinessAcceptance {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId), attempt = this.attempt(state, input.attemptId);
      if (attempt.jobId !== jobId || attempt.attemptId !== job.currentAttemptId || attempt.executionStatus !== 'completed' || !attempt.result?.resultAvailable)
        throw new Error('Acceptance must reference the current completed attempt with an available result');
      nonempty(input.resultRevision, 'resultRevision'); nonempty(input.resultDigest, 'resultDigest');
      if (attempt.result?.resultRevision !== input.resultRevision || attempt.result?.resultDigest !== input.resultDigest) throw new Error('Acceptance does not match the recorded result revision and digest');
      if (!['pending', 'accepted', 'changes_requested'].includes(input.reviewStatus)) throw new Error('Unknown business acceptance status');
      const record = { ...clone(input), recordedAt: now() };
      (state.acceptances[jobId] ??= []).push(record);
      this.event(state, job, input.attemptId, 'job.acceptance_recorded', record); return record;
    });
  }
  /** A process request changed. The request itself is stored by the gateway; this puts it on the job's timeline. */
  processEvent(jobId: string, attemptId: string, type: string, data: unknown): void {
    this.mutate(state => {
      // The job may already have moved cold: pull it (with its attempts/events) back hot instead of
      // dereferencing a missing record and throwing a bare TypeError on `job.jobVersion++`.
      this.rehydrateInto(state, jobId);
      const job = Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
      if (!job) throw new Error('Job not found');
      this.event(state, job, attemptId, type, data);
    });
  }
  /** The originator waits on the job again, so it is no longer listed as abandoned. */
  rewatch(originSessionId: string, jobId: string): LedgerAttempt {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId), attempt = this.attempt(state, job.currentAttemptId);
      if (attempt.unwatched) {
        delete attempt.unwatched;
        this.event(state, job, attempt.attemptId, 'attempt.rewatched', {});
      }
      return clone(attempt);
    });
  }
  handoffsFor(originSessionId: string, jobId: string): Handoff[] {
    // A job that only lives in the cold archive keeps no live proposed handoff edges, so verify origin scope
    // against the archive and answer with an empty list instead of throwing on the missing hot job.
    if (!this.hotJob(jobId)) {
      const archived = this.externalJob(jobId);
      if (!archived || archived.originSessionId !== originSessionId) throw new Error('Job not found in origin scope');
      return [];
    }
    this.job(this.state, originSessionId, jobId);
    return clone((this.state.handoffs ?? []).filter(item => item.fromJobId === jobId || item.childJobId === jobId));
  }
  conventionsFor(originSessionId: string): HandoffConvention[] {
    return clone((this.state.conventions ?? []).filter(item => item.originSessionId === originSessionId));
  }
  artifactSpace(originSessionId: string, caseId: string): ArtifactSpace | undefined {
    return clone((this.state.artifactSpaces ?? []).find(item => item.originSessionId === originSessionId && item.caseId === caseId));
  }
  findHandoff(originSessionId: string, handoffId: string): Handoff | undefined {
    const handoff = (this.state.handoffs ?? []).find(item => item.handoffId === handoffId);
    const job = handoff ? this.state.jobs[handoff.fromJobId] : undefined;
    if (!handoff || !job || job.originSessionId !== originSessionId) return undefined;
    return clone(handoff);
  }
  /** The scope a job belongs to. */
  originOf(jobId: string): string | undefined {
    return this.state.jobs[jobId]?.originSessionId;
  }
  /** Trusted handoff module: append or replace one edge and record it on the from-job. Binds caseId if the job has none. */
  commitHandoff(originSessionId: string, handoff: Handoff, event: string): Handoff {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, handoff.fromJobId);
      if (job.caseId && job.caseId !== handoff.caseId) throw new Error('Job is already bound to another case');
      job.caseId ??= handoff.caseId;
      const list = state.handoffs ??= [];
      const index = list.findIndex(item => item.handoffId === handoff.handoffId);
      if (index >= 0) list[index] = clone(handoff); else list.push(clone(handoff));
      this.event(state, job, handoff.fromAttemptId, event, { handoffId: handoff.handoffId, status: handoff.status,
        toTargetId: handoff.toTargetId, purpose: handoff.purpose, caseId: handoff.caseId, artifactRevision: handoff.artifactRevision,
        artifactDigest: handoff.artifactDigest, ...(handoff.childJobId ? { childJobId: handoff.childJobId } : {}),
        ...(handoff.conventionId ? { conventionId: handoff.conventionId } : {}) });
      return handoff;
    });
  }
  markHandoffTaken(originSessionId: string, handoffId: string, childJobId: string): Handoff {
    return this.mutate(state => {
      const handoff = (state.handoffs ?? []).find(item => item.handoffId === handoffId);
      if (!handoff) throw new Error('Handoff not found');
      const job = this.job(state, originSessionId, handoff.fromJobId);
      if (handoff.status === 'taken') {
        if (handoff.childJobId !== childJobId) throw new Error('Handoff already opened a different job');
        return clone(handoff);
      }
      if (handoff.status !== 'accepted') throw new Error('Only an accepted handoff opens a job');
      const child = this.job(state, originSessionId, childJobId);
      if (child.parentJobRef?.jobId !== handoff.fromJobId || child.parentAttemptId !== handoff.fromAttemptId
        || child.targetId !== handoff.toTargetId || child.purpose !== handoff.purpose || child.caseId !== handoff.caseId) {
        throw new Error('Child job does not match the handoff');
      }
      handoff.status = 'taken'; handoff.childJobId = childJobId; handoff.updatedAt = now();
      this.event(state, job, handoff.fromAttemptId, 'handoff.taken', { handoffId, childJobId, toTargetId: handoff.toTargetId, purpose: handoff.purpose });
      return clone(handoff);
    });
  }
  commitConvention(convention: HandoffConvention): HandoffConvention {
    return this.mutate(state => {
      const list = state.conventions ??= [];
      const prior = convention.clientRequestId ? list.find(item => item.originSessionId === convention.originSessionId && item.clientRequestId === convention.clientRequestId) : undefined;
      if (prior) return clone(prior);
      list.push(clone(convention));
      return convention;
    });
  }
  commitArtifactSpace(space: ArtifactSpace): ArtifactSpace {
    return this.mutate(state => {
      const list = state.artifactSpaces ??= [];
      const prior = list.find(item => item.originSessionId === space.originSessionId && item.caseId === space.caseId);
      if (prior) {
        if (prior.root !== space.root) throw new Error('Artifact space for this case already has a different root');
        return clone(prior);
      }
      list.push(clone(space));
      return space;
    });
  }
  /** One thing. The record is written once; a second write with the same id keeps the first. */
  commitCase(record: CaseRecord): CaseRecord {
    return this.mutate(state => {
      const list = state.cases ??= {};
      const key = caseKey(record.originSessionId, record.caseId);
      const prior = list[key];
      if (prior) return clone(prior);
      list[key] = clone(record);
      return record;
    });
  }
  /**
   * Atomically update one case in its origin scope. Graph changes are versioned and audited in the same
   * JSON/SQLite transaction as the case row; no sqlite schema migration is needed because cases already
   * persist as JSON records. A failed updater (including a passed-node rewrite) leaves no event or row.
   */
  updateCase(originSessionId: string, caseId: string, updater: (record: CaseRecord) => void,
    options: { eventType?: string; data?: unknown } = {}): CaseRecord {
    return this.mutate(state => {
      const key = caseKey(originSessionId, caseId);
      const record = state.cases?.[key];
      if (!record || record.originSessionId !== originSessionId) throw new CaseDagError('not_found', 'No such case in origin scope');
      const priorGraph = record.graph ? clone(record.graph) : undefined;
      updater(record);
      if (record.originSessionId !== originSessionId || record.caseId !== caseId) throw new CaseDagError('invalid', 'Case identity is immutable');
      const timestamp = now();
      const graphChanged = JSON.stringify(priorGraph) !== JSON.stringify(record.graph);
      if (graphChanged && priorGraph && !record.graph) throw new CaseDagError('conflict', 'Case graph cannot be removed');
      if (graphChanged && record.graph) {
        if (priorGraph) assertPassedCaseNodesUnchanged(priorGraph, record.graph);
        record.graph.graphVersion = (priorGraph?.graphVersion ?? -1) + 1;
        record.graph.updatedAt = timestamp;
      }
      record.updatedAt = timestamp;
      const version = record.graph?.graphVersion ?? 0;
      state.events.push({ eventId: randomUUID(), sourceId: state.sourceId, sequence: state.nextSequence++,
        jobId: `case:${caseId}`, jobVersion: version, type: options.eventType ?? 'case.updated', observedAt: timestamp,
        data: clone({ caseId, originSessionId, graphVersion: version, ...(options.data && typeof options.data === 'object' ? options.data as Record<string, unknown> : {}) }) });
      return record;
    });
  }
  findCase(originSessionId: string, caseId: string): CaseRecord | undefined {
    const record = this.state.cases?.[caseKey(originSessionId, caseId)];
    return record ? clone(record) : undefined;
  }
  casesFor(originSessionId?: string): CaseRecord[] {
    return Object.values(this.state.cases ?? {})
      .filter(record => !originSessionId || record.originSessionId === originSessionId)
      .map(record => clone(record));
  }
  /** One external receipt per (channel, remote id). A different digest for the same key is a conflict. */
  commitReceipt(receipt: CaseReceipt): CaseReceipt {
    return this.mutate(state => {
      const list = state.receipts ??= [];
      const prior = list.find(item => item.originSessionId === receipt.originSessionId && item.caseId === receipt.caseId
        && item.channel === receipt.channel && item.remoteId === receipt.remoteId);
      if (prior) {
        if (prior.artifactDigest !== receipt.artifactDigest) throw new Error('Receipt key already holds another digest');
        return clone(prior);
      }
      list.push(clone(receipt));
      return receipt;
    });
  }
  receiptsFor(originSessionId: string, caseId: string): CaseReceipt[] {
    return clone((this.state.receipts ?? []).filter(item => item.originSessionId === originSessionId && item.caseId === caseId));
  }
  commitFact(fact: CaseFact): CaseFact {
    return this.mutate(state => {
      const list = state.facts ??= [];
      list.push(clone(fact));
      return fact;
    });
  }
  factsFor(originSessionId: string, caseId: string): CaseFact[] {
    return clone((this.state.facts ?? []).filter(item => item.originSessionId === originSessionId && item.caseId === caseId));
  }
  ticket(originSessionId: string, jobId: string): Ticket {
    this.job(this.state, originSessionId, jobId);
    const ticket = this.state.tickets![jobId];
    if (!ticket) throw new TicketError('这个任务还没有任务单');
    return clone(ticket);
  }
  /**
   * One ticket operation: it gets the job's ticket (undefined before one is opened) to change in place and reports
   * its changes, each appended as a `ticket.*` event stamped with `caller` (attempt, session, QA job).
   */

  /**
   * P1-6 executor ticket_submit: submissions, digest/idempotency, companion-turn guard, and stale human gate invalidation.
   */
  executorTicketSubmit(
    originSessionId: string,
    jobId: string,
    caller: { attemptId?: string; [key: string]: unknown },
    input: Omit<ExecutorTicketSubmitPayload, 'actor'> & { clientRequestId?: string },
  ): Ticket {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      const jobView = this.get(originSessionId, jobId);
      if (hasInflightExecutorCompanionTurn(jobView, input.stepId)) {
        throw new TicketError('执行者会话仍在运行，请等本轮结束后再提交任务单', 'conflict');
      }
      const tickets = state.tickets ??= {};
      const existingTicket = tickets[jobId];
      if (!existingTicket) throw new TicketError('这个任务还没有任务单');
      if (input.clientRequestId) {
        const replay = findTicketSubmitReplay(
          state.ticketSubmitRequests, jobId, input.stepId, input.round, input.clientRequestId,
        );
        if (replay && replay.round === input.round) return clone(existingTicket);
      }
      const ticket = clone(existingTicket);
      const { changes, created } = applyExecutorTicketSubmit(ticket, { ...input, actor: 'executor' });
      if (input.clientRequestId) {
        const submission = ticket.submissions?.at(-1);
        if (submission) {
          const key = ticketSubmitIdempotencyKey(jobId, input.stepId, input.round, input.clientRequestId);
          const requests = state.ticketSubmitRequests ??= {};
          requests[key] ??= {
            jobId,
            stepKey: input.stepId ?? '_',
            round: input.round,
            submissionId: submission.submissionId,
            revision: submission.revision,
            digest: submission.digest,
          };
        }
      }
      tickets[jobId] = ticket;
      for (const change of changes) this.event(state, job, caller.attemptId, change.type, { ...change.data, ...caller });
      if (input.stepId && created && job.steps?.length) {
        const step = job.steps.find(item => item.stepId === input.stepId);
        if (stepNeedsStaleCandidateInvalidation(step)) {
          const timestamp = now();
          const transitionOptions = this.stepTransitionOptions(state, job, input.stepId);
          const result = transitionStep(job.steps, input.stepId, { type: 'stale_candidate', note: 'ticket_submit revision' }, timestamp, transitionOptions);
          job.steps = result.steps;
          this.event(state, job, caller.attemptId, result.eventType, result.eventData);
          const currentAttempt = Object.hasOwn(state.attempts, job.currentAttemptId) ? state.attempts[job.currentAttemptId] : undefined;
          const pending = currentAttempt?.executionStatus === 'input_required' || currentAttempt?.executionStatus === 'auth_required';
          job.executionStatus = foldStepsToExecutionStatus(result.steps, { hasPendingProcessRequest: pending });
        }
      }
      return ticket;
    });
  }
  changeTicket(originSessionId: string, jobId: string, operation: (ticket: Ticket | undefined) => { ticket: Ticket; changes: TicketChange[] },
    caller: { attemptId?: string; [key: string]: unknown } = {}): Ticket {
    return this.mutate(state => {
      const job = this.job(state, originSessionId, jobId), tickets = state.tickets ??= {};
      const { ticket, changes } = operation(tickets[jobId]);
      tickets[jobId] = ticket;
      for (const change of changes) this.event(state, job, caller.attemptId, change.type, { ...change.data, ...caller });
      return ticket;
    });
  }
  /**
   * Trusted adapter use only: the origin of the job whose current, unfinished attempt `attemptId` is. When the
   * host reported which session runs the attempt, the caller must be that session.
   */
  executorOrigin(jobId: string, attemptId: string, sessionId: string): string {
    const job = Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined;
    const attempt = Object.hasOwn(this.state.attempts, attemptId) ? this.state.attempts[attemptId] : undefined;
    if (!job || !attempt || attempt.jobId !== jobId || job.currentAttemptId !== attemptId) throw new TicketError('这一轮执行不是该任务的当前轮次');
    if (terminal.has(attempt.executionStatus)) throw new TicketError('这一轮执行已经结束，不能再处理任务单');
    const recorded = attempt.backendRunRef?.sessionId;
    if (recorded !== undefined && recorded !== sessionId) throw new TicketError('调用的会话不是执行这一轮的会话');
    return job.originSessionId;
  }
  /** Trusted adapter use only: the job's current attempt and the session the host reported for it, for a caller that names only the job. */
  currentAttempt(jobId: string): { attemptId: string; sessionId?: string } {
    const job = Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined;
    const attempt = job && Object.hasOwn(this.state.attempts, job.currentAttemptId) ? this.state.attempts[job.currentAttemptId] : undefined;
    if (!attempt) throw new TicketError('没有这个任务');
    return { attemptId: attempt.attemptId, ...(attempt.backendRunRef?.sessionId !== undefined ? { sessionId: attempt.backendRunRef.sessionId } : {}) };
  }
  /**
   * The origin of the job whose current attempt `attemptId` is, for a caller that only names the attempt and its
   * session. Unlike a ticket operation this accepts a finished round: handing over the result of a completed round
   * is exactly what a handoff proposal is for.
   */
  executorHandoffOrigin(jobId: string, attemptId: string, sessionId: string): string {
    const job = Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : undefined;
    const attempt = Object.hasOwn(this.state.attempts, attemptId) ? this.state.attempts[attemptId] : undefined;
    if (!job || !attempt || attempt.jobId !== jobId || job.currentAttemptId !== attemptId) throw new TicketError('这一轮执行不是该任务的当前轮次');
    const recorded = attempt.backendRunRef?.sessionId;
    if (recorded !== undefined && recorded !== sessionId) throw new TicketError('调用的会话不是执行这一轮的会话');
    return job.originSessionId;
  }
  /** Each old Task gets one legacy Job; matching context IDs never merge jobs. */
  migrateLegacy(records: LegacyLedgerRecord[]): Array<{ remote: string; taskId: string; jobId: string; attemptId: string }> {
    return this.mutate(state => records.map(record => {
      nonempty(record.originSessionId, 'originSessionId'); nonempty(record.remote, 'remote'); nonempty(record.taskId, 'taskId');
      const existing = this.peekAllAttempts(state).find(item => this.peekJob(state, item.jobId)?.originSessionId === record.originSessionId
        && item.backendRunRef?.remote === record.remote && item.backendRunRef?.taskId === record.taskId);
      if (existing) return { remote: record.remote, taskId: record.taskId, jobId: existing.jobId, attemptId: existing.attemptId };
      const timestamp = now(), jobId = randomUUID(), attemptId = randomUUID();
      const snapshot = record.targetSnapshot ?? { targetId: `host:${record.remote}`, provider: 'a2a', remote: record.remote,
        ...(record.cwd ? { cwd: record.cwd } : {}), ...(record.agentPreset ? { agentPreset: record.agentPreset } : {}) };
      safeSnapshot(snapshot);
      const executionStatus = record.executionStatus ?? 'unknown';
      if (!statuses.has(executionStatus)) throw new Error('Invalid legacy execution status');
      const attempt: LedgerAttempt = { attemptId, jobId, operation: 'legacy_import', requestDigest: '', targetId: snapshot.targetId,
        provider: 'a2a', targetSnapshot: clone(snapshot), input: null,
        backendRunRef: { remote: record.remote, taskId: record.taskId, ...(record.contextId ? { contextId: record.contextId } : {}), ...(record.sessionId ? { sessionId: record.sessionId } : {}) },
        submissionStatus: 'accepted', executionStatus, stale: record.stale ?? false, createdAt: record.createdAt ?? null,
        updatedAt: record.checkedAt ?? timestamp, ...(record.checkedAt ? { checkedAt: record.checkedAt } : {}),
        ...(record.providerState ? { providerState: record.providerState } : {}) };
      if (record.resultSummary !== undefined || record.artifactLinks?.length) attempt.result = { attemptId, resultSummary: record.resultSummary,
        artifactLinks: clone(record.artifactLinks ?? []), resultAvailable: true, observedAt: record.checkedAt ?? timestamp };
      const job: LedgerJob = { sourceId: state.sourceId, jobId, originSessionId: record.originSessionId, accessScopeRef: record.originSessionId,
        originKind: 'legacy', originRef: record.taskId, targetId: snapshot.targetId, title: record.title, currentAttemptId: attemptId,
        executionStatus, inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 0, createdAt: record.createdAt ?? null,
        updatedAt: record.checkedAt ?? timestamp, provenance: 'legacy', migratedAt: timestamp };
      state.attempts[attemptId] = attempt; state.jobs[jobId] = job;
      this.event(state, job, attemptId, 'job.migrated', { remote: record.remote, taskId: record.taskId });
      return { remote: record.remote, taskId: record.taskId, jobId, attemptId };
    }));
  }
  /**
   * Phase 1 of cold archiving: compute which terminal jobs are eligible to move cold and the exact
   * `{ jobs, attempts, events, requests }` payload for them. This is pure — it never mutates the hot state
   * and never calls `persist`, so the caller can durably write the archive file first and only then commit.
   *
   * A job goes cold when it is terminal AND its last activity — the newest of the job's `updatedAt` and its
   * current attempt's `checkedAt`/`updatedAt` — is older than the cutoff (the same "time since last activity"
   * rule the gateway applies to its wrapper jobs). `requests` are NOT a reason to stay hot: a cold job carries
   * its idempotency keys into the archive, so an old `clientRequestId` still replays from cold storage.
   * `nextSequence` stays monotonically hot. A job is kept hot when it is named by the caller's protected set,
   * has an unclosed ticket, is the source/child of a still-`proposed` handoff, or is (transitively) the parent
   * of a job that stays hot.
   */
  planColdArchive(cutoffIso: string, options: { protectedJobIds?: Iterable<string> } = {}): {
    jobs: Record<string, LedgerJob>; attempts: Record<string, LedgerAttempt>; events: LedgerEvent[]; requests: Record<string, RequestRecord>; jobIds: string[];
  } {
    const cutoffMs = Date.parse(cutoffIso);
    const protectedIds = new Set<string>(options.protectedJobIds ?? []);
    const lastActivityMs = (job: LedgerJob): number => {
      const attempt = this.state.attempts[job.currentAttemptId];
      return latestTimestampMs(job.updatedAt, attempt?.checkedAt, attempt?.updatedAt);
    };
    const eligible = (job: LedgerJob): boolean => {
      if (!terminal.has(job.executionStatus)) return false;
      if (!(lastActivityMs(job) < cutoffMs)) return false;
      if (protectedIds.has(job.jobId)) return false;
      const ticket = this.state.tickets?.[job.jobId];
      if (ticket && ticket.status !== 'closed') return false;
      if ((this.state.handoffs ?? []).some(handoff => handoff.status === 'proposed'
        && (handoff.fromJobId === job.jobId || handoff.childJobId === job.jobId))) return false;
      return true;
    };
    const coldIds = new Set(Object.values(this.state.jobs).filter(eligible).map(job => job.jobId));
    // Keep every job that a remaining (hot) job still points at (transitively) as its parent. Fixed-point
    // iteration makes the result insertion-order independent for chains like A <- B <- C where C stays hot.
    let changed = true;
    while (changed) {
      changed = false;
      for (const job of Object.values(this.state.jobs)) {
        if (job.parentJobRef && !coldIds.has(job.jobId) && coldIds.has(job.parentJobRef.jobId)) {
          coldIds.delete(job.parentJobRef.jobId); changed = true;
        }
      }
    }
    const jobs: Record<string, LedgerJob> = {}, attempts: Record<string, LedgerAttempt> = {}, events: LedgerEvent[] = [], requests: Record<string, RequestRecord> = {};
    for (const jobId of coldIds) {
      jobs[jobId] = clone(this.state.jobs[jobId]!);
      for (const [attemptId, attempt] of Object.entries(this.state.attempts)) if (attempt.jobId === jobId) attempts[attemptId] = clone(attempt);
      for (const event of this.state.events) if (event.jobId === jobId) events.push(clone(event));
    }
    // A cold job takes its idempotency keys with it, so it no longer pins anything hot (root cause: an
    // old requestKey used to keep its task hot forever) and replay still works from the archive.
    for (const [key, record] of Object.entries(this.state.requests)) if (coldIds.has(record.jobId)) requests[key] = clone(record);
    return { jobs, attempts, events, requests, jobIds: [...coldIds] };
  }
  /**
   * Phase 3 of cold archiving: once the archive file has been durably extended with `planColdArchive`'s
   * payload, drop those jobs/attempts/events/requests from the hot state. This is the only step that mutates
   * and persists the ledger, so a failed archive write can never lose a record.
   */
  commitColdArchive(jobIds: Iterable<string>): void {
    const cold = new Set(jobIds);
    if (!cold.size) return;
    this.mutate(state => {
      for (const jobId of cold) delete state.jobs[jobId];
      // S8: in backend (SQLite) mode delete each cold job's attempts through the O(attempts-of-this-job)
      // index instead of scanning the whole attempts table (`Object.entries(state.attempts)`), which over
      // the copy-on-write overlay would touch every hot attempt for a handful of cold jobs. The index is
      // kept authoritative on every backend commit, so iterating it deletes exactly the cold jobs'
      // attempts. JSON mode has no overlay (its `mutate` already clone-replaces the whole state) and does
      // not maintain this index, so it keeps the authoritative scan over the working clone.
      if (this.backend) {
        for (const jobId of cold) {
          const attemptIds = this.attemptsByJob.get(jobId);
          if (!attemptIds) continue;
          for (const attemptId of attemptIds) delete state.attempts[attemptId];
        }
      } else {
        for (const [attemptId, attempt] of Object.entries(state.attempts)) if (cold.has(attempt.jobId)) delete state.attempts[attemptId];
      }
      if (state.events.length) state.events = state.events.filter(event => !cold.has(event.jobId));
      for (const [key, record] of Object.entries(state.requests)) if (cold.has(record.jobId)) delete state.requests[key];
    });
  }
  /**
   * SQLite mode: drop already-archived records from hot memory after `SqliteGatewayStorage.archiveColdBatch`
   * has durably moved their rows to the cold partition in one transaction. This is memory-only — it never
   * re-persists (the rows are already cold), so it cannot resurrect or duplicate the cold copies.
   */
  discardHotRecords(jobIds: Iterable<string>): void {
    const cold = new Set(jobIds);
    if (!cold.size) return;
    for (const jobId of cold) delete this.state.jobs[jobId];
    for (const [attemptId, attempt] of Object.entries(this.state.attempts)) {
      if (cold.has(attempt.jobId)) { delete this.state.attempts[attemptId]; this.unindexAttempt(attempt.jobId, attemptId); }
    }
    if (this.state.events.length) this.state.events = this.state.events.filter(event => !cold.has(event.jobId));
    for (const [key, record] of Object.entries(this.state.requests)) if (cold.has(record.jobId)) delete this.state.requests[key];
  }
  /**
   * SQLite mode: load records that {@link LedgerBackend.rehydrateJob} already moved back to hot inside the
   * caller's restore transaction into hot memory, without re-persisting (the rows are already hot). The
   * per-job `attemptsByJob` index is kept authoritative by indexing every restored attempt exactly once;
   * events are de-duplicated by `eventId` against the hot event stream, mirroring `rehydrateInto`.
   */
  applyRehydratedRecords(items: Iterable<{ job: LedgerJob; attempts: LedgerAttempt[]; events: LedgerEvent[] }>): void {
    for (const { job, attempts, events } of items) {
      this.state.jobs[job.jobId] = clone(job);
      for (const attempt of attempts) {
        if (Object.hasOwn(this.state.attempts, attempt.attemptId)) continue;
        this.state.attempts[attempt.attemptId] = clone(attempt);
        this.indexAttempt(attempt.jobId, attempt.attemptId);
      }
      if (events.length) {
        const seen = new Set(this.state.events.map(event => event.eventId));
        for (const event of events) {
          if (seen.has(event.eventId)) continue;
          this.state.events.push(clone(event));
          seen.add(event.eventId);
        }
      }
    }
  }
  /**
   * Record a lightweight explicit submission (`task_submit`) on the current unfinished attempt,
   * requiring NO pre-opened `Ticket`. Idempotent on `clientRequestId` within the attempt.
   */
  recordExplicitSubmit(
    originSessionId: string,
    jobId: string,
    caller: { attemptId: string; sessionId?: string; via?: 'dsh' | 'mcp' | 'cli'; [key: string]: unknown },
    payload: { summary: string; status: ExplicitSubmitStatus; artifacts?: string[]; clientRequestId?: string },
  ): { submission: ExplicitSubmissionRecord; replayed: boolean } {
    let result!: { submission: ExplicitSubmissionRecord; replayed: boolean };
    this.mutate(state => {
      const job = this.job(state, originSessionId, jobId);
      const attempt = Object.hasOwn(state.attempts, caller.attemptId) ? state.attempts[caller.attemptId] : undefined;
      if (!attempt || attempt.jobId !== jobId || job.currentAttemptId !== caller.attemptId) {
        throw new TicketError('这一轮执行不是该任务的当前轮次');
      }
      if (terminal.has(attempt.executionStatus)) {
        throw new TicketError('这一轮执行已经结束，不能再调用 task_submit');
      }
      if (payload.clientRequestId && attempt.explicitSubmission?.clientRequestId === payload.clientRequestId) {
        result = { submission: clone(attempt.explicitSubmission), replayed: true };
        return;
      }
      const submission: ExplicitSubmissionRecord = {
        submissionId: randomUUID(),
        status: payload.status,
        summary: payload.summary.trim(),
        ...(payload.artifacts?.length ? { artifacts: [...payload.artifacts] } : {}),
        ...(payload.clientRequestId ? { clientRequestId: payload.clientRequestId } : {}),
        submittedAt: now(),
        ...(caller.via ? { via: caller.via } : {}),
        ...(attempt.stepId ?? job.currentStepId ? { stepId: attempt.stepId ?? job.currentStepId } : {}),
      };
      attempt.explicitSubmission = submission;
      attempt.updatedAt = submission.submittedAt;
      this.event(state, job, attempt.attemptId, 'execution.explicit_submitted', {
        ...submission,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
      });
      result = { submission: clone(submission), replayed: false };
    });
    return result;
  }
  /** Persist durable completion-policy counters, waiting anchor, and factual attribution on one attempt. */
  recordCompletionPolicyState(
    attemptId: string,
    patch: {
      completionPolicyNudges?: number;
      completionPolicyRetries?: number;
      backgroundWaitSince?: string | null;
      completionAttribution?: TurnCompletionAttribution;
      completionPolicyDispatched?: 'nudge' | 'retry';
    },
  ): void {
    this.mutate(state => {
      const attempt = Object.hasOwn(state.attempts, attemptId) ? state.attempts[attemptId] : undefined;
      if (!attempt) return;
      if (patch.completionPolicyNudges !== undefined) attempt.completionPolicyNudges = patch.completionPolicyNudges;
      if (patch.completionPolicyRetries !== undefined) attempt.completionPolicyRetries = patch.completionPolicyRetries;
      if (patch.backgroundWaitSince === null) delete attempt.backgroundWaitSince;
      else if (patch.backgroundWaitSince !== undefined) attempt.backgroundWaitSince = patch.backgroundWaitSince;
      if (patch.completionAttribution !== undefined) attempt.completionAttribution = patch.completionAttribution;
      if (patch.completionPolicyDispatched !== undefined) attempt.completionPolicyDispatched = patch.completionPolicyDispatched;
      attempt.updatedAt = now();
    });
  }
  /** True when any non-terminal job in the same origin names `parentJobId` as its parent. */
  hasActiveChildJobs(originSessionId: string, parentJobId: string): boolean {
    const state = this.readonlyState();
    for (const job of Object.values(state.jobs)) {
      if (job.originSessionId !== originSessionId) continue;
      if (job.parentJobRef?.jobId !== parentJobId) continue;
      if (!terminal.has(job.executionStatus)) return true;
    }
    return false;
  }
}
