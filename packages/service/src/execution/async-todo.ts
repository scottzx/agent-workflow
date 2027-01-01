/**
 * Async Goal & Progressive Todo v1 — the session-level Todo contract (PR-A).
 *
 * A Todo is the **plan**, never a second execution state machine. This module owns the pure domain
 * types, the Zod input contracts, the deterministic contract digest, the dependency-graph validation
 * and the four-state projection; `ledger.ts` owns durability, CAS and Job binding. The design doc is
 * `docs/design/async-goal-and-progressive-todo-20261210.md` (§3.2, §3.3, §3.5, §3.6, §5.5, §7.2).
 *
 * Non-negotiable invariants encoded here:
 *   - `TodoLifecycle` (`active | parked_waiting | blocked_human | terminal`) is a **read-only
 *     projection of facts** (dependencies, bound Job/Step state, pending human facts, final
 *     acceptance). Nothing in the execution path may read it to decide a gate, an unlock or a
 *     dispatch — `projectTodoLifecycle()` is pure and returns a value; it never writes.
 *   - `humanGate` is always normalized to an **explicit boolean** (`gates.humanGate ?? (advancePolicy
 *     === 'person')`). Downstream step compilers must never rely on an omitted value, because both
 *     `normalizeGates()` in `step-orchestration.ts` and the workflow compiler default to `true`.
 *   - `advancePolicy` governs horizontal dispatch and whole-contract acceptance only; it is
 *     orthogonal to vertical Step release.
 *   - `/^todo-[0-9]+$/` is a **gateway-owned namespace**: a caller may never invent such an id for a
 *     NEW todo (400). Updating or deleting an already-issued `todo-<seq>` stays allowed, so the
 *     reservation lives in the ledger create path, not in a global schema refine.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  BusinessAcceptance, ExecutionStatus, LedgerActor, LedgerAttempt, LedgerJob, SubmissionStatus,
} from './ledger.js';
import { projectExecutionFields, type ExecutionProjectionHints } from './execution-projection.js';
import type { StepGatesConfig, StepStatus, StepSubmitMode } from './step-orchestration.js';
import { completionPolicyPatchSchema, type CompletionPolicyPatch } from './completion-policy.js';

/** A single origin board may hold this many non-tombstone todos (active/parked/blocked/terminal). */
export const MAX_NON_TOMBSTONE_TODOS = 200;
/** Soft-delete tombstones kept per origin; beyond this the earliest `deletedAt` is evicted first. */
export const MAX_TOMBSTONES = 100;
/** `on_wave_all` settlement keys kept per origin; beyond this the earliest settlement is evicted first. */
export const MAX_WAVE_SETTLEMENTS = 200;
/**
 * Per-task nudge dedupe keys kept per origin; beyond this the earliest reminder is evicted first.
 * They are persisted on the board and survive every quiet-epoch reset, so a task STATE is nudged once.
 */
export const MAX_NUDGE_DEDUPE_KEYS = 500;
/** The gateway-issued id namespace (`todo-<seq>`); never valid for a caller-supplied NEW todo. */
export const RESERVED_SYSTEM_TODO_ID_RE = /^todo-[0-9]+$/;

/**
 * The reserved pseudo-`jobId` that owns one origin's Todo-board events. It is never a real Job, so
 * every consumer that iterates `jobs` must ignore it: the ledger only uses it to give board events a
 * stable audit owner, exactly like `case:<caseId>` does for case events.
 */
export const ASYNC_TODO_EVENT_JOB_PREFIX = 'async-todo:';
export const asyncTodoBoardJobId = (originSessionId: string): string => `${ASYNC_TODO_EVENT_JOB_PREFIX}${originSessionId}`;

/** A rejected Todo operation. `code` is the failure class the RPC layer maps to 400/404/409/413. */
export class AsyncTodoError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'not_found' | 'limit', message: string) {
    super(message);
    this.name = 'AsyncTodoError';
  }
}

const id = z.string().trim().min(1).max(512);
const shortText = (max: number) => z.string().trim().min(1).max(max);

/** Minimum meaningful code-point length for a sub-task Todo goal (tier-1 explicit goal check). */
export const TODO_GOAL_MIN_CODEPOINTS = 8;
const PLACEHOLDER_GOAL_RE = /^(todo|tbd|n\/a|none|pending|test|待定|无|测试|待补充|\.+|-+)$/i;

/**
 * Explicit sub-task goal check (tier 1):
 * - required string, non-empty after trim
 * - not a placeholder token (`TODO`, `TBD`, `无`, `待定`, etc.)
 * - at least `minCodePoints` (default 8) Unicode code points
 */
export function validateTodoGoal(
  goal: unknown,
  minCodePoints = TODO_GOAL_MIN_CODEPOINTS,
): { ok: true; goal: string } | { ok: false; message: string } {
  if (typeof goal !== 'string') {
    return { ok: false, message: '子任务 goal 必填且必须是字符串' };
  }
  const trimmed = goal.trim();
  if (!trimmed) {
    return { ok: false, message: '子任务 goal 不能为空白' };
  }
  if (PLACEHOLDER_GOAL_RE.test(trimmed)) {
    return { ok: false, message: `子任务 goal 不能使用占位词 "${trimmed}"，请写明具体目标与交付物` };
  }
  if (Array.from(trimmed).length < minCodePoints) {
    return { ok: false, message: `子任务 goal 过短（至少 ${minCodePoints} 个字符），请明确要完成的具体目标` };
  }
  return { ok: true, goal: trimmed };
}

export const todoLifecycleSchema = z.enum([
  'active', 'parked_waiting', 'blocked_human', 'terminal',
]);
export type TodoLifecycle = z.infer<typeof todoLifecycleSchema>;

