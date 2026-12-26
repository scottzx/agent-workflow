/**
 * Same-session, step-by-step gated orchestration: the pure state machine and data contracts.
 *
 * This module has **no external I/O**. It defines the step / companion-session / step-record
 * contracts from the design doc (`docs/design/step-by-step-gated-orchestration-20261201.md` §2–§5),
 * plus the pure functions that:
 *   - initialize an ordered step list from definitions (`initializeSteps`),
 *   - advance one step through the seven-state machine strictly (`transitionStep`),
 *   - fold the steps up to a job-level `ExecutionStatus` (`foldStepsToExecutionStatus`).
 *
 * The ledger (`ledger.ts`) persists the records and appends events, and the gateway drives the
 * transitions in a later phase. Keeping this layer pure makes every transition rule unit-testable
 * without a ledger, filesystem or network.
 */
import type { BackendRunRef, ExecutionStatus, LedgerTargetSnapshot } from './ledger.js';
import type { CompletionPolicyPatch } from './completion-policy.js';

/** A contract violation or an illegal state transition. Fail-closed: callers must not mutate on catch. */
export class StepOrchestrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepOrchestrationError';
  }
}

export type CompanionSessionRole = 'executor' | 'checker' | 'evaluator';
export type CompanionSessionStatus = 'idle' | 'active' | 'lost' | 'closed';

/** Cumulative token / elapsed-time observations for one companion session. Free-form extras allowed. */
export interface CompanionSessionUsage {
  inputTokens?: number;
  outputTokens?: number;
  elapsedMs?: number;
  [key: string]: unknown;
}

/** One persistent companion-session slot, reused across steps and rework rounds. */
export interface CompanionSessionRef {
  sessionId?: string;
  backendRunRef?: BackendRunRef;
  targetSnapshot?: LedgerTargetSnapshot;
  status: CompanionSessionStatus;
  resetCount: number;
  updatedAt?: string;
  usage?: CompanionSessionUsage;
}

export type JobCompanionSessions = Partial<Record<CompanionSessionRole, CompanionSessionRef>>;

export type StepStatus = 'locked' | 'running' | 'checking' | 'awaiting_approval' | 'passed' | 'blocked' | 'canceled';
/** The auto gate sub-stage; only present while `status === 'checking'`. */
export type GateStage = 'script' | 'checklist' | 'rubric';
export type BlockedReason = 'bounce_limit_exceeded' | 'session_lost' | 'gate_error' | 'explicit_blocked' | 'missing_submit';
export type StepSubmitMode = 'turn_end' | 'explicit_submit' | 'ticket_submit';
export type RubricEnforcement = 'observe' | 'block';

/** A frozen artifact receipt captured when a step passes (`resultRevision` / `resultDigest` bind it).
 *  `size` is optional: a real disk artifact always records its `stat.size`, but a human takeover from a
 *  remote page cannot stat the file, so it omits `size` rather than fabricating a fake byte count. */
export interface FrozenStepArtifact {
  path: string;
  digest: string;
  size?: number;
  mediaType?: string;
  /** A safe http(s) page / online video / preview link for this artifact. Never a local path or file: URL. */
  url?: string;
}

export interface ScriptGateConfig {
  checks?: string[];
  /** Script-gate local bounce allowance; when the count exceeds it the step blocks. Default 2. */
  maxBounces?: number;
  [key: string]: unknown;
}

export interface ChecklistGateConfig {
  checklistRefs?: string[];
  /** Checklist (QA) revision allowance; when the count exceeds it the step blocks. Default 2. */
  maxRevisions?: number;
  [key: string]: unknown;
}

export interface RubricGateConfig {
  dimensions?: string[];
  /** `observe` (default) records warnings and never blocks; `block` fails closed on bounce/loss. */
  enforcement?: RubricEnforcement;
  /** Rubric local bounce allowance in `block` mode. Default 2. */
  maxBounces?: number;
  /** Optional score threshold (kept for the driving phase; unused by the pure state machine). */
  threshold?: number;
  [key: string]: unknown;
}

/** The per-step gate configuration. Unconfigured auto gates are skipped automatically. */
export interface StepGatesConfig {
  script?: ScriptGateConfig;
  checklist?: ChecklistGateConfig;
  rubric?: RubricGateConfig;
  humanGate: boolean;
}

export interface StepGateReceipt {
  stage: GateStage;
  outcome: 'pass' | 'bounce' | 'skipped' | 'warning';
  observedAt: string;
  note?: string;
}

/** A non-blocking rubric warning recorded in `observe` mode for a bounce / lost session / gate error. */
export interface RubricWarningReceipt {
  stage: 'rubric';
  reason: 'bounce' | 'session_lost' | 'gate_error' | 'observe';
  message: string;
  observedAt: string;
}

