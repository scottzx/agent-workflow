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
  BusinessAcceptance, ExecutionStatus, LedgerActor, LedgerJob,
} from './ledger.js';
import type { StepGatesConfig, StepStatus, StepSubmitMode } from './step-orchestration.js';

/** A single origin board may hold this many non-tombstone todos (active/parked/blocked/terminal). */
export const MAX_NON_TOMBSTONE_TODOS = 200;
/** Soft-delete tombstones kept per origin; beyond this the earliest `deletedAt` is evicted first. */
export const MAX_TOMBSTONES = 100;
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
  /** Single quiet grace period; never shorter than one normal host turn. */
  quietGraceMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000),
  /** Maximum nudges inside one quiet epoch. */
  maxNudges: z.number().int().min(0).max(10),
};

/** The resolved (stored) wake policy: every field has a value. */
export const todoWakePolicySchema = z.object({
  scope: wakePolicyFields.scope.default('on_each'),
  notifyOnTerminal: wakePolicyFields.notifyOnTerminal.default(true),
  nudgeWhenIdle: wakePolicyFields.nudgeWhenIdle.default(true),
  quietGraceMs: wakePolicyFields.quietGraceMs.default(120_000),
  maxNudges: wakePolicyFields.maxNudges.default(3),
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
  dependsOn: z.array(id).max(100).default([]),
  advancePolicy: todoAdvancePolicySchema.default('coordinator'),
  submitMode: z.enum(['turn_end', 'ticket_submit']).default('turn_end'),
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

export interface TodoItem {
  todoId: string;
  originSessionId: string;
  title: string;
  goal: string;
  caseId?: string;
  dependsOn: string[];
  waveId?: string;
  replacesTodoId?: string;
  advancePolicy: TodoAdvancePolicy;
  submitMode: StepSubmitMode;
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
  watchdog: {
    epoch: number;
    quietSince?: string;
    lastNudgeAt?: string;
    nudgesInEpoch: number;
    lastSignature?: string;
    /** Composite key `${epoch}:${nudgeIndex}` → the version, time and byte digest frozen at enqueue. */
    nudgeSlots: Record<string, { boardRevision: number; generatedAt: string; textSha256: string }>;
  };
  createdAt: string;
  updatedAt: string;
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
  currentStepId?: string;
  steps?: ReadonlyArray<{ stepId: string; status: StepStatus }>;
  /** Present only for a vertical queue aggregate delivery; projected live, never persisted on the board. */
  queueDelivery?: QueueDeliveryBinding;
}
export type TodoJobLookup = (jobId: string) => TodoJobFacts | undefined;

/** Build the facts a projection needs from a real ledger job (no clone, no write). */
export function todoJobFactsOf(job: Pick<LedgerJob, 'jobId' | 'executionStatus' | 'currentStepId' | 'steps' | 'queueDelivery'>): TodoJobFacts {
  return {
    jobId: job.jobId,
    executionStatus: job.executionStatus,
    ...(job.currentStepId !== undefined ? { currentStepId: job.currentStepId } : {}),
    ...(job.steps?.length ? { steps: job.steps.map(step => ({ stepId: step.stepId, status: step.status })) } : {}),
    ...(job.queueDelivery !== undefined ? { queueDelivery: job.queueDelivery } : {}),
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