/** Isomorphic to `StepGatesConfig`; an omitted auto gate is simply unconfigured (§3.5). */
export const todoGatesSchema = z.object({
  script: z.object({
    checks: z.array(shortText(512)).max(100).optional(),
    maxBounces: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
  checklist: z.object({
    checklistRefs: z.array(shortText(4096)).max(100).optional(),
    maxRevisions: z.number().int().min(0).max(100).optional(),
  }).strict().optional(),
  rubric: z.object({
    dimensions: z.array(shortText(128)).max(64).optional(),
    enforcement: z.enum(['observe', 'block']).optional(),
    maxBounces: z.number().int().min(0).max(100).optional(),
    threshold: z.number().finite().min(0).max(1).optional(),
  }).strict().optional(),
  humanGate: z.boolean().optional(),
}).strict();
export type TodoGatesInput = z.infer<typeof todoGatesSchema>;

/**
 * Constrains horizontal dispatch and whole-contract acceptance only; it is **not** a vertical Step
 * release switch. Vertical release is decided solely by the native auto gates and
 * `StepGatesConfig.humanGate`.
 */
export const todoAdvancePolicySchema = z.enum([
  'coordinator', 'auto_advance', 'person',
]);
export type TodoAdvancePolicy = z.infer<typeof todoAdvancePolicySchema>;

/**
 * One field of the wake policy, before defaults. Kept separate so the *input* patch schema below can
 * stay genuinely partial: in Zod 4 `.partial()` on a defaulted field still fills the default, which
 * would make an "omitted key" indistinguishable from "reset to the default" and silently erase a
 * recorded policy on every edit.
 */
const wakePolicyFields = {
  /** Wake scope; affects notification aggregation only, never Job/Step state. */
  scope: z.enum(['on_each', 'on_wave_all', 'on_failure_only']),
  /** Attach a Snapshot to the terminal notification; the terminal notification itself always ships. */
  notifyOnTerminal: z.boolean(),
  /** Extra silent nudge for `coordinator` mode; affects the Watchdog only, never a gate. */
  nudgeWhenIdle: z.boolean(),
  /** Single quiet grace period; never shorter than one normal host turn. Default: 15 minutes. */
  quietGraceMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000),
  /** Maximum nudges inside one quiet epoch. Default: one nudge (0 opts out). */
  maxNudges: z.number().int().min(0).max(10),
};

/** The resolved (stored) wake policy: every field has a value. */
export const todoWakePolicySchema = z.object({
  scope: wakePolicyFields.scope.default('on_each'),
  notifyOnTerminal: wakePolicyFields.notifyOnTerminal.default(true),
  nudgeWhenIdle: wakePolicyFields.nudgeWhenIdle.default(true),
  quietGraceMs: wakePolicyFields.quietGraceMs.default(900_000),
  maxNudges: wakePolicyFields.maxNudges.default(1),
}).strict();
export type TodoWakePolicy = z.infer<typeof todoWakePolicySchema>;

/**
 * The *input* shape: only the keys the caller actually sent. An edit merges this over the recorded
 * policy, so omitting a key preserves it instead of resetting it.
 */
export const todoWakePolicyPatchSchema = z.object({
  scope: wakePolicyFields.scope.optional(),
  notifyOnTerminal: wakePolicyFields.notifyOnTerminal.optional(),
  nudgeWhenIdle: wakePolicyFields.nudgeWhenIdle.optional(),
  quietGraceMs: wakePolicyFields.quietGraceMs.optional(),
  maxNudges: wakePolicyFields.maxNudges.optional(),
}).strict();
export type TodoWakePolicyPatch = z.infer<typeof todoWakePolicyPatchSchema>;

export const todoAcceptanceSpecSchema = z.object({
  /** Human/coach readable definition of done; never decorative — a value or a goal-derived one. */
  criteria: z.array(shortText(2000)).min(1).max(50),
  requiredArtifacts: z.array(shortText(1024)).max(50).optional(),
  /** Default false: a human takeover may not skip configured, unpassed auto gates. */
  allowHumanOverride: z.boolean().default(false),
}).strict();
export type TodoAcceptanceSpec = z.infer<typeof todoAcceptanceSpecSchema>;

export const todoItemInputSchema = z.object({
  todoId: id.optional(),
  title: shortText(200),
  goal: shortText(4000),
  caseId: id.optional(),
  /** Optional PM Issue link (global `iss_*` or local `#N`). Deliberately excluded from `contractDigest`. */
  issueId: z.string().trim().min(1).max(128).optional(),
  dependsOn: z.array(id).max(100).default([]),
  advancePolicy: todoAdvancePolicySchema.default('coordinator'),
  submitMode: z.enum(['turn_end', 'explicit_submit', 'ticket_submit']).default('turn_end'),
  completionPolicy: completionPolicyPatchSchema.optional(),
  gates: todoGatesSchema.default({}),
  acceptance: todoAcceptanceSpecSchema.optional(),
  atomicTaskId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/).optional(),
  wakePolicy: todoWakePolicyPatchSchema.optional(),
  waveId: id.optional(),
  replacesTodoId: id.optional(),
  order: z.number().int().min(0).max(1_000_000).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.atomicTaskId && value.acceptance?.requiredArtifacts?.length) {
    ctx.addIssue({
      code: 'custom', path: ['acceptance', 'requiredArtifacts'],
      message: 'atomicTask requiredArtifacts must derive from the frozen package outputs; do not duplicate them',
    });
  }
  if (value.gates.humanGate === true && value.advancePolicy === 'auto_advance') {
    ctx.addIssue({
      code: 'custom', path: ['advancePolicy'],
      message: 'auto_advance cannot bypass an explicitly enabled humanGate; disable it or use person',
    });
  }
  if (value.gates.humanGate === false && value.advancePolicy === 'person') {
    ctx.addIssue({
      code: 'custom', path: ['gates', 'humanGate'],
      message: 'person advancePolicy requires humanGate=true; explicit false is forbidden',
    });
  }
});
export type TodoItemInput = z.infer<typeof todoItemInputSchema>;

/** The delete shape of `todo_update`: a stable id plus `delete:true`, never a goal edit. */
export const todoDeleteInputSchema = z.object({ todoId: id, delete: z.literal(true) }).strict();
export const todoUpdateItemInputSchema = z.union([todoItemInputSchema, todoDeleteInputSchema]);
export type TodoUpdateItemInput = z.infer<typeof todoUpdateItemInputSchema>;

/**
 * One item's review note. It stays on the board and never becomes a `BusinessAcceptance`: a single
 * aggregate result revision may own at most one whole-contract acceptance record.
 */
export interface TodoReviewRecord {
  reviewId: string;
  attemptId: string;
  resultRevision: string;
  resultDigest: string;
  reviewStatus: Exclude<BusinessAcceptance['reviewStatus'], 'pending'>;
  note?: string;
  recordedAt: string;
  decidedBy?: LedgerActor;
}

export interface QueueDeliveryBinding {
  /** Persisted monotonic sequence starting at 1; never inferred from an attempt count. */
  deliverySeq: number;
  /** The final-step transition key this aggregate delivery was built from. */
  transitionKey: string;
  /** The dedicated `queue_delivery` attempt; never the last step's own attempt. */
  attemptId: string;
  resultRevision: string;
  resultDigest: string;
  /** Whether the unique whole-contract `BusinessAcceptance` was already written for this revision. */
  businessAcceptanceRecorded: boolean;
}

/** The persisted Todo → Job link. `queueDelivery` is deliberately NOT persisted here. */
export interface TodoJobLink {
  jobId: string;
  /** The job of the current contract; a rework keeps the same job. */
  active: boolean;
  stepId?: string;
  boundAt: string;
  lastAttemptId?: string;
  lastExecutionStatus?: string;
}

/** Read-only view projection: `queueDelivery` is projected live from `LedgerJob.queueDelivery`. */
export interface TodoJobLinkView extends TodoJobLink {
  readonly queueDelivery?: QueueDeliveryBinding;
}

export const todoListSchema = z.object({
  lifecycle: todoLifecycleSchema.optional(),
  caseId: id.optional(),
  /** Include read-only summaries of linked PRs (default `true`, capped at the most recent 3). */
  includePrs: z.boolean().default(true),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
}).strict();
export type TodoListInput = z.infer<typeof todoListSchema>;

/** Read-only compact summary of a PR linked to a Todo item (never persisted on the Todo board). */
export interface TodoPrSummary {
  readonly prId: string;
  readonly shortRef: string;
  readonly scopeRoot: string;
  readonly revision: number;
  readonly kind: 'code' | 'artifacts' | 'report';
  readonly state: 'draft' | 'open' | 'changes_requested' | 'approved' | 'merged' | 'closed';
  readonly latestVerdict?: 'comment' | 'request_changes' | 'approve';
  readonly summary: string;
  readonly filePath: string;
  readonly updatedAt: string;
}

export interface TodoItem {
  todoId: string;
  originSessionId: string;
  title: string;
  goal: string;
  caseId?: string;
  /** Optional PM Issue link (never included in `contractDigest`). */
  issueId?: string;
  dependsOn: string[];
  waveId?: string;
  /**
   * The wave a dispatched `wakePolicy.scope='on_wave_all'` todo belongs to, frozen at dispatch (§4.2).
   * `waveId` when declared, else the normalized sorted `dependsOn` layer key. Never re-derived later:
   * an edit may not move a running todo into another wave.
   */
  waveKey?: string;
  replacesTodoId?: string;
  advancePolicy: TodoAdvancePolicy;
  submitMode: StepSubmitMode;
  completionPolicy?: CompletionPolicyPatch;
  /** Already normalized (an explicit boolean `humanGate`), not a Todo-only gate dialect. */
  gates: StepGatesConfig;
  acceptance: TodoAcceptanceSpec;
  atomicTaskId?: string;
  /** Frozen once dispatched; an un-dispatched edit only bumps the revisions. */
  contractRevision: number;
  contractDigest: string;
  lifecycle: TodoLifecycle;
  terminalReason?: 'accepted' | 'canceled' | 'failed' | 'superseded';
  jobs: TodoJobLink[];
  /** Per-item verdicts live here; never one `BusinessAcceptance` per item. */
  reviews: TodoReviewRecord[];
  order: number;
  wakePolicy: TodoWakePolicy;
  todoRevision: number;
  createdAt: string;
  updatedAt: string;
  terminalAt?: string;
}

/** The read view of one todo: links projected as {@link TodoJobLinkView}, board bytes untouched. */
export interface TodoItemView extends Omit<TodoItem, 'jobs'> {
  jobs: TodoJobLinkView[];
  readonly prs?: readonly TodoPrSummary[];
}