export interface HumanGateReceipt {
  decidedBy: StepDecider;
  outcome: 'approved' | 'changes_requested' | 'takeover_passed';
  observedAt: string;
  note?: string;
  /** M7: prior human-gate candidate invalidated by a new ticket_submit revision. */
  stale?: boolean;
}

export interface StepGateReceipts {
  script?: StepGateReceipt;
  checklist?: StepGateReceipt;
  rubric?: StepGateReceipt;
  rubricWarning?: RubricWarningReceipt;
  human?: HumanGateReceipt;
}

/** Who decided a human action. `rollback_to_step` and takeover-pass require `kind === 'person'`. */
export interface StepDecider {
  kind: 'person' | 'coach' | 'application';
  id?: string;
  agent?: string;
  sessionId?: string;
  via?: 'page' | 'relay';
}

/** One step's durable record inside `LedgerJob.steps`. */
export interface StepRecord {
  stepId: string;
  title: string;
  dependsOn: string[];
  submitMode: StepSubmitMode;
  gates: StepGatesConfig;
  status: StepStatus;
  gateStage?: GateStage;
  attemptCount: number;
  scriptBounceCount: number;
  qaRevisionCount: number;
  rubricBounceCount: number;
  blockedReason?: BlockedReason;
  blockedSessionRole?: CompanionSessionRole;
  blockedDetail?: string;
  /** Durable feedback note for a running-step rework (e.g. `recordStepRework` / `checkBackgroundWaitNudges`). */
  reworkNote?: string;
  gateReceipts: StepGateReceipts;
  frozenArtifacts?: FrozenStepArtifact[];
  resultRevision?: string;
  resultDigest?: string;
  decidedBy?: StepDecider;
  startedAt?: string;
  passedAt?: string;
  updatedAt: string;
  /**
   * This step's own goal text (Async Todo v1, PR-A schema only): the progressive-disclosure prompt
   * loads THIS text for the current step and never the remaining queue. Populated by the PR-B
   * compiler; absent on every step written before it or seeded from a plain workflow.
   */
  goal?: string;
  /** Optional per-step completion policy patch (Tier 3 override over workflow/dispatch/role defaults). */
  completionPolicy?: CompletionPolicyPatch;
  /** The Async Todo this step belongs to (vertical queue item); the state machine never reads it. */
  asyncTodoId?: string;
}

/** The minimal shape `isMultiStepJob` needs; keeps callers free of a full `LedgerJob` import. */
export interface StepBearingJob {
  steps?: readonly unknown[] | null;
}

/** A step definition consumed by `initializeSteps` (already resolved from a workflow / role). */
export interface StepDefinition {
  stepId: string;
  title: string;
  dependsOn?: string[];
  submitMode?: StepSubmitMode;
  gates?: Partial<StepGatesConfig> | null;
  completionPolicy?: CompletionPolicyPatch;
  /**
   * The goal text for THIS step (Async Todo v1, PR-A schema only). Declared here so the PR-B compiler
   * can emit it without changing this state machine; nothing in the transition rules reads it.
   */
  goal?: string;
  /** The Async Todo this definition compiles from; copied onto the StepRecord by the PR-B compiler. */
  asyncTodoId?: string;
}

export interface StepSubmitAction {
  type: 'submit';
  resultRevision?: string;
  resultDigest?: string;
  frozenArtifacts?: FrozenStepArtifact[];
}
export interface StepGatePassAction {
  type: 'gate_pass';
  stage?: GateStage;
  note?: string;
  resultRevision?: string;
  resultDigest?: string;
  frozenArtifacts?: FrozenStepArtifact[];
  /**
   * Async Todo v1: a gate that ran but is NOT required (`required:false`) may be released as an
   * `observe` warning instead of a bounce. The driver only sets this after the gateway itself really
   * executed a FROZEN, integrity-verified gate and got `ok:false`; a worker claim never reaches here.
   */
  warning?: string;
}
export interface StepGateBounceAction { type: 'gate_bounce'; stage?: GateStage; note?: string }
export interface StepSessionLostAction { type: 'session_lost'; role: CompanionSessionRole; detail?: string }
export interface StepGateErrorAction { type: 'gate_error'; stage?: GateStage; detail?: string }
export interface StepBlockAction { type: 'block'; reason: 'explicit_blocked' | 'missing_submit'; detail: string; role?: CompanionSessionRole }
export interface StepApproveAction {
  type: 'approve'; decidedBy: StepDecider; resultRevision: string; resultDigest: string;
  frozenArtifacts?: FrozenStepArtifact[]; note?: string;
}
export interface StepRequestChangesAction { type: 'request_changes'; decidedBy?: StepDecider; note: string }
export interface StepStaleCandidateAction { type: 'stale_candidate'; note?: string }
export interface StepRecoverRetryAction { type: 'recover_retry'; note?: string }
export interface StepRecoverResetAction { type: 'recover_reset_session'; note?: string; role?: CompanionSessionRole }
export interface StepRecoverTakeoverAction {
  type: 'recover_takeover_pass'; decidedBy: StepDecider; resultRevision: string; resultDigest: string;
  frozenArtifacts: FrozenStepArtifact[]; note?: string;
}
export interface StepCancelAction { type: 'cancel'; note?: string }
export interface StepRollbackAction { type: 'rollback_to_step'; decidedBy: StepDecider; note?: string }