export interface AsyncTodoBoard {
  schemaVersion: 1;
  originSessionId: string;
  boardRevision: number;
  items: Record<string, TodoItem>;
  orderCounter: number;
  /** O(1) monotonic id sequence; a system-issued `todo-<seq>` is never revived by a tombstone sweep. */
  todoIdSeq: number;
  /** Soft-delete tombstones, capped at {@link MAX_TOMBSTONES} (earliest `deletedAt` evicted first). */
  tombstones?: Record<string, { todoId: string; deletedAt: string }>;
  /** The Watchdog's durable quiet epoch and circuit state; never held only in process memory. */
  watchdog: AsyncTodoWatchdogState;
  /**
   * Session-level idle heartbeat (opt-in and independent from {@link watchdog}). Absent on every board
   * that never opted in, which is the disabled default. A heartbeat is a gateway idle tick, never a
   * business todo: it never adds an `items` row.
   */
  heartbeat?: AsyncTodoHeartbeat;
  /**
   * `on_wave_all` settlements already woken, keyed by {@link todoWaveDedupeKey} → `settledAt`. A board
   * never re-wakes the same terminal set, while a member reaching a new terminal status produces a new
   * key and therefore a new wake (§4.2). Bounded to {@link MAX_WAVE_SETTLEMENTS} (earliest first).
   */
  waveSettlements?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

/**
 * The persisted Watchdog state of one board (§4.4). Everything here survives a restart, because the
 * circuit breaker is a promise to the reader: `maxNudges` is never reset by a process that merely
 * started again. `boardRevision`/`updatedAt` are deliberately NOT part of it — a nudge must not move
 * the quiet clock, or the Watchdog would silence itself forever by refreshing the very time it reads.
 */
export interface AsyncTodoWatchdogState {
  /** Advanced by REAL business activity only (todo write/delete/dispatch/review, bound Job status). */
  epoch: number;
  /**
   * The last REAL business activity (Job status/result, todo write, review). ONE of the quiet anchors:
   * the gate uses `max(board.updatedAt, quietSince, lastOwnerWakeAt)` so a completion resets the wait
   * even when the board's own `updatedAt` was not moved. A nudge NEVER writes it.
   */
  quietSince?: string;
  lastNudgeAt?: string;
  /**
   * When the gateway last woke the owner with a terminal/owner notice. It is a quiet anchor too:
   * the owner has just been woken, so a quiet nudge must wait a FULL quietGraceMs after that wake.
   */
  lastOwnerWakeAt?: string;
  nudgesInEpoch: number;
  lastSignature?: string;
  /**
   * Composite key `${epoch}:${nudgeIndex}` → the version, time, byte digest AND `messageId` frozen at
   * claim time. The `messageId` is what makes a crash between the claim and the enqueue healable: the
   * next scan recognises an un-delivered slot and re-sends exactly those bytes instead of burning the
   * budget (§4.4, Round 2 CR S1). Boards written before that field simply have no replayable slot.
   */
  nudgeSlots: Record<string, { boardRevision: number; generatedAt: string; textSha256: string; messageId?: string }>;
  /**
   * Persistent per-task nudge dedupe: `todoNudgeDedupeKey(todoId, jobId, resultRevision, resultDigest,
   * readiness)` → the `generatedAt` of the nudge that covered it. NOT cleared by a quiet-epoch reset
   * (only `epoch` counters/slots are): a task STATE is reminded at most once across epochs and
   * restarts. Bounded to {@link MAX_NUDGE_DEDUPE_KEYS}.
   */
  nudgeDedupe?: Record<string, string>;
  /** A same-slot content conflict opened the breaker: no further nudge until a NEW epoch begins. */
  circuitOpen?: boolean;
}

// -------------------------------------------------------------------------------------------------
// Session-level idle heartbeat (opt-in). It lives on the SAME board blob but is deliberately SEPARATE
// from `watchdog`: a heartbeat never consumes `nudgesInEpoch`/`lastNudgeAt`, and a todo nudge never
// consumes the heartbeat budget. It is the gateway's idle "are you still there?" tick, not a business
// todo — no `items` row is ever created for it, and no `boardRevision`/`updatedAt`/SSE event is moved.
// -------------------------------------------------------------------------------------------------

/** 15 minutes — the same anchor as a todo quiet epoch, used when a heartbeat omits the field. */
export const HEARTBEAT_DEFAULT_QUIET_GRACE_MS = 900_000;
/** One idle heartbeat per window by default. */
export const HEARTBEAT_DEFAULT_MAX_NUDGES = 1;
/** Cadence/window length; when it elapses the budget window advances. Defaults to the quiet grace. */
export const HEARTBEAT_DEFAULT_INTERVAL_MS = 900_000;
/** Minimum meaningful quiet/cadence duration: never shorter than one normal host turn. */
export const HEARTBEAT_MIN_MS = 30_000;
export const HEARTBEAT_MAX_MS = 24 * 60 * 60 * 1000;
export const HEARTBEAT_MAX_NUDGES_LIMIT = 10;
/** Persistent heartbeat dedupe keys; beyond this the earliest `generatedAt` is evicted first. */
export const MAX_HEARTBEAT_DEDUPE_KEYS = 200;

const heartbeatMs = z.number().int().min(HEARTBEAT_MIN_MS).max(HEARTBEAT_MAX_MS);

/** The opt-in heartbeat configuration. `enabled` is explicit; an absent config means OFF. */
export const heartbeatConfigSchema = z.object({
  enabled: z.boolean(),
  quietGraceMs: heartbeatMs.optional(),
  maxNudges: z.number().int().min(0).max(HEARTBEAT_MAX_NUDGES_LIMIT).optional(),
  intervalMs: heartbeatMs.optional(),
}).strict();
export type AsyncTodoHeartbeatConfig = z.infer<typeof heartbeatConfigSchema>;

/** The RESOLVED config: every optional field has a concrete value. */
export interface ResolvedHeartbeatConfig {
  enabled: boolean;
  quietGraceMs: number;
  maxNudges: number;
  intervalMs: number;
}

/**
 * Durable, independent heartbeat state/budget. It shares NO field with {@link AsyncTodoWatchdogState}:
 * the only coupling is a READ of `watchdog.lastOwnerWakeAt` for owner cooldown.
 */
export interface AsyncTodoHeartbeatState {
  /** Start of the current budget window; also the base of the first idle-quiet wait. */
  windowStart: string;
  /** Last heartbeat nudge; together with `windowStart` it anchors the quiet/cadence gate. */
  lastNudgeAt?: string;
  /** Nudges spent in the current window; reset only by a new window or a fresh configuration. */
  nudgesInWindow: number;
  /** Dedupe key → the `generatedAt` of the heartbeat that covered it. Survives window resets. */
  nudgeDedupe?: Record<string, string>;
  /** A content/messageId conflict opened the breaker; no heartbeat until the window advances. */
  circuitOpen?: boolean;
}

/** The board's heartbeat envelope. Both fields are optional, so old boards keep their exact bytes. */
export interface AsyncTodoHeartbeat {
  config: AsyncTodoHeartbeatConfig;
  state?: AsyncTodoHeartbeatState;
}

/** Read-only view returned to the gateway: resolved config plus a clone of the current state. */
export interface AsyncTodoHeartbeatView {
  config: ResolvedHeartbeatConfig;
  state?: AsyncTodoHeartbeatState;
}

export interface TodoSnapshotItem {
  todoId: string;
  title: string;
  goalPreview: string;
  lifecycle: TodoLifecycle;
  advancePolicy: TodoAdvancePolicy;
  readiness: 'waiting_dependency' | 'dispatchable' | 'awaiting_acceptance' | 'human' | 'done';
  jobId?: string;
  executionStatus?: string;
  currentStepId?: string;
  stepIndex?: number;
  stepTotal?: number;
  dependsOn: string[];
}

export interface TodoSnapshot {
  schemaVersion: 1;
  originSessionId: string;
  boardRevision: number;
  generatedAt: string;
  truncated: boolean;
  omittedCount: number;
  totals: Record<TodoLifecycle, number>;
  items: TodoSnapshotItem[];
}

/**
 * The facts one bound Job contributes to the projection. A lookup returns `undefined` for a job that
 * is no longer readable (archived terminal facts), which is treated as finished.
 */
export interface TodoJobFacts {
  jobId: string;
  executionStatus: ExecutionStatus;
  submissionStatus?: SubmissionStatus;
  unresolvedAttemptIds?: string[];
  awaitingOptions?: true;
  currentStepId?: string;
  steps?: ReadonlyArray<{ stepId: string; status: StepStatus }>;
  /** Present only for a vertical queue aggregate delivery; projected live, never persisted on the board. */
  queueDelivery?: QueueDeliveryBinding;
  /**
   * The CURRENT result identity of this Job: the aggregate queue delivery's revision/digest when it
   * exists, otherwise the current attempt's result. Used only by the Watchdog's per-task nudge dedupe
   * key; absent when the round has not produced a result yet.
   */
  resultRevision?: string;
  resultDigest?: string;
}
export type TodoJobLookup = (jobId: string) => TodoJobFacts | undefined;

/**
 * Build the facts a projection needs from a real ledger job (no clone, no write).
 *
 * The optional `result` is the current attempt's result; callers that only have the Job (the pre-P0
 * call sites) simply omit it, and the result identity stays unknown rather than fabricated.
 */
export function todoJobFactsOf(
  job: Pick<LedgerJob, 'jobId' | 'executionStatus' | 'currentStepId' | 'steps' | 'queueDelivery' | 'unresolvedAttemptIds'>,
  result?: { resultRevision?: string; resultDigest?: string },
  currentAttempt?: Pick<LedgerAttempt, 'submissionStatus' | 'executionStatus' | 'backendRunRef'>,
  projectionHints?: ExecutionProjectionHints,
): TodoJobFacts {
  const queueDelivery = job.queueDelivery;
  const resultRevision = queueDelivery?.resultRevision ?? result?.resultRevision;
  const resultDigest = queueDelivery?.resultDigest ?? result?.resultDigest;
  const projected = currentAttempt
    ? projectExecutionFields(
      { jobId: job.jobId, executionStatus: job.executionStatus, unresolvedAttemptIds: job.unresolvedAttemptIds ?? [] },
      currentAttempt as LedgerAttempt,
      projectionHints,
    )
    : undefined;
  return {
    jobId: job.jobId,
    executionStatus: job.executionStatus,
    ...(projected?.submissionStatus !== undefined ? { submissionStatus: projected.submissionStatus } : {}),
    ...(projected?.unresolvedAttemptIds !== undefined ? { unresolvedAttemptIds: projected.unresolvedAttemptIds } : {}),
    ...(projected?.awaitingOptions ? { awaitingOptions: true as const } : {}),
    ...(job.currentStepId !== undefined ? { currentStepId: job.currentStepId } : {}),
    ...(job.steps?.length ? { steps: job.steps.map(step => ({ stepId: step.stepId, status: step.status })) } : {}),
    ...(queueDelivery !== undefined ? { queueDelivery } : {}),
    ...(resultRevision !== undefined ? { resultRevision } : {}),
    ...(resultDigest !== undefined ? { resultDigest } : {}),
  };
}

/**
 * Normalize gates to an explicit boolean `humanGate` (§3.5): the default is `false`, a `person`
 * advance policy fills `true`, and an explicit value always wins. Callers must never rely on the
 * omitted-value defaults in `normalizeGates()` / the workflow compiler, which resolve to `true`.
 */
export function normalizeTodoGates(gates: TodoGatesInput | undefined, advancePolicy: TodoAdvancePolicy): StepGatesConfig {
  const source = gates ?? {};
  const normalized: StepGatesConfig = { humanGate: source.humanGate ?? advancePolicy === 'person' };
  if (source.script !== undefined) normalized.script = { ...source.script };
  if (source.checklist !== undefined) normalized.checklist = { ...source.checklist };
  if (source.rubric !== undefined) normalized.rubric = { ...source.rubric };
  return normalized;
}

/** Everything that freezes when a todo is dispatched; a change afterwards is a new contract. */
export interface TodoContractFields {
  todoId: string;
  originSessionId: string;
  title: string;
  goal: string;
  caseId?: string;
  dependsOn: readonly string[];
  advancePolicy: TodoAdvancePolicy;
  submitMode: StepSubmitMode;
  completionPolicy?: CompletionPolicyPatch;
  gates: StepGatesConfig;
  acceptance: TodoAcceptanceSpec;
  atomicTaskId?: string;
}

/**
 * The canonical digest of a frozen contract. Deterministic key order and explicit `null` for absent
 * optionals, so re-sending the same contract always reproduces the same digest (and therefore never
 * looks like an edit). Revisions and timestamps are deliberately excluded: they are CAS counters,
 * not contract content.
 */
export function computeTodoContractDigest(fields: TodoContractFields): string {
  const gates = fields.gates;
  const body = {
    todoId: fields.todoId,
    originSessionId: fields.originSessionId,
    title: fields.title,
    goal: fields.goal,
    caseId: fields.caseId ?? null,
    dependsOn: [...fields.dependsOn],
    advancePolicy: fields.advancePolicy,
    submitMode: fields.submitMode,
    ...(fields.completionPolicy ? { completionPolicy: fields.completionPolicy } : {}),
    gates: {
      script: gates.script ? { checks: gates.script.checks ?? null, maxBounces: gates.script.maxBounces ?? null } : null,
      checklist: gates.checklist ? { checklistRefs: gates.checklist.checklistRefs ?? null, maxRevisions: gates.checklist.maxRevisions ?? null } : null,
      rubric: gates.rubric
        ? {
          dimensions: gates.rubric.dimensions ?? null,
          enforcement: gates.rubric.enforcement ?? null,
          maxBounces: gates.rubric.maxBounces ?? null,
          threshold: gates.rubric.threshold ?? null,
        }
        : null,
      humanGate: gates.humanGate,
    },
    acceptance: {
      criteria: [...fields.acceptance.criteria],
      requiredArtifacts: fields.acceptance.requiredArtifacts ?? null,
      allowHumanOverride: fields.acceptance.allowHumanOverride === true,
    },
    atomicTaskId: fields.atomicTaskId ?? null,
  };
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/**
 * Reject a self dependency, an unknown dependency and any cycle. Pure and total: it throws an
 * {@link AsyncTodoError} classified `invalid` (400) and never mutates the board.
 */
export function assertTodoDependencyGraph(items: Record<string, TodoItem>): void {
  for (const todo of Object.values(items)) {
    for (const dependency of todo.dependsOn) {
      if (dependency === todo.todoId) throw new AsyncTodoError('invalid', `Todo ${todo.todoId} cannot depend on itself`);
      if (!Object.hasOwn(items, dependency)) throw new AsyncTodoError('invalid', `Todo ${todo.todoId} depends on unknown todo ${dependency}`);
    }
  }
  const marks = new Map<string, 1 | 2>();
  const visit = (todoId: string, path: string[]): void => {
    const mark = marks.get(todoId);
    if (mark === 2) return;
    if (mark === 1) throw new AsyncTodoError('invalid', `Todo dependency cycle: ${[...path, todoId].join(' -> ')}`);
    const todo = items[todoId];
    if (!todo) return;
    marks.set(todoId, 1);
    for (const dependency of todo.dependsOn) visit(dependency, [...path, todoId]);
    marks.set(todoId, 2);
  };
  for (const todoId of Object.keys(items)) visit(todoId, []);
}

/** The latest recorded verdict for one item, if any. */
export function latestReviewStatus(todo: Pick<TodoItem, 'reviews'>): TodoReviewRecord['reviewStatus'] | undefined {
  return todo.reviews[todo.reviews.length - 1]?.reviewStatus;
}

const UNFINISHED_JOB_STATUSES = new Set<ExecutionStatus>(['not_started', 'submitted', 'working', 'input_required', 'auth_required', 'unknown']);
const HUMAN_BLOCKING_STEP_STATUSES = new Set<StepStatus>(['awaiting_approval', 'blocked']);

const jobIsFinished = (facts: TodoJobFacts | undefined): boolean => facts === undefined || !UNFINISHED_JOB_STATUSES.has(facts.executionStatus);
/** Public form of the "is this Job still running?" rule, so read-side projections share ONE definition. */
export const todoJobIsFinished = jobIsFinished;

/** True when a step of this job is waiting on a person (approval or a blocked step). */
function hasHumanBlockingStep(facts: TodoJobFacts): boolean {
  if (!facts.steps?.length) return false;
  const current = facts.currentStepId ? facts.steps.find(step => step.stepId === facts.currentStepId) : undefined;
  if (current && HUMAN_BLOCKING_STEP_STATUSES.has(current.status)) return true;
  return facts.steps.some(step => HUMAN_BLOCKING_STEP_STATUSES.has(step.status));
}

/** A dependency is satisfied only by an accepted terminal contract (§4.1). */
function dependencyAccepted(board: AsyncTodoBoard, todo: TodoItem): boolean {
  return todo.dependsOn.every(dependencyId => {
    const dependency = board.items[dependencyId];
    return dependency !== undefined && dependency.terminalReason === 'accepted';
  });
}

/**
 * The four-state projection (§3.3). Pure by construction: it reads the todo, the board and a Job fact
 * lookup, and returns a lifecycle value. Precedence, in the documented order:
 *
 *   1. `blocked_human` for a pending process request or a human-blocked Step;
 *   2. `active` while ANY bound Job is unfinished — §3.3 rule 2 is absolute: a todo with a live bound
 *      Job can never be reported `terminal`, even if a stale `terminalReason`/`terminalAt` or an old
 *      accepted review is still on the record (those facts describe the past, not the running contract);
 *   3. `terminal` for an explicit terminal fact, or once the contract's latest verdict is `accepted`
 *      with no bound Job unfinished;
 *   4. `blocked_human` for a `person` contract whose finished Job waits on the person's decision;
 *   5. `parked_waiting` while a dependency is not accepted yet;
 *   6. `active` — awaiting acceptance, or dispatchable (deps satisfied).
 *
 * It must never be fed back into dispatch or gating: it is a display projection over facts.
 */
export function projectTodoLifecycle(todo: TodoItem, board: AsyncTodoBoard, jobLookup: TodoJobLookup): TodoLifecycle {
  const factsList = todo.jobs
    .filter(link => link.active)
    .map(link => jobLookup(link.jobId))
    .filter((facts): facts is TodoJobFacts => facts !== undefined);
  if (factsList.some(facts => facts.executionStatus === 'input_required' || facts.executionStatus === 'auth_required')) return 'blocked_human';
  if (factsList.some(hasHumanBlockingStep)) return 'blocked_human';
  // A live bound Job outranks every terminal-looking fact: the contract demonstrably is not over yet.
  if (factsList.some(facts => !jobIsFinished(facts))) return 'active';
  // A vertical queue item's per-item review is NOT the whole-contract final acceptance: until the
  // aggregate delivery's unique `BusinessAcceptance` is recorded, an accepted item is still awaiting
  // the contract exit (and a `person` item is explicitly `blocked_human`).
  const pendingWholeAcceptance = factsList.some(facts => facts.queueDelivery !== undefined && !facts.queueDelivery.businessAcceptanceRecorded);
  if (todo.terminalReason !== undefined || todo.terminalAt !== undefined) return 'terminal';
  if (latestReviewStatus(todo) === 'accepted' && !pendingWholeAcceptance) return 'terminal';
  if (todo.advancePolicy === 'person' && factsList.length > 0) return 'blocked_human';
  if (!dependencyAccepted(board, todo)) return 'parked_waiting';
  return 'active';
}

// -------------------------------------------------------------------------------------------------
// PR-B shared constants and pure helpers (the vertical queue compiler / ledger / gateway all need the
// EXACT same spellings; duplicating them is how a forged or drifting contract gets in).
// -------------------------------------------------------------------------------------------------

/** The internal reserved script-check id that bridges one step to its frozen atomic task gate. */
export const ATOMIC_TASK_SCRIPT_CHECK_PREFIX = '$atomicTask:';
/** `$atomicTask:<atomicTaskId>` — never a caller-supplied check id. */
export const atomicTaskScriptCheckId = (atomicTaskId: string): string => `${ATOMIC_TASK_SCRIPT_CHECK_PREFIX}${atomicTaskId}`;
/** The atomic task id behind a reserved script check, or `undefined` for an ordinary check. */
export const atomicTaskIdOfScriptCheck = (check: string): string | undefined =>
  check.startsWith(ATOMIC_TASK_SCRIPT_CHECK_PREFIX) ? check.slice(ATOMIC_TASK_SCRIPT_CHECK_PREFIX.length) || undefined : undefined;

/** Vertical queue step ids: `todo-<todoId>`, hashed only when the id would exceed the step-id limit. */
export const TODO_STEP_ID_PREFIX = 'todo-';
export const MAX_TODO_STEP_ID_LENGTH = 128;
/**
 * The deterministic step id of one queue item. A long caller id is folded into a stable hash so the
 * id stays bounded; the same todo always compiles to the same step id.
 */
export function todoStepId(todoId: string): string {
  const direct = `${TODO_STEP_ID_PREFIX}${todoId}`;
  if (direct.length <= MAX_TODO_STEP_ID_LENGTH) return direct;
  return `${TODO_STEP_ID_PREFIX}${createHash('sha256').update(todoId).digest('hex').slice(0, 32)}`;
}

/** Is this job an Async Todo job (horizontal single todo or vertical queue)? The ONLY such marker. */
export function isAsyncTodoJob(job: Pick<LedgerJob, 'asyncTodoId' | 'asyncTodoQueueId'>): boolean {
  return Boolean(job.asyncTodoId || job.asyncTodoQueueId);
}

/** The persisted result revision of one aggregate queue delivery; monotonic per job, never `r1`. */
export const queueDeliveryResultRevision = (jobId: string, deliverySeq: number): string => `queue-${jobId}-d${deliverySeq}`;

// -------------------------------------------------------------------------------------------------
// PR-C: the wakeup frame (`TodoSnapshot`) and the text sanitizer that feeds it (§4.3).
// -------------------------------------------------------------------------------------------------

/** The WHOLE snapshot JSON must fit in this many UTF-8 bytes; it is never truncated mid-JSON. */
export const TODO_SNAPSHOT_MAX_BYTES = 12 * 1024;
/** At most this many items are ever shown; the rest become `omittedCount`. */
export const TODO_SNAPSHOT_MAX_ITEMS = 20;
export const TODO_SNAPSHOT_TITLE_CODEPOINTS = 80;
export const TODO_SNAPSHOT_GOAL_CODEPOINTS = 160;
export const TODO_SNAPSHOT_DEPENDS_ON = 8;

/** The readiness rank of the wakeup frame: `blocked_human` first, `done` last (§4.3 item 3). */
export const TODO_SNAPSHOT_READINESS_ORDER = [
  'human', 'awaiting_acceptance', 'dispatchable', 'waiting_dependency', 'done',
] as const satisfies readonly TodoSnapshotItem['readiness'][];

/**
 * The same credential classes `redactEventText()` already knew (gateway.ts), kept byte-compatible here
 * so a snapshot can never be the weaker path. Applied BEFORE every other rule.
 */
const TODO_CREDENTIAL_RE = [
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk-[A-Za-z0-9_-]{8,})/g,
  /\b(gh[pousr]_[A-Za-z0-9]{8,})/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{8,})/g,
  /\b(AKIA[0-9A-Z]{12,})/g,
  /\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
] as const;

/** `api_key=...` / `token: ...` / `password=...` — the KEY survives, the whole value is erased. */
const TODO_KEY_VALUE_SECRET_RE = new RegExp(
  String.raw`\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret|authorization|signature|sig)\b`
  // The value may itself be a `Bearer <token>` pair; erasing only the scheme word would leave the token
  // visible right after it. A bare value runs until real punctuation, so a token containing `}`/`)`/`]`
  // (a template or a JSON fragment) is erased WHOLE instead of leaving its tail visible.
  + String.raw`(\s*[:=]\s*)("[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;&]+)`,
  'gi',
);

/**
 * Absolute POSIX paths with **two or more segments** become `<path>`.
 *
 * The pattern is deliberately root-agnostic (`/Applications/...`, `/data/...`, `/srv/...` are as
 * identifying as `/Users/...`) and only matches when the slash is NOT already part of a URL or another
 * path: the lookbehind refuses a match that starts inside `https://example.com/a/b`, a protocol-relative
 * `//host/a`, or a Windows drive path. URL query/userinfo redaction runs BEFORE this rule, so the
 * remaining URL text keeps its readable host and loses only its secret values.
 */
const TODO_POSIX_PATH_RE = /(?<![A-Za-z0-9._~%:/@\\-])\/(?:[A-Za-z0-9._~@%+-]+\/)+[A-Za-z0-9._~@%+.\-]*/g;
/** Absolute Windows paths (`C:\...`, `\\server\share`) become `<path>` too. */
const TODO_WINDOWS_PATH_RE = /(?:\b[A-Za-z]:\\[^\s"'`)\]]*|\\\\[^\s"'`)\]]+)/g;
/** URL userinfo and sensitive query parameters are erased before the whole URL is kept as context. */
const TODO_URL_SECRET_QUERY = new Set(['token', 'api_key', 'apikey', 'key', 'secret', 'password', 'sig', 'signature', 'auth', 'authorization']);
const TODO_CONTROL_AND_ZERO_WIDTH_RE = /[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\ufeff]/g;

/** Erase `user:pass@` and every sensitive query value of one `scheme://userinfo@host/path?query` match. */
function redactUrlSecrets(url: string): string {
  let redacted = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1');
  redacted = redacted.replace(/([?&])([^=&#]+)=([^&#]*)/g, (match, separator: string, rawKey: string) => {
    let key = rawKey;
    try { key = decodeURIComponent(rawKey); } catch { /* keep the raw spelling when it is not decodable */ }
    return TODO_URL_SECRET_QUERY.has(key.trim().toLowerCase()) ? `${separator}${rawKey}=<redacted>` : match;
  });
  return redacted;
}

/**
 * The Todo-specific sanitizer (§4.3 item 5). It is deliberately STRONGER than `redactEventText()`:
 *
 *   1. control and zero-width/bidi characters are removed (they are never part of a real goal);
 *   2. the six credential classes are replaced;
 *   3. `api_key=`/`token=`/`password=`/`secret=`/`authorization` values are erased, the key kept;
 *   4. URL userinfo and sensitive query values are erased;
 *   5. absolute POSIX/Windows paths become `<path>` (a plan never needs to name a host directory);
 *   6. the result is collapsed to ONE line.
 *
 * It runs BEFORE any codepoint budget is applied, so a budget can never cut a secret in half and leave
 * its tail visible.
 */
export function redactTodoText(text: string): string {
  let value = text.replace(TODO_CONTROL_AND_ZERO_WIDTH_RE, ' ');
  value = redactUrlLikeSegments(value);
  // One marker for every class (`<redacted>`, like `<path>`), so the rendered frame has one vocabulary.
  value = value.replace(TODO_CREDENTIAL_RE[0], '$1<redacted>');
  for (const pattern of TODO_CREDENTIAL_RE.slice(1)) value = value.replace(pattern, '<redacted>');
  value = value.replace(TODO_KEY_VALUE_SECRET_RE, (_match, key: string, separator: string) => `${key}${separator}<redacted>`);
  value = value.replace(TODO_POSIX_PATH_RE, '<path>').replace(TODO_WINDOWS_PATH_RE, '<path>');
  return value.replace(/\s+/g, ' ').trim();
}

/** Apply {@link redactUrlSecrets} to every `scheme://...` token of a free-text string. */
function redactUrlLikeSegments(value: string): string {
  return value.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>\]]+/gi, match => redactUrlSecrets(match));
}