export type StepAction =
  | StepSubmitAction
  | StepGatePassAction
  | StepGateBounceAction
  | StepSessionLostAction
  | StepGateErrorAction
  | StepBlockAction
  | StepApproveAction
  | StepRequestChangesAction
  | StepStaleCandidateAction
  | StepRecoverRetryAction
  | StepRecoverResetAction
  | StepRecoverTakeoverAction
  | StepCancelAction
  | StepRollbackAction;

/** The result of one transition: the new steps, one audit event, and any follow-on facts. */
export interface StepTransitionResult {
  steps: StepRecord[];
  eventType: string;
  eventData: Record<string, unknown>;
  /** Set when this transition passed a step and auto-unlocked the next one. */
  unlockedStepId?: string;
  /** Set by `recover_reset_session`: the companion slot the caller must reset (bump `resetCount`). */
  resetSessionRole?: CompanionSessionRole;
}

const GATE_ORDER: readonly GateStage[] = ['script', 'checklist', 'rubric'];
const DEFAULT_BOUNCE_LIMIT = 2;

/** `true` when a job declares a non-empty `steps` list; legacy 1-step jobs return `false`. */
export function isMultiStepJob(job: StepBearingJob | null | undefined): boolean {
  return Array.isArray(job?.steps) && (job!.steps as readonly unknown[]).length > 0;
}

function normalizeGates(input?: Partial<StepGatesConfig> | null): StepGatesConfig {
  const script = input?.script ?? undefined;
  const checklist = input?.checklist ?? undefined;
  const rubric = input?.rubric ?? undefined;
  return {
    ...(script ? { script } : {}),
    ...(checklist ? { checklist } : {}),
    ...(rubric ? { rubric } : {}),
    humanGate: input?.humanGate ?? true,
  };
}

function configuredGateStages(gates: StepGatesConfig): GateStage[] {
  return GATE_ORDER.filter(stage => gates[stage] !== undefined && gates[stage] !== null);
}

function nextConfiguredStage(gates: StepGatesConfig, after: GateStage): GateStage | undefined {
  const stages = configuredGateStages(gates);
  const index = stages.indexOf(after);
  return index >= 0 ? stages[index + 1] : undefined;
}

function bounceLimitFor(step: StepRecord, stage: GateStage): number {
  const configured = stage === 'script'
    ? step.gates.script?.maxBounces
    : stage === 'checklist'
      ? step.gates.checklist?.maxRevisions
      : step.gates.rubric?.maxBounces;
  return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_BOUNCE_LIMIT;
}

function rubricEnforcement(step: StepRecord): RubricEnforcement {
  return step.gates.rubric?.enforcement ?? 'observe';
}

function incrementBounce(step: StepRecord, stage: GateStage): number {
  if (stage === 'script') { step.scriptBounceCount += 1; return step.scriptBounceCount; }
  if (stage === 'checklist') { step.qaRevisionCount += 1; return step.qaRevisionCount; }
  step.rubricBounceCount += 1;
  return step.rubricBounceCount;
}

function clearBlocked(step: StepRecord): void {
  delete step.blockedReason;
  delete step.blockedSessionRole;
  delete step.blockedDetail;
  delete step.reworkNote;
}

/**
 * Initialize an ordered step list from definitions.
 *
 * Phase 1 accepts only a **linear** chain: the first step declares no dependency, and each later
 * step depends on exactly its immediate predecessor (no unknown reference, no duplicate id, no
 * fan-out / reordering / cycle). Step 1 starts `running` (`attemptCount: 1`); the rest are `locked`.
 * Throws `StepOrchestrationError` (fail-closed) on any contract violation.
 */