/** Clip a string to `max` CODE POINTS (never bytes), marking the cut with an ellipsis. */
export function clipCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return max <= 1 ? '…' : `${points.slice(0, max - 1).join('')}…`;
}

/**
 * The lifecycle a READER should use for one todo: the live projection when the todo owns a Job, the
 * stored projection otherwise.
 *
 * A Job-side write (status/result) can leave the board's cached `lifecycle` one step behind, and both the
 * REST row and the wake frame must reflect the live fact immediately (Round 2 CR M1). A todo with NO
 * Job has no such fact to lag: its stored projection was settled by a board write that already ran, and
 * re-deriving it would invent dependency/person states from an empty fact set.
 */
export function todoLiveLifecycle(todo: TodoItem, board: AsyncTodoBoard, jobLookup: TodoJobLookup): TodoLifecycle {
  return todo.jobs.length > 0 ? projectTodoLifecycle(todo, board, jobLookup) : todo.lifecycle;
}

/**
 * The readiness a snapshot shows for one todo: a projection of CURRENT facts, never a new state.
 *
 * Two corrections are deliberate (PR-D Round 2 CR M1):
 *   - the lifecycle is re-projected here from the live Job facts instead of trusting the board's cached
 *     `todo.lifecycle`. A `person` todo whose Job just finished is therefore `human`, not
 *     `awaiting_acceptance`, even when the scheduler has not rewritten the board yet — a stale cache must
 *     never turn a wait-for-person into a nudge-able wake; and
 *   - a Job that is still `not_started`/`submitted`/`working` is NEVER reported `dispatchable`: it is
 *     busy, so the honest compact-vocabulary answer is "not actionable yet" (`waiting_dependency`).
 *     `input_required`/`auth_required` already surface as `human` through the `blocked_human` lifecycle.
 *
 * The 5-value vocabulary is the wake frame's fixed contract (`formatTodoSnapshotBlock()` in
 * `notices.ts` is total over it); the richer `in_progress`/`waiting_input` distinction lives on the
 * workbench REST projection (`workbench.ts`), which is free to say more without widening this frame.
 */
export function todoSnapshotReadiness(todo: TodoItem, board: AsyncTodoBoard, jobLookup: TodoJobLookup): TodoSnapshotItem['readiness'] {
  const lifecycle = todoLiveLifecycle(todo, board, jobLookup);
  if (lifecycle === 'blocked_human') return 'human';
  if (lifecycle === 'terminal') return 'done';
  if (lifecycle === 'parked_waiting') return 'waiting_dependency';
  const activeFacts = todo.jobs
    .filter(link => link.active)
    .map(link => jobLookup(link.jobId))
    .filter((facts): facts is TodoJobFacts => facts !== undefined);
  // A bound Job still running owns this todo: an idle-nudge or a dispatch hint would both be wrong.
  if (activeFacts.some(facts => !jobIsFinished(facts))) return 'waiting_dependency';
  if (activeFacts.length > 0 && latestReviewStatus(todo) !== 'accepted') return 'awaiting_acceptance';
  if (!dependencyAccepted(board, todo)) return 'waiting_dependency';
  return 'dispatchable';
}

/**
 * Project a persisted {@link TodoItem} back into the dispatch input shape.
 *
 * Used to (re)dispatch an existing board todo through the SAME single-step compiler a fresh todo uses,
 * so an already-planned todo can never reach the host with a weaker gate contract than an inline one.
 * Every contract field is copied verbatim; the recorded (explicit boolean) `humanGate` is preserved.
 */
export function todoDispatchInputOf(todo: TodoItem): TodoItemInput {
  const gates: TodoGatesInput = {
    ...(todo.gates.script ? { script: { ...todo.gates.script } } : {}),
    ...(todo.gates.checklist ? { checklist: { ...todo.gates.checklist } } : {}),
    ...(todo.gates.rubric ? { rubric: { ...todo.gates.rubric } } : {}),
    humanGate: todo.gates.humanGate,
  };
  return {
    todoId: todo.todoId,
    title: todo.title,
    goal: todo.goal,
    ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}),
    ...(todo.issueId !== undefined ? { issueId: todo.issueId } : {}),
    dependsOn: [...todo.dependsOn],
    advancePolicy: todo.advancePolicy,
    submitMode: todo.submitMode,
    ...(todo.completionPolicy !== undefined ? { completionPolicy: { ...todo.completionPolicy } } : {}),
    gates,
    acceptance: {
      criteria: [...todo.acceptance.criteria],
      ...(todo.acceptance.requiredArtifacts ? { requiredArtifacts: [...todo.acceptance.requiredArtifacts] } : {}),
      allowHumanOverride: todo.acceptance.allowHumanOverride === true,
    },
    ...(todo.atomicTaskId !== undefined ? { atomicTaskId: todo.atomicTaskId } : {}),
    wakePolicy: { ...todo.wakePolicy },
    ...(todo.waveId !== undefined ? { waveId: todo.waveId } : {}),
    ...(todo.replacesTodoId !== undefined ? { replacesTodoId: todo.replacesTodoId } : {}),
    order: todo.order,
  };
}