export function initializeSteps(definitions: readonly StepDefinition[], nowIso: string = new Date().toISOString()): StepRecord[] {
  if (!Array.isArray(definitions) || definitions.length === 0) {
    throw new StepOrchestrationError('At least one step definition is required');
  }
  const ids = new Set<string>();
  definitions.forEach((definition, index) => {
    const id = definition?.stepId;
    if (typeof id !== 'string' || !id.trim()) throw new StepOrchestrationError(`Step ${index} has an empty id`);
    if (ids.has(id)) throw new StepOrchestrationError(`Duplicate step id: ${id}`);
    ids.add(id);
  });
  definitions.forEach((definition, index) => {
    const deps = definition.dependsOn ?? [];
    for (const dep of deps) {
      if (!ids.has(dep)) throw new StepOrchestrationError(`Step '${definition.stepId}' depends on unknown step '${dep}'`);
    }
    if (index === 0) {
      if (deps.length) throw new StepOrchestrationError(`First step '${definition.stepId}' must not declare dependsOn`);
      return;
    }
    const previous = definitions[index - 1]!.stepId;
    if (deps.length !== 1 || deps[0] !== previous) {
      throw new StepOrchestrationError(
        `Step '${definition.stepId}' must depend on exactly its previous step '${previous}' (Phase 1 allows only a linear chain; fan-out or reordering is rejected)`,
      );
    }
  });
  return definitions.map((definition, index) => {
    const first = index === 0;
    return {
      stepId: definition.stepId,
      title: definition.title,
      dependsOn: [...(definition.dependsOn ?? [])],
      submitMode: definition.submitMode ?? 'turn_end',
      gates: normalizeGates(definition.gates),
      status: first ? 'running' : 'locked',
      attemptCount: first ? 1 : 0,
      scriptBounceCount: 0,
      qaRevisionCount: 0,
      rubricBounceCount: 0,
      gateReceipts: {},
      // Async Todo v1: the compiler's per-step goal / queue item travel onto the record so a restart
      // re-reads the disclosure contract from the ledger alone. Absent on every pre-PR-B step.
      ...(definition.goal !== undefined ? { goal: definition.goal } : {}),
      ...(definition.completionPolicy !== undefined ? { completionPolicy: structuredClone(definition.completionPolicy) } : {}),
      ...(definition.asyncTodoId !== undefined ? { asyncTodoId: definition.asyncTodoId } : {}),
      ...(first ? { startedAt: nowIso } : {}),
      updatedAt: nowIso,
    } satisfies StepRecord;
  });
}

/**
 * Caller-supplied state-machine guards (Async Todo v1, §5.4). The ledger derives both values from the
 * JOB's Async Todo markers and the bound Todo contract, so every entry point (workbench page, `/invoke`,
 * `recoverBlockedStep()`) goes through the same rules with no internal bypass.
 *
 * Defaults are `false`, which is exactly the pre-v1 behaviour for a traditional multi-step job.
 */
export interface StepTransitionOptions {
  /** `approve` / `recover_takeover_pass` must be decided by a real person (page / relay). */
  requirePersonForApproval?: boolean;
  /** The bound Todo's `acceptance.allowHumanOverride`: a person may skip a configured, unpassed gate. */
  allowHumanOverride?: boolean;
}

/**
 * Apply one action to one step, returning a fresh step list plus the audit event to append.
 *
 * Every legal transition from design doc §4.2 is covered; anything else throws
 * `StepOrchestrationError` (fail-closed). The `rubric` `observe` special cases (bounce / lost
 * session / gate error) record a warning and advance without blocking or bouncing.
 */