export interface TodoSnapshotOptions {
  /** Consistency anchor; defaults to the board's own `updatedAt` so a replay is byte-identical. */
  generatedAt?: string;
  maxItems?: number;
  maxBytes?: number;
}

/** The exact UTF-8 size of a snapshot's JSON form; the only budget that is ever enforced. */
export function todoSnapshotBytes(snapshot: TodoSnapshot): number {
  return Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
}

/** The one job link a snapshot item describes: the active link, else the last recorded one. */
function snapshotJobFacts(todo: TodoItem, jobLookup: TodoJobLookup): { link: TodoJobLink; facts?: TodoJobFacts } | undefined {
  const link = todo.jobs.find(candidate => candidate.active) ?? todo.jobs[todo.jobs.length - 1];
  return link === undefined ? undefined : { link, ...(jobLookup(link.jobId) ? { facts: jobLookup(link.jobId)! } : {}) };
}

/**
 * Build the `TodoSnapshot` of EXACTLY one `boardRevision` (§4.3).
 *
 * Two independent budgets are applied, and both are expressed as **whole-item** trimming so the JSON
 * is never cut mid-structure:
 *   - at most `maxItems` (20) items — the rest are reported through `omittedCount`;
 *   - the whole JSON at most `maxBytes` (12KiB) UTF-8 — the lowest-priority items are dropped first.
 *
 * Ordering is `blocked_human → awaiting_acceptance → dispatchable → waiting_dependency → done`, then the
 * persisted `order`, then `updatedAt`, then `todoId` (a fully deterministic tie-break so two snapshots
 * of the same board are byte-identical). Every text field is redacted before it is clipped.
 */
export function buildTodoSnapshot(board: AsyncTodoBoard, jobLookup: TodoJobLookup, options: TodoSnapshotOptions = {}): TodoSnapshot {
  const maxItems = Math.max(1, options.maxItems ?? TODO_SNAPSHOT_MAX_ITEMS);
  const maxBytes = Math.max(1, options.maxBytes ?? TODO_SNAPSHOT_MAX_BYTES);
  const all = Object.values(board.items);
  // Every row and every total uses the SAME live lifecycle projection, so a snapshot can never report a
  // `blocked_human` todo as `active` just because the board's cached projection lagged one write behind.
  const lifecycles = new Map(all.map(todo => [todo.todoId, todoLiveLifecycle(todo, board, jobLookup)]));
  const totals: Record<TodoLifecycle, number> = { active: 0, parked_waiting: 0, blocked_human: 0, terminal: 0 };
  for (const lifecycle of lifecycles.values()) totals[lifecycle] += 1;
  const rank = new Map<string, number>(TODO_SNAPSHOT_READINESS_ORDER.map((readiness, index) => [readiness, index]));
  const ordered = all.map(todo => ({ todo, readiness: todoSnapshotReadiness(todo, board, jobLookup) }))
    .sort((a, b) => (rank.get(a.readiness)! - rank.get(b.readiness)!)
      || (a.todo.order - b.todo.order)
      || (a.todo.updatedAt < b.todo.updatedAt ? -1 : a.todo.updatedAt > b.todo.updatedAt ? 1 : 0)
      || (a.todo.todoId < b.todo.todoId ? -1 : a.todo.todoId > b.todo.todoId ? 1 : 0));
  const items: TodoSnapshotItem[] = ordered.slice(0, maxItems).map(({ todo, readiness }) => {
    const bound = snapshotJobFacts(todo, jobLookup);
    const steps = bound?.facts?.steps;
    const currentIndex = steps && steps.length
      ? steps.findIndex(step => step.stepId === bound.facts?.currentStepId) : -1;
    return {
      todoId: todo.todoId,
      title: clipCodePoints(redactTodoText(todo.title), TODO_SNAPSHOT_TITLE_CODEPOINTS),
      goalPreview: clipCodePoints(redactTodoText(todo.goal), TODO_SNAPSHOT_GOAL_CODEPOINTS),
      lifecycle: lifecycles.get(todo.todoId) ?? todo.lifecycle,
      advancePolicy: todo.advancePolicy,
      readiness,
      ...(bound ? { jobId: bound.link.jobId } : {}),
      ...(bound?.facts?.executionStatus !== undefined ? { executionStatus: bound.facts.executionStatus } : {}),
      ...(bound?.facts?.currentStepId !== undefined ? { currentStepId: bound.facts.currentStepId } : {}),
      ...(steps && steps.length && currentIndex >= 0 ? { stepIndex: currentIndex + 1, stepTotal: steps.length } : {}),
      dependsOn: todo.dependsOn.slice(0, TODO_SNAPSHOT_DEPENDS_ON).map(dependency => clipCodePoints(redactTodoText(dependency), 64)),
    };
  });
  // Trim WHOLE items until the JSON fits. The header (totals/schema version) itself is tiny, so this
  // loop always terminates: every iteration strictly shrinks the serialized body.
  for (;;) {
    const snapshot: TodoSnapshot = {
      schemaVersion: 1,
      originSessionId: board.originSessionId,
      boardRevision: board.boardRevision,
      generatedAt: options.generatedAt ?? board.updatedAt,
      truncated: items.length < all.length,
      omittedCount: all.length - items.length,
      totals,
      items,
    };
    if (todoSnapshotBytes(snapshot) <= maxBytes || items.length === 0) return snapshot;
    items.pop();
  }
}

// -------------------------------------------------------------------------------------------------
// PR-D: the Async Todo Watchdog facts and the `on_wave_all` wave contract (§4.2, §4.4, A23–A26).
//
// Everything below is PURE. `ledger.ts` owns durability (epoch/slot/settlement writes) and
// `gateway.ts` owns the reconcile phase; neither may invent a second rule here. The one invariant that
// matters most: a Watchdog nudge is derived from facts this process can observe (board, bound Jobs,
// real FIFO head), never from a fabricated host-idle probe (A25).
// -------------------------------------------------------------------------------------------------

/**
 * The frozen wave key of one dispatched `on_wave_all` todo (§4.2).
 *
 * `waveId` wins when the caller declared one; otherwise the wave is the dependency LAYER, and the
 * normalized sorted `dependsOn` list is that layer's identity (a re-ordered `dependsOn` is the same
 * layer, a different set is a different layer).
 */
export function frozenTodoWaveKey(todo: Pick<TodoItem, 'waveId' | 'dependsOn'>): string {
  if (todo.waveId !== undefined) return `wave:${todo.waveId}`;
  const layer = [...new Set(todo.dependsOn)].sort();
  return `depends:${layer.join('|')}`;
}

/** Every dispatched member of one wave: a todo whose frozen `waveKey` matches and that owns a Job. */
export function todoWaveMembers(board: AsyncTodoBoard, waveKey: string): TodoItem[] {
  return Object.values(board.items)
    .filter(todo => todo.waveKey === waveKey && todo.jobs.length > 0)
    .sort((a, b) => (a.order - b.order) || (a.todoId < b.todoId ? -1 : a.todoId > b.todoId ? 1 : 0));
}

/**
 * A wave member's terminal group, or `undefined` while it is still running.
 *
 * `completed | failed | canceled | unknown` are the four groups §4.2 names, and `rejected` is a fifth
 * TERMINAL group of its own (Round 2 CR S2): it must settle the wave (a durable refusal cannot keep a
 * whole wave silent forever), yet it keeps its own label so the dedupe digest differs from `failed` —
 * otherwise a member moving `failed → rejected` would look like an already-settled set and never wake.
 * A Job nobody can resolve counts as `unknown`, never as "still running".
 */