export function transitionStep(
  steps: readonly StepRecord[],
  stepId: string,
  action: StepAction,
  nowIso: string = new Date().toISOString(),
  options: StepTransitionOptions = {},
): StepTransitionResult {
  const requirePerson = options.requirePersonForApproval === true;
  const allowHumanOverride = options.allowHumanOverride === true;
  if (!Array.isArray(steps) || steps.length === 0) throw new StepOrchestrationError('Cannot transition an empty step list');
  const copy = structuredClone(steps) as StepRecord[];
  const index = copy.findIndex(step => step.stepId === stepId);
  if (index === -1) throw new StepOrchestrationError(`Unknown step: ${stepId}`);
  const step = copy[index]!;
  const from = step.status;
  const touch = () => { step.updatedAt = nowIso; };

  const finalizePass = (data: Record<string, unknown>): StepTransitionResult => {
    step.status = 'passed';
    delete step.gateStage;
    delete step.reworkNote;
    step.passedAt = nowIso;
    touch();
    const next = index + 1 < copy.length ? copy[index + 1]! : undefined;
    let unlockedStepId: string | undefined;
    if (next && next.status === 'locked') {
      next.status = 'running';
      next.attemptCount = Math.max(1, next.attemptCount);
      next.startedAt ??= nowIso;
      next.updatedAt = nowIso;
      unlockedStepId = next.stepId;
    }
    return {
      steps: copy,
      eventType: 'step.passed',
      eventData: { ...data, stepId, status: 'passed', ...(unlockedStepId ? { unlockedStepId } : {}) },
      ...(unlockedStepId ? { unlockedStepId } : {}),
    };
  };

  // Candidate result facts are the ones a human approves later; writing them is validated so a blank
  // string can never masquerade as a real revision/digest.
  const assignCandidate = (revision?: string, digest?: string) => {
    if (revision !== undefined) {
      if (typeof revision !== 'string' || !revision.trim()) throw new StepOrchestrationError(`step '${stepId}' resultRevision must be a non-empty string`);
      step.resultRevision = revision;
    }
    if (digest !== undefined) {
      if (typeof digest !== 'string' || !digest.trim()) throw new StepOrchestrationError(`step '${stepId}' resultDigest must be a non-empty string`);
      step.resultDigest = digest;
    }
  };
  // An awaiting_approval step without a bound candidate revision/digest is a dead state: `approve`
  // could never match it. Fail closed rather than park the step there.
  const requireCandidate = () => {
    if (typeof step.resultRevision !== 'string' || !step.resultRevision.trim()
      || typeof step.resultDigest !== 'string' || !step.resultDigest.trim()) {
      throw new StepOrchestrationError(
        `humanGate step '${stepId}' must provide non-empty resultRevision and resultDigest before entering awaiting_approval`,
      );
    }
  };

  const advanceAfterGate = (stage: GateStage, data: Record<string, unknown>): StepTransitionResult => {
    const next = nextConfiguredStage(step.gates, stage);
    if (next) {
      step.status = 'checking';
      step.gateStage = next;
      touch();
      return { steps: copy, eventType: 'step.gate_passed', eventData: { ...data, stepId, status: 'checking', gateStage: next, passedStage: stage } };
    }
    if (step.gates.humanGate) {
      requireCandidate();
      step.status = 'awaiting_approval';
      delete step.gateStage;
      touch();
      return { steps: copy, eventType: 'step.awaiting_approval', eventData: { ...data, stepId, status: 'awaiting_approval', passedStage: stage } };
    }
    return finalizePass({ ...data, passedStage: stage });
  };

  const block = (reason: BlockedReason, role: CompanionSessionRole | undefined, detail: string | undefined, data: Record<string, unknown>): StepTransitionResult => {
    step.status = 'blocked';
    step.blockedReason = reason;
    delete step.reworkNote;
    if (role) step.blockedSessionRole = role; else delete step.blockedSessionRole;
    if (detail) step.blockedDetail = detail; else delete step.blockedDetail;
    touch();
    return {
      steps: copy,
      eventType: 'step.blocked',
      eventData: { ...data, stepId, status: 'blocked', blockedReason: reason, ...(role ? { blockedSessionRole: role } : {}), ...(detail ? { blockedDetail: detail } : {}) },
    };
  };

  switch (action.type) {
    case 'submit': {
      if (from !== 'running') throw new StepOrchestrationError(`submit is only legal from running (step '${stepId}' is ${from})`);
      delete step.reworkNote;
      assignCandidate(action.resultRevision, action.resultDigest);
      if (action.frozenArtifacts !== undefined) step.frozenArtifacts = structuredClone(action.frozenArtifacts);
      const stages = configuredGateStages(step.gates);
      if (stages.length) {
        step.status = 'checking';
        step.gateStage = stages[0];
        touch();
        return { steps: copy, eventType: 'step.checking', eventData: { stepId, status: 'checking', gateStage: stages[0] } };
      }
      if (step.gates.humanGate) {
        requireCandidate();
        step.status = 'awaiting_approval';
        delete step.gateStage;
        touch();
        return { steps: copy, eventType: 'step.awaiting_approval', eventData: { stepId, status: 'awaiting_approval' } };
      }
      return finalizePass({});
    }
    case 'gate_pass': {
      if (from !== 'checking' || !step.gateStage) throw new StepOrchestrationError(`gate_pass is only legal from checking with a gate stage (step '${stepId}' is ${from})`);
      const stage = step.gateStage;
      if (action.stage && action.stage !== stage) throw new StepOrchestrationError(`gate_pass stage mismatch: expected '${stage}', got '${action.stage}'`);
      assignCandidate(action.resultRevision, action.resultDigest);
      if (action.frozenArtifacts !== undefined) step.frozenArtifacts = structuredClone(action.frozenArtifacts);
      if (action.warning !== undefined) {
        // A NOT-required gate that really ran and failed: the release is recorded as a warning receipt,
        // so the audit trail shows the gate was observed and NOT silently dropped.
        step.gateReceipts[stage] = { stage, outcome: 'warning', observedAt: nowIso, note: action.warning };
      } else {
        step.gateReceipts[stage] = { stage, outcome: 'pass', observedAt: nowIso, ...(action.note ? { note: action.note } : {}) };
      }
      return advanceAfterGate(stage, action.warning !== undefined ? { gateWarning: true, note: action.warning } : {});
    }
    case 'gate_bounce': {
      if (from !== 'checking' || !step.gateStage) throw new StepOrchestrationError(`gate_bounce is only legal from checking with a gate stage (step '${stepId}' is ${from})`);
      const stage = action.stage ?? step.gateStage;
      if (stage !== step.gateStage) throw new StepOrchestrationError(`gate_bounce stage mismatch: expected '${step.gateStage}', got '${stage}'`);
      if (stage === 'rubric' && rubricEnforcement(step) === 'observe') {
        step.gateReceipts.rubricWarning = {
          stage: 'rubric', reason: 'bounce',
          message: action.note ?? 'rubric score below threshold in observe mode: recorded as a warning, not blocked',
          observedAt: nowIso,
        };
        return advanceAfterGate(stage, { rubricWarning: true });
      }
      step.gateReceipts[stage] = { stage, outcome: 'bounce', observedAt: nowIso, ...(action.note ? { note: action.note } : {}) };
      const count = incrementBounce(step, stage);
      const limit = bounceLimitFor(step, stage);
      if (count > limit) {
        return block('bounce_limit_exceeded', undefined, `step '${stepId}' ${stage} bounced ${count} time(s) (limit ${limit})`, { stage, count, limit });
      }
      step.status = 'running';
      delete step.gateStage;
      step.attemptCount += 1;
      touch();
      return { steps: copy, eventType: 'step.bounced', eventData: { stepId, status: 'running', stage, count, limit, attemptCount: step.attemptCount } };
    }
    case 'session_lost': {
      if (from !== 'running' && from !== 'checking') throw new StepOrchestrationError(`session_lost is only legal from running or checking (step '${stepId}' is ${from})`);
      // Only an `evaluator` loss in rubric-observe mode is non-blocking. Every other role (executor /
      // checker) must block regardless of gate stage — a lost executor or checker is never downgraded
      // to a warning, and a step is never silently released on their loss.
      if (from === 'checking' && step.gateStage === 'rubric' && rubricEnforcement(step) === 'observe' && action.role === 'evaluator') {
        step.gateReceipts.rubricWarning = {
          stage: 'rubric', reason: 'session_lost',
          message: action.detail ?? `'${action.role}' session lost during rubric observe: recorded as a warning, not blocked`,
          observedAt: nowIso,
        };
        return advanceAfterGate('rubric', { rubricWarning: true });
      }
      return block('session_lost', action.role, action.detail ?? `'${action.role}' session lost during step '${stepId}'`, {});
    }
    case 'gate_error': {
      if (from !== 'checking') throw new StepOrchestrationError(`gate_error is only legal from checking (step '${stepId}' is ${from})`);
      if (!step.gateStage) throw new StepOrchestrationError(`gate_error requires a current gate stage (step '${stepId}')`);
      if (action.stage !== undefined && action.stage !== step.gateStage) {
        throw new StepOrchestrationError(`gate_error stage mismatch: expected '${step.gateStage}', got '${action.stage}'`);
      }
      const stage = step.gateStage;
      if (stage === 'rubric' && rubricEnforcement(step) === 'observe') {
        step.gateReceipts.rubricWarning = {
          stage: 'rubric', reason: 'gate_error',
          message: action.detail ?? 'rubric gate error in observe mode: recorded as a warning, not blocked',
          observedAt: nowIso,
        };
        return advanceAfterGate('rubric', { rubricWarning: true });
      }
      return block('gate_error', undefined, action.detail ?? `gate error at stage '${stage}'`, { stage });
    }
    case 'block': {
      if (from !== 'running') throw new StepOrchestrationError(`block is only legal from running (step '${stepId}' is ${from})`);
      return block(action.reason, action.role, action.detail, {});
    }
    case 'approve': {
      if (from !== 'awaiting_approval') throw new StepOrchestrationError(`approve is only legal from awaiting_approval (step '${stepId}' is ${from})`);
      if (!action.decidedBy) throw new StepOrchestrationError('approve requires decidedBy');
      if (requirePerson && action.decidedBy.kind !== 'person') {
        throw new StepOrchestrationError(`step '${stepId}' belongs to an Async Todo contract: approve requires a person decision (coach/application can never pass a human gate)`);
      }
      if (!action.resultRevision || !action.resultDigest) throw new StepOrchestrationError('approve requires resultRevision and resultDigest');
      if (step.resultRevision !== action.resultRevision || step.resultDigest !== action.resultDigest) {
        throw new StepOrchestrationError(`approve does not match the candidate result revision/digest for step '${stepId}'`);
      }
      step.decidedBy = { ...action.decidedBy };
      if (action.frozenArtifacts !== undefined) step.frozenArtifacts = structuredClone(action.frozenArtifacts);
      step.gateReceipts.human = { decidedBy: { ...action.decidedBy }, outcome: 'approved', observedAt: nowIso, ...(action.note ? { note: action.note } : {}) };
      return finalizePass({ decidedBy: action.decidedBy });
    }
    case 'request_changes': {
      if (from !== 'awaiting_approval') throw new StepOrchestrationError(`request_changes is only legal from awaiting_approval (step '${stepId}' is ${from})`);
      const note = (action.note ?? '').trim();
      if (!note) throw new StepOrchestrationError('request_changes requires a non-empty note');
      step.status = 'running';
      delete step.gateStage;
      step.attemptCount += 1;
      // A rework invalidates the old candidate: re-submitting without a fresh revision/digest must not approve stale artifacts.
      delete step.resultRevision;
      delete step.resultDigest;
      delete step.frozenArtifacts;
      if (action.decidedBy) step.gateReceipts.human = { decidedBy: { ...action.decidedBy }, outcome: 'changes_requested', observedAt: nowIso, note };
      touch();
      return { steps: copy, eventType: 'step.bounced', eventData: { stepId, status: 'running', stage: 'human', note, attemptCount: step.attemptCount } };
    }
    case 'stale_candidate': {
      if (from !== 'awaiting_approval') {
        throw new StepOrchestrationError(`stale_candidate is only legal from awaiting_approval (step '${stepId}' is ${from})`);
      }
      step.status = 'running';
      delete step.gateStage;
      step.attemptCount += 1;
      delete step.resultRevision;
      delete step.resultDigest;
      delete step.frozenArtifacts;
      if (step.gateReceipts.human) step.gateReceipts.human = { ...step.gateReceipts.human, stale: true };
      touch();
      return {
        steps: copy,
        eventType: 'step.stale_candidate',
        eventData: {
          stepId,
          status: 'running',
          attemptCount: step.attemptCount,
          ...(action.note ? { note: action.note } : {}),
        },
      };
    }
    case 'recover_retry': {
      if (from !== 'blocked') throw new StepOrchestrationError(`recover_retry is only legal from blocked (step '${stepId}' is ${from})`);
      clearBlocked(step);
      step.status = 'running';
      delete step.gateStage;
      // A recovered step gets a fresh local retry budget: clear the bounce counters, stale gate receipts and the
      // expired candidate, and count this re-run.
      step.scriptBounceCount = 0;
      step.qaRevisionCount = 0;
      step.rubricBounceCount = 0;
      step.gateReceipts = {};
      delete step.resultRevision;
      delete step.resultDigest;
      delete step.frozenArtifacts;
      step.attemptCount += 1;
      touch();
      return { steps: copy, eventType: 'step.recovered', eventData: { stepId, status: 'running', mode: 'retry', attemptCount: step.attemptCount, ...(action.note ? { note: action.note } : {}) } };
    }
    case 'recover_reset_session': {
      if (from !== 'blocked') throw new StepOrchestrationError(`recover_reset_session is only legal from blocked (step '${stepId}' is ${from})`);
      const role = action.role ?? step.blockedSessionRole;
      clearBlocked(step);
      step.status = 'running';
      delete step.gateStage;
      step.scriptBounceCount = 0;
      step.qaRevisionCount = 0;
      step.rubricBounceCount = 0;
      step.gateReceipts = {};
      delete step.resultRevision;
      delete step.resultDigest;
      delete step.frozenArtifacts;
      step.attemptCount += 1;
      touch();
      return {
        steps: copy,
        eventType: 'step.session_reset',
        eventData: { stepId, status: 'running', mode: 'reset_session', attemptCount: step.attemptCount, ...(role ? { resetSessionRole: role } : {}), ...(action.note ? { note: action.note } : {}) },
        ...(role ? { resetSessionRole: role } : {}),
      };
    }
    case 'recover_takeover_pass': {
      if (from !== 'blocked') throw new StepOrchestrationError(`recover_takeover_pass is only legal from blocked (step '${stepId}' is ${from})`);
      if (!action.decidedBy) throw new StepOrchestrationError('recover_takeover_pass requires decidedBy');
      if (requirePerson && action.decidedBy.kind !== 'person') {
        throw new StepOrchestrationError(`step '${stepId}' belongs to an Async Todo contract: recover_takeover_pass requires a person decision (coach/application can never take over)`);
      }
      if (!action.resultRevision || !action.resultDigest) throw new StepOrchestrationError('recover_takeover_pass requires resultRevision and resultDigest');
      if (!action.frozenArtifacts || !action.frozenArtifacts.length) throw new StepOrchestrationError('recover_takeover_pass requires frozenArtifacts');
      // Async Todo v1 (§5.4 item 2): a configured auto gate that never passed may only be skipped by a
      // person whose Todo contract explicitly allows it. Without the override the takeover is refused;
      // with it, the skip itself is written into the human audit receipt.
      const skippedGates: string[] = [];
      for (const stage of ['script', 'checklist'] as const) {
        if (step.gates[stage] === undefined) continue;
        const receipt = step.gateReceipts[stage];
        if (receipt?.outcome === 'pass') continue;
        // The gate-skip rule is an Async Todo contract rule: `requirePersonForApproval` is the ONLY marker
        // the ledger sets for such a job. A traditional multi-step job keeps its historical takeover.
        if (!requirePerson) continue;
        if (!allowHumanOverride) {
          throw new StepOrchestrationError(
            `recover_takeover_pass refused: step '${stepId}' has a configured '${stage}' gate that did not pass (${receipt?.outcome ?? 'not_run'}), and this Todo does not allow a human override`,
          );
        }
        skippedGates.push(`${stage}:${receipt?.outcome ?? 'not_run'}`);
      }
      if (skippedGates.length && action.decidedBy.kind !== 'person') {
        throw new StepOrchestrationError(`recover_takeover_pass may skip a configured gate only for a person decision (step '${stepId}')`);
      }
      clearBlocked(step);
      step.decidedBy = { ...action.decidedBy };
      step.resultRevision = action.resultRevision;
      step.resultDigest = action.resultDigest;
      step.frozenArtifacts = structuredClone(action.frozenArtifacts);
      const auditNote = [action.note?.trim(), skippedGates.length ? `跳过门禁：${skippedGates.join('、')}` : ''].filter(Boolean).join('；');
      step.gateReceipts.human = { decidedBy: { ...action.decidedBy }, outcome: 'takeover_passed', observedAt: nowIso, ...(auditNote ? { note: auditNote } : {}) };
      return finalizePass({ decidedBy: action.decidedBy, takeover: true, ...(skippedGates.length ? { skippedGates } : {}) });
    }
    case 'cancel': {
      if (from === 'passed') throw new StepOrchestrationError('A passed step cannot be canceled');
      if (!['locked', 'running', 'checking', 'awaiting_approval', 'blocked'].includes(from)) {
        throw new StepOrchestrationError(`cancel is not legal from '${from}' (step '${stepId}')`);
      }
      step.status = 'canceled';
      delete step.gateStage;
      touch();
      return { steps: copy, eventType: 'step.canceled', eventData: { stepId, status: 'canceled', ...(action.note ? { note: action.note } : {}) } };
    }
    case 'rollback_to_step': {
      if (!action.decidedBy || action.decidedBy.kind !== 'person') throw new StepOrchestrationError('rollback_to_step may only be requested by a person');
      if (from !== 'passed' && from !== 'blocked') throw new StepOrchestrationError(`rollback_to_step targets a passed or blocked step (step '${stepId}' is ${from})`);
      clearBlocked(step);
      step.status = 'running';
      step.attemptCount += 1;
      step.scriptBounceCount = 0;
      step.qaRevisionCount = 0;
      step.rubricBounceCount = 0;
      delete step.gateStage;
      delete step.passedAt;
      delete step.resultRevision;
      delete step.resultDigest;
      delete step.decidedBy;
      delete step.frozenArtifacts;
      step.gateReceipts = {};
      touch();
      for (let i = index + 1; i < copy.length; i += 1) {
        const later = copy[i]!;
        later.status = 'locked';
        delete later.gateStage;
        delete later.passedAt;
        delete later.resultRevision;
        delete later.resultDigest;
        delete later.decidedBy;
        delete later.frozenArtifacts;
        clearBlocked(later);
        later.gateReceipts = {};
        later.attemptCount = 0;
        later.scriptBounceCount = 0;
        later.qaRevisionCount = 0;
        later.rubricBounceCount = 0;
        delete later.startedAt;
        later.updatedAt = nowIso;
      }
      return { steps: copy, eventType: 'step.rolled_back', eventData: { stepId, status: 'running', rolledBackTo: stepId, decidedBy: action.decidedBy } };
    }
    default: {
      const exhaustive: never = action;
      throw new StepOrchestrationError(`Unknown step action: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export interface FoldStepsOptions {
  /** A `process_request` is waiting for a person, so the job is `input_required` regardless of step. */
  hasPendingProcessRequest?: boolean;
  /**
   * When the current attempt is `submission_unknown` / `unknown`, a running step must not fold the job to
   * `working` (P0-minimal execution projection).
   */
  currentAttempt?: { submissionStatus?: string; executionStatus?: string };
}

/**
 * Fold the step list up to a job-level `ExecutionStatus` (design doc §4.4).
 *
 *   - every step `passed`            → `completed` (single-step pass is NOT whole-job completion)
 *   - any `canceled` (not all passed) → `canceled`
 *   - any `awaiting_approval` / `blocked`, or a pending process request → `input_required`
 *   - any `running` / `checking`      → `working`
 *   - otherwise (all `locked`)        → `submitted`
 */
export function foldStepsToExecutionStatus(steps: readonly StepRecord[], options: FoldStepsOptions = {}): ExecutionStatus {
  if (!Array.isArray(steps) || steps.length === 0) return 'submitted';
  if (steps.every(step => step.status === 'passed')) return 'completed';
  if (steps.some(step => step.status === 'canceled')) return 'canceled';
  if (steps.some(step => step.status === 'awaiting_approval' || step.status === 'blocked')) return 'input_required';
  if (options.hasPendingProcessRequest) return 'input_required';
  let folded: ExecutionStatus;
  if (steps.some(step => step.status === 'running' || step.status === 'checking')) folded = 'working';
  else folded = 'submitted';
  const current = options.currentAttempt;
  if (!current) return folded;
  const unresolved = current.submissionStatus === 'submission_unknown' || current.executionStatus === 'unknown';
  if (!unresolved) return folded;
  if (folded === 'working') return 'input_required';
  if (current.executionStatus === 'unknown' && folded === 'submitted') return 'unknown';
  if (current.executionStatus === 'input_required') return 'input_required';
  return folded;
}