export function todoWaveTerminalStatus(facts: TodoJobFacts | undefined): 'completed' | 'failed' | 'canceled' | 'rejected' | 'unknown' | undefined {
  // A record nobody can resolve is `unknown`, which still SETTLES the wave (never permanent silence).
  // `ledger.asyncTodoFactsLookup()` consults the cold archive first, so a merely-archived Job reports its
  // real terminal status instead of falling into this branch.
  if (facts === undefined) return 'unknown';
  switch (facts.executionStatus) {
    // A cancelled/refused round is TERMINAL for the wave. `rejected` keeps its own label instead of being
    // folded into `failed` (Round 2 CR S2): the dedupe digest must distinguish the two, or a member that
    // moves from `failed` to `rejected` would silently reuse a settled set and never wake again.
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'rejected': return 'rejected';
    case 'canceled': return 'canceled';
    case 'unknown': return 'unknown';
    default: return undefined;
  }
}

/**
 * The dedupe key of one settled wave: `waveKey` + `sha256` of the SORTED `jobId:terminalStatus` set.
 *
 * A replay of the same terminal set therefore reproduces the key (no second wake), while any member
 * reaching a DIFFERENT terminal status produces a new key (a real new fact deserves a real new wake).
 */
export function todoWaveDedupeKey(waveKey: string, members: readonly { jobId: string; terminalStatus: string }[]): string {
  const pairs = [...members].map(member => `${member.jobId}:${member.terminalStatus}`).sort();
  return `${waveKey}#${createHash('sha256').update(pairs.join('\n')).digest('hex')}`;
}

/**
 * The business-fact signature of one board for the Watchdog (§4.4).
 *
 * It hashes ONLY facts a reader would act on: per todo the id, lifecycle, snapshot readiness and the
 * bound Job's execution status. `boardRevision`, timestamps and the `watchdog` block are excluded, so
 * the Watchdog's own write-back can never change its own candidate signature.
 */
export function computeTodoCandidateSignature(board: AsyncTodoBoard, jobLookup: TodoJobLookup): string {
  const rows = Object.values(board.items)
    .map(todo => {
      const bound = todo.jobs.find(link => link.active) ?? todo.jobs[todo.jobs.length - 1];
      const facts = bound ? jobLookup(bound.jobId) : undefined;
      return [todo.todoId, todo.lifecycle, todoSnapshotReadiness(todo, board, jobLookup),
        bound?.jobId ?? '', facts?.executionStatus ?? 'absent'].join('|');
    })
    .sort();
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

/**
 * The persisted per-task nudge dedupe key (§4.4). The tuple is EXACTLY
 * `(todoId, jobId, resultRevision, resultDigest, readiness)`: a new bound Job, a new result version or a
 * readiness change is a genuinely new state and may be reminded again; the same tuple is reminded once
 * ever, across quiet epochs, restarts and `nudgeWhenIdle` re-earms. Hashing keeps the persisted map
 * bounded and makes the tuple unambiguous.
 */
export function todoNudgeDedupeKey(input: {
  todoId: string; jobId?: string; resultRevision?: string; resultDigest?: string; readiness: string;
}): string {
  return createHash('sha256').update(JSON.stringify([
    input.todoId, input.jobId ?? '', input.resultRevision ?? '', input.resultDigest ?? '', input.readiness,
  ])).digest('hex');
}

/**
 * The quiet anchor the Watchdog measures `quietGraceMs` from: the newest of the board's own last
 * change, the last REAL business activity (`watchdog.quietSince` — a bound Job completion/result change
 * does NOT move `board.updatedAt`) and the last owner wake (`watchdog.lastOwnerWakeAt`). Missing values
 * are ignored. The Watchdog's own nudge write-back is in none of these fields, so it can never refresh
 * the clock it reads.
 */
export function asyncTodoQuietAnchor(board: Pick<AsyncTodoBoard, 'updatedAt' | 'watchdog'>): number {
  const values = [board.updatedAt, board.watchdog.quietSince, board.watchdog.lastOwnerWakeAt]
    .map(value => (value === undefined ? Number.NaN : Date.parse(value)))
    .filter(value => Number.isFinite(value));
  return values.length ? Math.max(...values) : Number.NaN;
}

/** The composite key that fixes ONE nudge slot inside one quiet epoch (`${epoch}:${nudgeIndex}`). */
export function asyncTodoNudgeSlotKey(epoch: number, nudgeIndex: number): string {
  return `${epoch}:${nudgeIndex}`;
}

/**
 * The deterministic `messageId` of one nudge (§4.4). Every input is a stable fact, so the same slot
 * always produces the same id — which is what makes a post-restart replay idempotent instead of a
 * duplicate wake, and what makes a DIFFERENT body under the same id a detectable conflict (A24).
 */
export function asyncTodoNudgeMessageId(sourceId: string, originSessionId: string, epoch: number, signature: string, nudgeIndex: number): string {
  const digest = createHash('sha256')
    .update([sourceId, originSessionId, String(epoch), signature, String(nudgeIndex)].join('\n'))
    .digest('hex');
  return `async-todo:${digest}`;
}

/** The wave-settlement counterpart of {@link asyncTodoNudgeMessageId}: deterministic per terminal set. */
export function asyncTodoWaveMessageId(sourceId: string, originSessionId: string, dedupeKey: string): string {
  const digest = createHash('sha256').update([sourceId, originSessionId, 'wave', dedupeKey].join('\n')).digest('hex');
  return `async-todo:${digest}`;
}

/**
 * Resolve a heartbeat config to concrete values. An absent OR INVALID config resolves to DISABLED:
 * a hand-edited or older board with a malformed heartbeat envelope must never accidentally enable
 * nudges, and a read path must never throw on data the gateway did not write.
 */
export function resolveHeartbeatConfig(config: AsyncTodoHeartbeatConfig | undefined): ResolvedHeartbeatConfig {
  const disabled: ResolvedHeartbeatConfig = {
    enabled: false,
    quietGraceMs: HEARTBEAT_DEFAULT_QUIET_GRACE_MS,
    maxNudges: HEARTBEAT_DEFAULT_MAX_NUDGES,
    intervalMs: HEARTBEAT_DEFAULT_INTERVAL_MS,
  };
  const parsed = config === undefined ? undefined : heartbeatConfigSchema.safeParse(config);
  if (!parsed?.success || !parsed.data.enabled) return disabled;
  const value = parsed.data;
  const quietGraceMs = value.quietGraceMs ?? HEARTBEAT_DEFAULT_QUIET_GRACE_MS;
  // A budget window shorter than the required quiet can never accumulate enough silence: each
  // window advance would re-anchor the quiet gate and throttle forever. Clamp (do not reject) so
  // independently legal config values still produce a working heartbeat; the default equal case
  // and every quietGraceMs < intervalMs config are unchanged.
  const intervalMs = Math.max(value.intervalMs ?? HEARTBEAT_DEFAULT_INTERVAL_MS, quietGraceMs);
  return {
    enabled: true,
    quietGraceMs,
    maxNudges: value.maxNudges ?? HEARTBEAT_DEFAULT_MAX_NUDGES,
    intervalMs,
  };
}

/**
 * The idle anchor a heartbeat measures `quietGraceMs` from: the newest of the heartbeat window start,
 * its own last nudge, and the OWNER wake shared from the todo watchdog. The read of `ownerWakeAt` is
 * the ONLY coupling to the watchdog; heartbeat code never writes that field.
 */
export function heartbeatQuietAnchor(state: AsyncTodoHeartbeatState, ownerWakeAt: string | undefined): number {
  const values = [state.windowStart, state.lastNudgeAt, ownerWakeAt]
    .map(value => (value === undefined ? Number.NaN : Date.parse(value)))
    .filter(value => Number.isFinite(value));
  return values.length ? Math.max(...values) : Number.NaN;
}

/** A stable dedupe key a gateway can use for one logical idle-heartbeat reason. */
export function heartbeatDedupeKey(reason: string, dedupeId = ''): string {
  return createHash('sha256').update(JSON.stringify([reason, dedupeId])).digest('hex');
}
