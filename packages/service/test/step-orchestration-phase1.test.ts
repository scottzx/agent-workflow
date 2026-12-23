import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  foldStepsToExecutionStatus,
  initializeSteps,
  isMultiStepJob,
  StepOrchestrationError,
  transitionStep,
  type StepAction,
  type StepDefinition,
  type StepGatesConfig,
  type StepRecord,
  type StepStatus,
  type StepTransitionResult,
} from '../src/execution/step-orchestration.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { projectDelegationMirror } from '../src/execution/delegation-mirror.js';
import { anyWorkflowSchema, stepWorkflowSchema, workflowSchema } from '../src/rsi/engine.js';
import { readWorkflow } from '../src/execution/workflows.js';
import {
  applyChecks,
  applyReview,
  invokeTicket,
  openTicket,
  pendingItems,
  pendingSelfChecks,
  submitTicket,
  TicketError,
  unsettledMust,
  viewTicketForStep,
  type Ticket,
} from '../src/execution/ticket.js';

const TS = '2026-12-01T00:00:00.000Z';
const roleDir = join(resolve(import.meta.dirname, '../../..'), '.1agents/roles/pr-delivery');

/** Build N linear step definitions `s1 -> s2 -> ...`, each with a default `humanGate: false`. */
function linearDefs(configs: Array<{ gates?: Partial<StepGatesConfig>; title?: string }>): StepDefinition[] {
  return configs.map((config, index) => ({
    stepId: `s${index + 1}`,
    title: config.title ?? `Step ${index + 1}`,
    dependsOn: index === 0 ? [] : [`s${index}`],
    submitMode: 'turn_end' as const,
    gates: { humanGate: false, ...(config.gates ?? {}) },
  }));
}
const initOne = (gates: Partial<StepGatesConfig> = {}): StepRecord[] => initializeSteps(linearDefs([{ gates }]), TS);
const apply = (steps: readonly StepRecord[], stepId: string, action: StepAction): StepTransitionResult => transitionStep(steps, stepId, action, TS);
const statusesOf = (steps: readonly StepRecord[]) => steps.map(step => step.status);

// ---------------------------------------------------------------------------------------------
// 1. Seven-state machine: legal transitions, illegal fail-closed, and job-level folding.
// ---------------------------------------------------------------------------------------------

test('initializeSteps starts a linear chain: step 1 running (attemptCount 1), the rest locked', () => {
  const steps = initializeSteps([
    { stepId: 'clone', title: 'Clone audio', gates: { humanGate: false } },
    { stepId: 'drive', title: 'Drive avatar', dependsOn: ['clone'], gates: { humanGate: true } },
    { stepId: 'compose', title: 'Compose final', dependsOn: ['drive'], submitMode: 'ticket_submit', gates: { humanGate: true } },
  ], TS);
  assert.deepEqual(statusesOf(steps), ['running', 'locked', 'locked']);
  assert.equal(steps[0]!.attemptCount, 1);
  assert.equal(steps[1]!.attemptCount, 0);
  assert.deepEqual(steps[1]!.dependsOn, ['clone']);
  assert.equal(steps[2]!.submitMode, 'ticket_submit');
  assert.equal(steps[0]!.startedAt, TS);
  assert.deepEqual(steps[1]!.gateReceipts, {});
});

test('initializeSteps rejects duplicate ids, unknown/cross dependencies, non-linear chains and fan-out', () => {
  assert.throws(() => initializeSteps([]), StepOrchestrationError);
  assert.throws(() => initializeSteps([
    { stepId: 'a', title: 'A', gates: { humanGate: false } },
    { stepId: 'a', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
  ]), /Duplicate step id: a/);
  assert.throws(() => initializeSteps([
    { stepId: 'a', title: 'A', gates: { humanGate: false } },
    { stepId: 'b', title: 'B', dependsOn: ['missing'], gates: { humanGate: false } },
  ]), /depends on unknown step 'missing'/);
  assert.throws(() => initializeSteps([
    { stepId: 'a', title: 'A', dependsOn: ['b'], gates: { humanGate: false } },
    { stepId: 'b', title: 'B', gates: { humanGate: false } },
  ]), /First step 'a' must not declare dependsOn/, 'a cycle back to step 1 is rejected');
  assert.throws(() => initializeSteps([
    { stepId: 'a', title: 'A', gates: { humanGate: false } },
    { stepId: 'b', title: 'B', gates: { humanGate: false } },
  ]), /must depend on exactly its previous step 'a'/, 'reordering / missing edge is rejected');
  assert.throws(() => initializeSteps([
    { stepId: 'a', title: 'A', gates: { humanGate: false } },
    { stepId: 'b', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
    { stepId: 'c', title: 'C', dependsOn: ['a', 'b'], gates: { humanGate: false } },
  ]), /must depend on exactly its previous step 'b'/, 'fan-out is rejected');
});

test('the full happy path reaches every one of the seven states: running → checking → awaiting_approval → passed', () => {
  let steps = initOne({ script: { checks: ['c1'], maxBounces: 2 }, checklist: { maxRevisions: 2 }, rubric: { enforcement: 'block' }, humanGate: true });
  assert.equal(steps[0]!.status, 'running');

  let r = apply(steps, 's1', { type: 'submit', resultRevision: 'rev-1', resultDigest: 'dig-1' });
  steps = r.steps;
  assert.equal(r.eventType, 'step.checking');
  assert.equal(steps[0]!.status, 'checking');
  assert.equal(steps[0]!.gateStage, 'script');

  r = apply(steps, 's1', { type: 'gate_pass' }); steps = r.steps;
  assert.equal(r.eventType, 'step.gate_passed');
  assert.equal(steps[0]!.gateStage, 'checklist');

  r = apply(steps, 's1', { type: 'gate_pass' }); steps = r.steps;
  assert.equal(steps[0]!.gateStage, 'rubric');

  r = apply(steps, 's1', { type: 'gate_pass' }); steps = r.steps;
  assert.equal(r.eventType, 'step.awaiting_approval');
  assert.equal(steps[0]!.status, 'awaiting_approval');
  assert.equal(steps[0]!.gateReceipts.script?.outcome, 'pass');
  assert.equal(steps[0]!.gateReceipts.checklist?.outcome, 'pass');
  assert.equal(steps[0]!.gateReceipts.rubric?.outcome, 'pass');

  r = apply(steps, 's1', { type: 'approve', decidedBy: { kind: 'person' }, resultRevision: 'rev-1', resultDigest: 'dig-1' });
  steps = r.steps;
  assert.equal(r.eventType, 'step.passed');
  assert.equal(steps[0]!.status, 'passed');
  assert.equal(steps[0]!.passedAt, TS);
  assert.equal(steps[0]!.decidedBy?.kind, 'person');
  assert.equal(steps[0]!.gateReceipts.human?.outcome, 'approved');
});

test('submit auto-passes when no auto gate is configured and humanGate is false, unlocking the next step', () => {
  let steps = initializeSteps(linearDefs([{ gates: {} }, { gates: {} }]), TS);
  assert.deepEqual(statusesOf(steps), ['running', 'locked']);
  const r = apply(steps, 's1', { type: 'submit', resultRevision: 'rev', resultDigest: 'dig', frozenArtifacts: [{ path: 'a.wav', digest: 'x', size: 3 }] });
  steps = r.steps;
  assert.equal(r.eventType, 'step.passed');
  assert.equal(r.unlockedStepId, 's2');
  assert.deepEqual(statusesOf(steps), ['passed', 'running']);
  assert.deepEqual(steps[0]!.frozenArtifacts, [{ path: 'a.wav', digest: 'x', size: 3 }]);
  assert.equal(r.eventData.unlockedStepId, 's2');
});

test('approve validates the candidate revision/digest and request_changes needs a non-empty note (increments attemptCount)', () => {
  let steps = initOne({ humanGate: true });
  steps = apply(steps, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' }).steps;
  assert.equal(steps[0]!.status, 'awaiting_approval');
  assert.throws(() => apply(steps, 's1', { type: 'approve', decidedBy: { kind: 'person' }, resultRevision: 'r2', resultDigest: 'd1' }), /does not match the candidate/);
  assert.throws(() => apply(steps, 's1', { type: 'request_changes', note: '   ' }), /non-empty note/);
  const before = steps[0]!.attemptCount;
  steps = apply(steps, 's1', { type: 'request_changes', decidedBy: { kind: 'person' }, note: '请修改' }).steps;
  assert.equal(steps[0]!.status, 'running');
  assert.equal(steps[0]!.attemptCount, before + 1);
});

test('every illegal transition fails closed with StepOrchestrationError', () => {
  const locked = initializeSteps(linearDefs([{ gates: {} }, { gates: {} }]), TS);
  assert.throws(() => apply(locked, 's2', { type: 'submit' }), /submit is only legal from running/);
  assert.throws(() => apply(locked, 'nope', { type: 'submit' }), /Unknown step/);
  const running = initOne({ script: { maxBounces: 1 } });
  assert.throws(() => apply(running, 's1', { type: 'gate_pass' }), /gate_pass is only legal from checking/);
  assert.throws(() => apply(running, 's1', { type: 'approve', decidedBy: { kind: 'person' }, resultRevision: 'r', resultDigest: 'd' }), /only legal from awaiting_approval/);
  const checking = apply(running, 's1', { type: 'submit' }).steps;
  assert.throws(() => apply(checking, 's1', { type: 'gate_pass', stage: 'rubric' }), /stage mismatch/);
  const passed = apply(checking, 's1', { type: 'gate_pass' }).steps;
  assert.equal(passed[0]!.status, 'passed');
  assert.throws(() => apply(passed, 's1', { type: 'cancel' }), /passed step cannot be canceled/);
  assert.throws(() => apply(passed, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'coach' } }), /only be requested by a person/);
});

test('cancel is legal from locked/running/checking/awaiting_approval/blocked', () => {
  let steps = initializeSteps(linearDefs([{ gates: {} }, { gates: {} }]), TS);
  const canceledLocked = apply(steps, 's2', { type: 'cancel' }).steps;
  assert.equal(canceledLocked[1]!.status, 'canceled');

  let awaiting = initOne({ humanGate: true });
  awaiting = apply(awaiting, 's1', { type: 'submit', resultRevision: 'r', resultDigest: 'd' }).steps;
  assert.equal(apply(awaiting, 's1', { type: 'cancel' }).steps[0]!.status, 'canceled');

  const blocked = apply(initOne({ script: {} }), 's1', { type: 'session_lost', role: 'executor' }).steps;
  assert.equal(blocked[0]!.status, 'blocked');
  assert.equal(apply(blocked, 's1', { type: 'cancel' }).steps[0]!.status, 'canceled');
});

test('foldStepsToExecutionStatus maps every branch (completed / canceled / input_required / working / submitted)', () => {
  const make = (statuses: StepStatus[]): StepRecord[] => {
    const steps = initializeSteps(statuses.map((_, index) => ({ stepId: `s${index + 1}`, title: `S${index + 1}`, dependsOn: index === 0 ? [] : [`s${index}`], gates: { humanGate: false } })), TS);
    statuses.forEach((status, index) => { steps[index]!.status = status; });
    return steps;
  };
  assert.equal(foldStepsToExecutionStatus(make(['passed', 'passed'])), 'completed');
  assert.equal(foldStepsToExecutionStatus(make(['passed', 'locked'])), 'submitted', 'a passed step plus a not-yet-unlocked step is never completed');
  assert.equal(foldStepsToExecutionStatus(make(['canceled', 'locked'])), 'canceled');
  assert.equal(foldStepsToExecutionStatus(make(['awaiting_approval', 'locked'])), 'input_required');
  assert.equal(foldStepsToExecutionStatus(make(['passed', 'blocked'])), 'input_required');
  assert.equal(foldStepsToExecutionStatus(make(['running', 'locked'])), 'working');
  assert.equal(foldStepsToExecutionStatus(make(['checking', 'locked'])), 'working');
  assert.equal(foldStepsToExecutionStatus(make(['locked', 'locked'])), 'submitted');
  assert.equal(foldStepsToExecutionStatus(make(['running', 'locked']), { hasPendingProcessRequest: true }), 'input_required');
  assert.equal(foldStepsToExecutionStatus([]), 'submitted');
  assert.equal(foldStepsToExecutionStatus(make(['running', 'locked']), {
    currentAttempt: { submissionStatus: 'submission_unknown', executionStatus: 'unknown' },
  }), 'input_required');
});

test('isMultiStepJob distinguishes a step-bearing job from a legacy single-step job', () => {
  assert.equal(isMultiStepJob({ steps: [{}] }), true);
  assert.equal(isMultiStepJob({ steps: [] }), false);
  assert.equal(isMultiStepJob({}), false);
  assert.equal(isMultiStepJob(null), false);
  assert.equal(isMultiStepJob(undefined), false);
});

// ---------------------------------------------------------------------------------------------
// 2. The three-gate funnel short-circuits in the documented order.
// ---------------------------------------------------------------------------------------------

test('a script failure bounces back to running and never enters the checklist gate', () => {
  let steps = initOne({ script: { maxBounces: 2 }, checklist: { maxRevisions: 2 }, rubric: { enforcement: 'observe' } });
  steps = apply(steps, 's1', { type: 'submit' }).steps;
  assert.equal(steps[0]!.gateStage, 'script');
  const r = apply(steps, 's1', { type: 'gate_bounce', note: 'audio missing' });
  steps = r.steps;
  assert.equal(r.eventType, 'step.bounced');
  assert.equal(steps[0]!.status, 'running');
  assert.equal(steps[0]!.scriptBounceCount, 1);
  assert.equal(steps[0]!.gateReceipts.checklist, undefined, 'checklist is never touched when script fails');
});

test('a checklist failure bounces back to running and never enters the rubric gate', () => {
  let steps = initOne({ script: { maxBounces: 2 }, checklist: { maxRevisions: 2 }, rubric: { enforcement: 'observe' } });
  steps = apply(steps, 's1', { type: 'submit' }).steps;
  steps = apply(steps, 's1', { type: 'gate_pass' }).steps; // script → checklist
  assert.equal(steps[0]!.gateStage, 'checklist');
  const r = apply(steps, 's1', { type: 'gate_bounce', note: '红线未过' });
  steps = r.steps;
  assert.equal(steps[0]!.status, 'running');
  assert.equal(steps[0]!.qaRevisionCount, 1);
  assert.equal(steps[0]!.gateReceipts.rubric, undefined, 'rubric is never touched when checklist fails');
});

test('an unconfigured gate is skipped automatically, and humanGate: false auto-passes', () => {
  // script + rubric, checklist missing → the checklist stage is skipped.
  let steps = initOne({ script: {}, rubric: { enforcement: 'observe' }, humanGate: false });
  steps = apply(steps, 's1', { type: 'submit' }).steps;
  assert.equal(steps[0]!.gateStage, 'script');
  steps = apply(steps, 's1', { type: 'gate_pass' }).steps;
  assert.equal(steps[0]!.gateStage, 'rubric', 'checklist is skipped because it is unconfigured');
  steps = apply(steps, 's1', { type: 'gate_pass' }).steps;
  assert.equal(steps[0]!.status, 'passed', 'humanGate: false auto-passes after the last auto gate');

  // No auto gates at all → submit goes straight to awaiting_approval when humanGate is true (needs a bound candidate).
  let human = initOne({ humanGate: true });
  human = apply(human, 's1', { type: 'submit', resultRevision: 'r', resultDigest: 'd' }).steps;
  assert.equal(human[0]!.status, 'awaiting_approval');
});

// ---------------------------------------------------------------------------------------------
// 3. rubric observe vs block.
// ---------------------------------------------------------------------------------------------

test('rubric observe records a non-blocking warning on bounce / lost session / gate error', () => {
  // bounce
  let b = initOne({ rubric: { enforcement: 'observe' }, humanGate: false });
  b = apply(b, 's1', { type: 'submit' }).steps;
  let r = apply(b, 's1', { type: 'gate_bounce', note: 'score 3/5' });
  assert.equal(r.steps[0]!.status, 'passed');
  assert.equal(r.steps[0]!.gateReceipts.rubricWarning?.reason, 'bounce');

  // lost session
  let lost = initOne({ rubric: { enforcement: 'observe' }, humanGate: false });
  lost = apply(lost, 's1', { type: 'submit' }).steps;
  r = apply(lost, 's1', { type: 'session_lost', role: 'evaluator' });
  assert.equal(r.steps[0]!.status, 'passed');
  assert.equal(r.steps[0]!.gateReceipts.rubricWarning?.reason, 'session_lost');

  // gate error
  let err = initOne({ rubric: { enforcement: 'observe' }, humanGate: false });
  err = apply(err, 's1', { type: 'submit' }).steps;
  r = apply(err, 's1', { type: 'gate_error', detail: 'parse failed' });
  assert.equal(r.steps[0]!.status, 'passed');
  assert.equal(r.steps[0]!.gateReceipts.rubricWarning?.reason, 'gate_error');
});

test('rubric block turns a lost session / exhausted bounce into blocked', () => {
  let lost = initOne({ rubric: { enforcement: 'block' }, humanGate: false });
  lost = apply(lost, 's1', { type: 'submit' }).steps;
  let r = apply(lost, 's1', { type: 'session_lost', role: 'evaluator', detail: 'evaluator crashed' });
  assert.equal(r.steps[0]!.status, 'blocked');
  assert.equal(r.steps[0]!.blockedReason, 'session_lost');
  assert.equal(r.steps[0]!.blockedSessionRole, 'evaluator');

  let bounced = initOne({ rubric: { enforcement: 'block', maxBounces: 0 }, humanGate: false });
  bounced = apply(bounced, 's1', { type: 'submit' }).steps;
  r = apply(bounced, 's1', { type: 'gate_bounce', note: 'too low' });
  assert.equal(r.steps[0]!.status, 'blocked');
  assert.equal(r.steps[0]!.blockedReason, 'bounce_limit_exceeded');
  assert.equal(r.steps[0]!.rubricBounceCount, 1);
});

// ---------------------------------------------------------------------------------------------
// 4. session_lost → blocked and the three human recovery actions + rollback.
// ---------------------------------------------------------------------------------------------

test('executor / checker session_lost blocks, and retry / reset / takeover recover with the right facts', () => {
  // executor lost while running
  let executor = initOne({ script: { maxBounces: 2 } });
  executor = apply(executor, 's1', { type: 'session_lost', role: 'executor', detail: 'host restart' }).steps;
  assert.equal(executor[0]!.status, 'blocked');
  assert.equal(executor[0]!.blockedReason, 'session_lost');
  assert.equal(executor[0]!.blockedSessionRole, 'executor');

  const retried = apply(executor, 's1', { type: 'recover_retry', note: 'try again' }).steps;
  assert.equal(retried[0]!.status, 'running');
  assert.equal(retried[0]!.blockedReason, undefined);
  assert.equal(retried[0]!.blockedSessionRole, undefined);

  const resetResult = apply(executor, 's1', { type: 'recover_reset_session' });
  assert.equal(resetResult.steps[0]!.status, 'running');
  assert.equal(resetResult.resetSessionRole, 'executor');
  assert.equal(resetResult.eventType, 'step.session_reset');

  // checker lost while checking
  let checker = initOne({ checklist: {}, humanGate: false });
  checker = apply(checker, 's1', { type: 'submit' }).steps;
  checker = apply(checker, 's1', { type: 'session_lost', role: 'checker' }).steps;
  assert.equal(checker[0]!.status, 'blocked');
  assert.equal(checker[0]!.blockedSessionRole, 'checker');

  // takeover pass freezes artifacts, records the person, and unlocks the next step
  let takeover = initializeSteps(linearDefs([{ gates: { script: {} } }, { gates: {} }]), TS);
  takeover = apply(takeover, 's1', { type: 'session_lost', role: 'executor' }).steps;
  assert.equal(takeover[0]!.status, 'blocked');
  const takeoverResult = apply(takeover, 's1', {
    type: 'recover_takeover_pass', decidedBy: { kind: 'person', id: 'alice' },
    resultRevision: 'rev-9', resultDigest: 'dig-9', frozenArtifacts: [{ path: 'out.wav', digest: 'sha', size: 10 }],
  });
  assert.equal(takeoverResult.eventType, 'step.passed');
  assert.equal(takeoverResult.steps[0]!.status, 'passed');
  assert.equal(takeoverResult.steps[0]!.decidedBy?.kind, 'person');
  assert.deepEqual(takeoverResult.steps[0]!.frozenArtifacts, [{ path: 'out.wav', digest: 'sha', size: 10 }]);
  assert.equal(takeoverResult.steps[0]!.blockedReason, undefined);
  assert.equal(takeoverResult.unlockedStepId, 's2');
  assert.equal(takeoverResult.steps[1]!.status, 'running');
});

test('rollback_to_step only by a person, unfreezes the target and resets all later steps to locked', () => {
  // pass both steps first
  let steps = initializeSteps(linearDefs([{ gates: {} }, { gates: {} }]), TS);
  steps = apply(steps, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1', frozenArtifacts: [{ path: 'f1', digest: 'a', size: 1 }] }).steps;
  assert.deepEqual(statusesOf(steps), ['passed', 'running']);
  steps = apply(steps, 's2', { type: 'submit', resultRevision: 'r2', resultDigest: 'd2', frozenArtifacts: [{ path: 'f2', digest: 'b', size: 2 }] }).steps;
  assert.deepEqual(statusesOf(steps), ['passed', 'passed']);

  assert.throws(() => apply(steps, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'coach' } }), /only be requested by a person/);
  const r = apply(steps, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'person' } });
  steps = r.steps;
  assert.equal(r.eventType, 'step.rolled_back');
  assert.deepEqual(statusesOf(steps), ['running', 'locked']);
  assert.equal(steps[0]!.frozenArtifacts, undefined);
  assert.equal(steps[0]!.resultRevision, undefined);
  assert.deepEqual(steps[0]!.gateReceipts, {});
  assert.equal(steps[1]!.frozenArtifacts, undefined);
  assert.deepEqual(steps[1]!.gateReceipts, {});
  assert.equal(steps[1]!.startedAt, undefined);
});

// ---------------------------------------------------------------------------------------------
// 5. workflow.json v2 parsing plus v1 backward compatibility.
// ---------------------------------------------------------------------------------------------

const digitalHumanWorkflow = {
  schemaVersion: 2,
  sessions: {
    executor: { roleId: 'digital-human-video' },
    checker: { routingProfile: 'cross_model_checker', blind: true },
    evaluator: { routingProfile: 'rubric_evaluator', rubricPath: 'rubric.json' },
  },
  steps: [
    {
      id: 'clone_audio', title: '获取并验证克隆音频', submitMode: 'turn_end', promptTemplate: 'prompts/step1-clone-audio.md',
      requiredArtifacts: ['audio/cloned.wav'],
      gates: { script: { checks: ['S1_audio_exists_and_valid'], maxBounces: 2 }, checklist: null, rubric: null, humanGate: false },
    },
    {
      id: 'drive_avatar', title: '驱动数字人生成口播视频', dependsOn: ['clone_audio'], submitMode: 'turn_end',
      promptTemplate: 'prompts/step2-drive-avatar.md', injectArtifactsFrom: ['clone_audio'], requiredArtifacts: ['video/avatar_raw.mp4'],
      gates: { script: { checks: ['S2_video_duration_and_codec'], maxBounces: 2 }, checklist: { checklistRefs: ['C1..C4'], maxRevisions: 2 }, rubric: { dimensions: ['lip_sync', 'expression'], enforcement: 'observe' }, humanGate: false },
    },
    {
      id: 'compose_final', title: '字幕排版与最终成片', dependsOn: ['drive_avatar'], submitMode: 'ticket_submit',
      promptTemplate: 'prompts/step3-compose-final.md', injectArtifactsFrom: ['clone_audio', 'drive_avatar'], requiredArtifacts: ['output/final.mp4'],
      gates: { script: { checks: ['S3_final_export_spec'], maxBounces: 2 }, checklist: { checklistRefs: ['C5..C8'], maxRevisions: 2 }, rubric: { dimensions: ['overall_quality', 'subtitle_readability'], enforcement: 'observe' }, humanGate: true },
    },
  ],
};

test('workflow.json v2 (digital-human 3-step sample) parses with sessions, steps and linear dependsOn', () => {
  const parsed = stepWorkflowSchema.parse(digitalHumanWorkflow);
  assert.equal(parsed.schemaVersion, 2);
  assert.equal(parsed.sessions?.evaluator?.rubricPath, 'rubric.json');
  assert.deepEqual(parsed.steps.map(step => step.id), ['clone_audio', 'drive_avatar', 'compose_final']);
  assert.deepEqual(parsed.steps[1]!.dependsOn, ['clone_audio']);
  assert.deepEqual(parsed.steps[2]!.injectArtifactsFrom, ['clone_audio', 'drive_avatar']);
  assert.equal(parsed.steps[0]!.gates?.checklist, null, 'a null gate is accepted and means "not configured"');
  assert.equal(parsed.steps[2]!.submitMode, 'ticket_submit');
  const viaUnion = anyWorkflowSchema.parse(digitalHumanWorkflow);
  assert.equal(viaUnion.schemaVersion, 2);
});

test('workflow v2 rejects an unknown dependency, non-linear chain, cycle, fan-out and a forward injectArtifactsFrom', () => {
  const base = (steps: unknown[]) => ({ schemaVersion: 2, steps });
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', gates: { humanGate: false } },
    { id: 'b', title: 'B', dependsOn: ['ghost'], gates: { humanGate: false } },
  ])), /Unknown dependency 'ghost'/);
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', gates: { humanGate: false } },
    { id: 'b', title: 'B', gates: { humanGate: false } },
  ])), /must depend on exactly its previous step 'a'/);
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', dependsOn: ['b'], gates: { humanGate: false } },
    { id: 'b', title: 'B', gates: { humanGate: false } },
  ])), /First step 'a' must not declare dependsOn/, 'a cycle is rejected');
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', gates: { humanGate: false } },
    { id: 'b', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
    { id: 'c', title: 'C', dependsOn: ['a', 'b'], gates: { humanGate: false } },
  ])), /must depend on exactly its previous step 'b'/, 'fan-out is rejected');
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', injectArtifactsFrom: ['b'], gates: { humanGate: false } },
    { id: 'b', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
  ])), /may only reference a prior step/);
  assert.throws(() => stepWorkflowSchema.parse(base([
    { id: 'a', title: 'A', gates: { humanGate: false } },
    { id: 'a', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
  ])), /Duplicate step id: a/);
});

test('the real pr-delivery workflow is a first-class v2 asset and no role carries workflow.json', async () => {
  const record = await readWorkflow([resolve(import.meta.dirname, '../../..')], 'pr-delivery');
  assert.equal(record.relativePath, '.1agents/workflows/pr-delivery.json');
  assert.equal(record.workflow.schemaVersion, 2);
  // `stepWorkflowSchema` (the v2 branch) is the only accepted first-class shape.
  assert.equal(stepWorkflowSchema.parse(record.workflow).schemaVersion, 2);

  // A COMPLETE v1 micro-DAG is a valid internal check graph (the union still accepts it) but is NOT a
  // first-class workflow asset: `stepWorkflowSchema` must reject it outright.
  const fullV1 = {
    schemaVersion: 1,
    entry: 'implement',
    nodes: [
      { id: 'learnings_lookup', type: 'learnings_lookup', checks: ['learnings_lookup'] },
      { id: 'implement', type: 'executor_turn', dependsOn: ['learnings_lookup'], requireTicketSubmit: false },
      { id: 'l1_gate', type: 'program_check', checks: ['l1_deterministic'], dependsOn: ['implement'] },
      { id: 'draft_pr', type: 'executor_turn', dependsOn: ['l1_gate'], when: 'checks_passed' },
      { id: 'cross_model_cr', type: 'qa_session_review', dependsOn: ['draft_pr'], when: 'checks_passed' },
      { id: 'rubric_observe', type: 'qa_rubric_observe', dependsOn: ['cross_model_cr'], when: 'cr_passed', continueSessionFrom: 'cross_model_cr' },
      { id: 'ready_for_human', type: 'ticket_apply_review', dependsOn: ['cross_model_cr'] },
    ],
    cycles: {
      programBounce: { from: 'l1_gate', to: 'implement', when: 'block_failed' },
      qaRevise: { from: 'cross_model_cr', to: 'implement', when: 'verdict_revise' },
    },
    policies: {
      trial: { maxProgramBounces: 1, maxQaRevisions: 2, enforceObserveAsBlock: false, requireQa: true, collectProposals: true, allowExternalHandoff: false },
      formal: { maxProgramBounces: 2, maxQaRevisions: 5, enforceObserveAsBlock: true, requireQa: true, collectProposals: false, allowExternalHandoff: true },
    },
  };
  assert.equal(workflowSchema.parse(fullV1).schemaVersion, 1, 'the complete v1 graph is valid as a check graph');
  assert.equal(anyWorkflowSchema.parse(fullV1).schemaVersion, 1, 'the internal union still accepts the v1 primitive');
  assert.equal(stepWorkflowSchema.safeParse(fullV1).success, false, 'a v1 micro-DAG is not a first-class workflow asset');
  await assert.rejects(readFile(join(roleDir, 'workflow.json'), 'utf8'), /ENOENT/);
});

// ---------------------------------------------------------------------------------------------
// 6. JobLedger: step init, transition events, companion sessions, and legacy compatibility.
// ---------------------------------------------------------------------------------------------

function ledgerFixture() {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  const prepared = ledger.prepare({ originSessionId: 'root', targetSnapshot: { targetId: 'dsh-host' }, input: {} });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: 'run-1' }, { executionStatus: 'working' });
  return { ledger, saved: () => saved, jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

test('JobLedger initializes steps, records step events, folds status, and updates companion sessions', () => {
  const f = ledgerFixture();
  const defs: StepDefinition[] = linearDefs([{ gates: { script: { maxBounces: 2 }, checklist: { maxRevisions: 2 } } }, { gates: {} }]);
  const initialized = f.ledger.initializeJobSteps('root', f.jobId, defs);
  assert.equal(initialized.steps?.length, 2);
  assert.equal(initialized.currentStepId, 's1');
  assert.deepEqual(statusesOf(initialized.steps!), ['running', 'locked']);
  assert.equal(initialized.executionStatus, 'working');
  assert.ok(f.ledger.events('root', f.jobId).some(event => event.type === 'step.unlocked'));

  // submit → checking (script)
  let r = f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'submit' });
  assert.equal(r.eventType, 'step.checking');
  assert.equal(f.ledger.get('root', f.jobId).steps?.[0]?.status, 'checking');
  assert.ok(f.ledger.events('root', f.jobId).some(event => event.type === 'step.checking'));

  // script pass → checking (checklist) records step.gate_passed
  r = f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'gate_pass' });
  assert.equal(r.eventType, 'step.gate_passed');
  assert.equal(f.ledger.get('root', f.jobId).steps?.[0]?.gateStage, 'checklist');

  // checklist pass → (humanGate false, no more gates) passed, unlocking s2
  r = f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'gate_pass' });
  assert.equal(r.eventType, 'step.passed');
  assert.equal(r.unlockedStepId, 's2');
  const after = f.ledger.get('root', f.jobId);
  assert.deepEqual(statusesOf(after.steps!), ['passed', 'running']);
  assert.equal(after.currentStepId, 's2');
  assert.equal(after.executionStatus, 'working');
  const types = f.ledger.events('root', f.jobId).map(event => event.type);
  assert.ok(types.includes('step.gate_passed'));
  assert.ok(types.includes('step.passed'));
  assert.equal(types.filter(type => type === 'step.unlocked').length >= 2, true);

  // companion session update
  const session = f.ledger.updateCompanionSession('root', f.jobId, 'executor', { status: 'active', sessionId: 'sess-exec' });
  assert.equal(session.status, 'active');
  assert.equal(f.ledger.get('root', f.jobId).sessions?.executor?.status, 'active');
  assert.equal(f.ledger.get('root', f.jobId).sessions?.executor?.sessionId, 'sess-exec');
  assert.ok(f.ledger.events('root', f.jobId).some(event => event.type === 'session.updated'));

  // persisted facts survive a restart
  const restored = new JobLedger(f.saved(), () => {});
  assert.equal(restored.get('root', f.jobId).steps?.[0]?.status, 'passed');
  assert.equal(restored.get('root', f.jobId).sessions?.executor?.status, 'active');
});

test('JobLedger blocks on a lost checker session and folds awaiting_approval / blocked into input_required', () => {
  const f = ledgerFixture();
  f.ledger.initializeJobSteps('root', f.jobId, linearDefs([{ gates: { checklist: {}, humanGate: false } }]));
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'submit' });
  assert.equal(f.ledger.get('root', f.jobId).executionStatus, 'working');
  const r = f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'session_lost', role: 'checker' });
  assert.equal(r.eventType, 'step.blocked');
  const blocked = f.ledger.get('root', f.jobId);
  assert.equal(blocked.steps?.[0]?.blockedReason, 'session_lost');
  assert.equal(blocked.executionStatus, 'input_required');

  const recovered = f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'recover_retry' });
  assert.equal(recovered.resetSessionRole, undefined);
  assert.equal(f.ledger.get('root', f.jobId).executionStatus, 'working');
});

test('a legacy 1-step ledger (no steps/sessions fields) loads with zero migration and unchanged behavior', () => {
  const f = ledgerFixture();
  const state = f.saved()!;
  assert.equal(state.jobs[f.jobId]!.steps, undefined);
  assert.equal(state.jobs[f.jobId]!.sessions, undefined);
  assert.equal(state.jobs[f.jobId]!.currentStepId, undefined);
  assert.equal(state.attempts[f.attemptId]!.stepId, undefined);

  const restored = new JobLedger(state, () => {});
  const view = restored.get('root', f.jobId);
  assert.equal(view.executionStatus, 'working', 'legacy status still derives from the current attempt');
  assert.equal(view.steps, undefined);
  // A continue still works on the legacy job.
  const next = restored.prepare({ originSessionId: 'root', jobId: f.jobId, targetSnapshot: { targetId: 'dsh-host' }, input: {} });
  assert.equal(next.attempt.stepId, undefined);
  // A step transition on a job without steps is a clear failure, not a crash.
  assert.throws(() => restored.transitionJobStep('root', f.jobId, 's1', { type: 'submit' }), /no steps/);
});

// ---------------------------------------------------------------------------------------------
// 7. projectDelegationMirror folds multi-step state and never leaks `completed` prematurely.
// ---------------------------------------------------------------------------------------------

const mirrorJob = (steps: StepRecord[] | undefined) => ({
  jobId: 'job-1', targetId: 'dsh-host', updatedAt: TS, ...(steps ? { steps } : {}),
});
const mirrorAttempt = { attemptId: 'att-1', executionStatus: 'completed' as const, updatedAt: TS };
const withStatuses = (statuses: StepStatus[]): StepRecord[] => {
  const steps = initializeSteps(statuses.map((_, index) => ({ stepId: `s${index + 1}`, title: `S${index + 1}`, dependsOn: index === 0 ? [] : [`s${index}`], gates: { humanGate: false } })), TS);
  statuses.forEach((status, index) => { steps[index]!.status = status; });
  return steps;
};

test('projectDelegationMirror never reports completed while a later step is unfinished', () => {
  // Step 1's attempt is completed but step 2 is still running → L0 must be running, not completed.
  const running = projectDelegationMirror({ job: mirrorJob(withStatuses(['passed', 'running'])), attempt: mirrorAttempt });
  assert.equal(running.status, 'running');

  // Step 1 passed, step 2 not even unlocked → still not completed (queued).
  const queued = projectDelegationMirror({ job: mirrorJob(withStatuses(['passed', 'locked'])), attempt: mirrorAttempt });
  assert.equal(queued.status, 'queued');

  // awaiting_approval / blocked → waiting_for_user.
  assert.equal(projectDelegationMirror({ job: mirrorJob(withStatuses(['awaiting_approval', 'locked'])), attempt: mirrorAttempt }).status, 'waiting_for_user');
  assert.equal(projectDelegationMirror({ job: mirrorJob(withStatuses(['blocked', 'locked'])), attempt: mirrorAttempt }).status, 'waiting_for_user');

  // pending process request on a running step → waiting_for_user.
  assert.equal(projectDelegationMirror({ job: mirrorJob(withStatuses(['running', 'locked'])), attempt: mirrorAttempt, pendingApprovalId: 'pr-1' }).status, 'waiting_for_user');

  // All steps passed → completed.
  assert.equal(projectDelegationMirror({ job: mirrorJob(withStatuses(['passed', 'passed'])), attempt: mirrorAttempt }).status, 'completed');
});

test('projectDelegationMirror keeps the legacy attempt-status behavior when there are no steps', () => {
  assert.equal(projectDelegationMirror({ job: mirrorJob(undefined), attempt: { attemptId: 'att-1', executionStatus: 'completed', updatedAt: TS } }).status, 'completed');
  assert.equal(projectDelegationMirror({ job: mirrorJob([]), attempt: { attemptId: 'att-1', executionStatus: 'working', updatedAt: TS } }).status, 'running');
});

// ---------------------------------------------------------------------------------------------
// 8. Ticket stepId partition and progressive disclosure.
// ---------------------------------------------------------------------------------------------

test('viewTicketForStep hides other steps while keeping the whole-ticket view when stepId is omitted', () => {
  const { ticket } = openTicket('role', 'case', undefined, {
    selfChecks: [
      { id: 'A1', kind: 'self', severity: 'must', rule: 'step 1 rule', stepId: 's1' },
      { id: 'B1', kind: 'self', severity: 'must', rule: 'step 2 rule', stepId: 's2' },
    ],
  });
  applyChecks(ticket, [{ itemId: 'P1', pass: false, evidence: [] }], { stepId: 's1' });
  applyChecks(ticket, [{ itemId: 'P2', pass: false, evidence: [] }], { stepId: 's2' });
  assert.deepEqual(ticket.items.map(item => [item.id, item.stepId]), [['P1-P1', 's1'], ['P1-P2', 's2']]);

  const s1View = viewTicketForStep(ticket, 's1');
  assert.deepEqual(s1View.selfChecks?.map(check => check.id), ['A1']);
  assert.deepEqual(s1View.items.map(item => item.id), ['P1-P1'], 'step 1 view cannot see step 2 items');
  assert.equal(s1View.items.some(item => item.stepId === 's2'), false);

  const s2View = viewTicketForStep(ticket, 's2');
  assert.deepEqual(s2View.selfChecks?.map(check => check.id), ['B1']);
  assert.deepEqual(s2View.items.map(item => item.id), ['P1-P2']);

  // Without a stepId the whole ticket is returned unchanged (old behavior).
  assert.deepEqual(viewTicketForStep(ticket), ticket);

  // The pending helpers honor stepId too.
  assert.deepEqual(pendingItems(ticket, 's1').map(item => item.id), ['P1-P1']);
  assert.deepEqual(pendingSelfChecks(ticket, 's2').map(check => check.id), ['B1']);
  assert.deepEqual(unsettledMust(ticket, 's1').map(item => item.id), ['P1-P1']);
  assert.equal(pendingItems(ticket).length, 2, 'omitting stepId keeps the legacy whole-ticket result');
});

test('applyReview tags raised items with stepId for per-step disclosure', () => {
  const { ticket } = openTicket('role', 'case', undefined, { selfChecks: [{ id: 'A1', kind: 'self', severity: 'must', rule: 'r', stepId: 's1' }] });
  applyChecks(ticket, [{ itemId: 'P1', pass: true, evidence: [] }]); // → in_review
  applyReview(ticket, { verdict: 'revise', summary: '再改', scores: { x: 3 }, issues: [{ where: 'w', problem: 'p', suggestion: 's', severity: 'must' }] }, undefined, { stepId: 's1' });
  const qaItem = ticket.items.find(item => item.source === 'qa');
  assert.equal(qaItem?.stepId, 's1');
  assert.deepEqual(viewTicketForStep(ticket, 's2').items, [], 'step 2 sees no QA item raised against step 1');
  assert.deepEqual(viewTicketForStep(ticket, 's1').items.map(item => item.id), ['Q1-1']);
});

// =============================================================================================
// Round 2 CR fixes (must fail against bbb2e52b).
// =============================================================================================

// M1 — rubric observe only tolerates the evaluator; executor/checker always block.
test('M1: rubric observe tolerates only evaluator session_lost; executor/checker always block', () => {
  const rubricChecking = () => apply(initOne({ rubric: { enforcement: 'observe' }, humanGate: false }), 's1', { type: 'submit' }).steps;

  const executor = apply(rubricChecking(), 's1', { type: 'session_lost', role: 'executor', detail: 'host restart' });
  assert.equal(executor.steps[0]!.status, 'blocked', 'executor loss in rubric observe must block, never pass');
  assert.equal(executor.steps[0]!.blockedReason, 'session_lost');
  assert.equal(executor.steps[0]!.blockedSessionRole, 'executor');
  assert.equal(executor.steps[0]!.gateReceipts.rubricWarning, undefined);

  const checker = apply(rubricChecking(), 's1', { type: 'session_lost', role: 'checker' });
  assert.equal(checker.steps[0]!.status, 'blocked', 'checker loss in rubric observe must block');
  assert.equal(checker.steps[0]!.blockedSessionRole, 'checker');

  const evaluator = apply(rubricChecking(), 's1', { type: 'session_lost', role: 'evaluator' });
  assert.equal(evaluator.steps[0]!.status, 'passed', 'only the evaluator loss is downgraded to a non-blocking warning');
  assert.equal(evaluator.steps[0]!.gateReceipts.rubricWarning?.reason, 'session_lost');

  // executor lost while merely running still blocks (any stage).
  const runningExecutor = apply(initOne({ script: {} }), 's1', { type: 'session_lost', role: 'executor' }).steps;
  assert.equal(runningExecutor[0]!.status, 'blocked');
});

// M2 — gate_error must validate the current stage before the observe downgrade.
test('M2: gate_error with a forged stage is rejected and cannot skip the script gate', () => {
  let steps = initOne({ script: { checks: ['a'], maxBounces: 2 }, rubric: { enforcement: 'observe' }, humanGate: false });
  steps = apply(steps, 's1', { type: 'submit' }).steps;
  assert.equal(steps[0]!.gateStage, 'script');
  assert.throws(() => apply(steps, 's1', { type: 'gate_error', stage: 'rubric' }),
    /gate_error stage mismatch: expected 'script', got 'rubric'/);
  assert.equal(steps[0]!.gateStage, 'script', 'the script gate was not skipped');

  const blocked = apply(steps, 's1', { type: 'gate_error' });
  assert.equal(blocked.steps[0]!.status, 'blocked');
  assert.equal(blocked.steps[0]!.blockedReason, 'gate_error');
});

// M3 — awaiting_approval is unreachable without a bound non-empty candidate.
test('M3: humanGate awaiting_approval requires a non-empty candidate; humanGate:false stays lightweight', () => {
  assert.throws(() => apply(initOne({ humanGate: true }), 's1', { type: 'submit' }),
    /must provide non-empty resultRevision and resultDigest/);
  assert.throws(() => apply(initOne({ humanGate: true }), 's1', { type: 'submit', resultRevision: '  ', resultDigest: 'd' }),
    /resultRevision must be a non-empty string/);
  assert.throws(() => apply(initOne({ humanGate: true }), 's1', { type: 'submit', resultRevision: 'r', resultDigest: '   ' }),
    /resultDigest must be a non-empty string/);

  // Reaching awaiting via the gate funnel also requires the candidate.
  let gateFlow = apply(initOne({ script: {}, humanGate: true }), 's1', { type: 'submit' }).steps;
  assert.throws(() => apply(gateFlow, 's1', { type: 'gate_pass' }), /must provide non-empty resultRevision and resultDigest/);

  let okFlow = apply(initOne({ script: {}, humanGate: true }), 's1', { type: 'submit' }).steps;
  const ok = apply(okFlow, 's1', { type: 'gate_pass', resultRevision: 'r', resultDigest: 'd' });
  assert.equal(ok.steps[0]!.status, 'awaiting_approval');

  // A lightweight humanGate:false step may omit the candidate.
  let light = apply(initOne({ script: {}, humanGate: false }), 's1', { type: 'submit' }).steps;
  assert.equal(apply(light, 's1', { type: 'gate_pass' }).steps[0]!.status, 'passed');
});

// M4 — step-scoped ticket submission is not dead-locked by a later step's self-checks.
test('M4: submitTicket / ticket_submit honor stepId, so step 1 is not dead-locked by step 2', () => {
  const selfChecks = [
    { id: 'A1', kind: 'self' as const, severity: 'must' as const, rule: 'step-1 rule', stepId: 's1' },
    { id: 'B1', kind: 'self' as const, severity: 'must' as const, rule: 'step-2 rule', stepId: 's2' },
  ];
  const { ticket } = openTicket('role', 'case', undefined, { selfChecks });
  ticket.selfChecks!.find(check => check.id === 'A1')!.state = 'pass';
  assert.throws(() => submitTicket(ticket), /B1/, 'omitting stepId still validates the whole ticket (legacy behavior)');
  const changes = submitTicket(ticket, ticket.round, 'executor', 's1');
  assert.equal(ticket.status, 'ready_for_review');
  assert.ok(changes.some(change => change.type === 'ticket.submitted' && (change.data as { stepId?: string }).stepId === 's1'));

  // Through the RPC on a legacy single-step job: omitting stepId keeps whole-ticket validation, and a fabricated
  // stepId is forbidden (single-step jobs have no current step). Multi-step auto-binding is covered by M6 below.
  const f = ledgerFixture();
  invokeTicket(f.ledger, 'ticket_open', { originSessionId: 'root', jobId: f.jobId, roleId: 'role', caseId: 'demo', selfChecks });
  invokeTicket(f.ledger, 'ticket_self_check', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', checkId: 'A1', status: 'pass', note: 'done s1' });
  assert.throws(() => invokeTicket(f.ledger, 'ticket_submit', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session' }), /B1/);
  assert.throws(() => invokeTicket(f.ledger, 'ticket_submit', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', stepId: 's1' }), /单步任务不能指定 stepId/);
});

// M5 — recovery / rollback reset the local bounce budget.
test('M5: recover_retry / recover_reset_session reset bounce counters and grant a fresh retry budget', () => {
  // maxBounces 1: first bounce returns to running, second exceeds → blocked.
  let steps = apply(initOne({ script: { maxBounces: 1 }, humanGate: false }), 's1', { type: 'submit' }).steps;
  steps = apply(steps, 's1', { type: 'gate_bounce' }).steps;
  assert.equal(steps[0]!.status, 'running');
  assert.equal(steps[0]!.scriptBounceCount, 1);
  steps = apply(steps, 's1', { type: 'submit' }).steps;
  steps = apply(steps, 's1', { type: 'gate_bounce' }).steps;
  assert.equal(steps[0]!.status, 'blocked');
  assert.equal(steps[0]!.scriptBounceCount, 2);
  const attemptsAfterBlock = steps[0]!.attemptCount;

  const retried = apply(steps, 's1', { type: 'recover_retry' });
  assert.equal(retried.steps[0]!.status, 'running');
  assert.deepEqual([retried.steps[0]!.scriptBounceCount, retried.steps[0]!.qaRevisionCount, retried.steps[0]!.rubricBounceCount], [0, 0, 0]);
  assert.equal(retried.steps[0]!.attemptCount, attemptsAfterBlock + 1);
  // A fresh budget means it can now sustain up to the limit again without blocking.
  let fresh = apply(retried.steps, 's1', { type: 'submit' }).steps;
  fresh = apply(fresh, 's1', { type: 'gate_bounce' }).steps;
  assert.equal(fresh[0]!.status, 'running', 'after reset the first bounce is allowed again');
  assert.equal(fresh[0]!.scriptBounceCount, 1);

  // recover_reset_session resets the counters too.
  const reset = apply(steps, 's1', { type: 'recover_reset_session' });
  assert.deepEqual([reset.steps[0]!.scriptBounceCount, reset.steps[0]!.attemptCount], [0, attemptsAfterBlock + 1]);
});

test('M5: rollback_to_step accepts passed or blocked and clears bounce counters on the target and later steps', () => {
  // rollback a blocked step
  let blocked = apply(initOne({ script: { maxBounces: 0 }, humanGate: false }), 's1', { type: 'submit' }).steps;
  blocked = apply(blocked, 's1', { type: 'gate_bounce' }).steps;
  assert.equal(blocked[0]!.status, 'blocked');
  const rbBlocked = apply(blocked, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'person' } });
  assert.equal(rbBlocked.steps[0]!.status, 'running');
  assert.equal(rbBlocked.steps[0]!.scriptBounceCount, 0);
  assert.equal(rbBlocked.steps[0]!.blockedReason, undefined);

  // rollback a passed step and reset a later blocked step's counters
  let steps = initializeSteps(linearDefs([{ gates: {} }, { gates: { script: { maxBounces: 0 } } }]), TS);
  steps = apply(steps, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' }).steps;
  assert.deepEqual(statusesOf(steps), ['passed', 'running']);
  steps = apply(steps, 's2', { type: 'submit' }).steps;
  steps = apply(steps, 's2', { type: 'gate_bounce' }).steps;
  assert.equal(steps[1]!.status, 'blocked');
  assert.equal(steps[1]!.scriptBounceCount, 1);
  const rolledBack = apply(steps, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'person' } });
  assert.deepEqual(statusesOf(rolledBack.steps), ['running', 'locked']);
  assert.equal(rolledBack.steps[0]!.scriptBounceCount, 0);
  assert.equal(rolledBack.steps[1]!.scriptBounceCount, 0);
  assert.equal(rolledBack.steps[1]!.attemptCount, 0);
});

// S3 — gate_bounce counts an execution attempt.
test('S3: gate_bounce returning to running increments attemptCount', () => {
  let steps = apply(initOne({ script: { maxBounces: 2 }, humanGate: false }), 's1', { type: 'submit' }).steps;
  const before = steps[0]!.attemptCount;
  const bounced = apply(steps, 's1', { type: 'gate_bounce' });
  assert.equal(bounced.steps[0]!.status, 'running');
  assert.equal(bounced.steps[0]!.attemptCount, before + 1);
});

// S1 — step definitions are validated; a raw StepRecord[] cannot be persisted.
test('S1: prepare validates stepDefinitions and ignores an unsupported raw steps[] backdoor', () => {
  const ledger = new JobLedger(undefined, () => {});
  assert.throws(() => ledger.prepare({
    originSessionId: 'root', targetSnapshot: { targetId: 't' }, input: {},
    stepDefinitions: [
      { stepId: 'a', title: 'A', gates: { humanGate: false } },
      { stepId: 'a', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
    ],
  }), StepOrchestrationError);

  const valid = ledger.prepare({
    originSessionId: 'root', targetSnapshot: { targetId: 't' }, input: {},
    stepDefinitions: [
      { stepId: 'a', title: 'A', gates: { humanGate: false } },
      { stepId: 'b', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
    ],
  });
  const view = ledger.get('root', valid.job.jobId);
  assert.equal(view.steps?.length, 2);
  assert.equal(view.currentStepId, 'a');

  const sneaky = ledger.prepare({
    originSessionId: 'root', targetSnapshot: { targetId: 't2' }, input: {},
    steps: [{ stepId: 'x', title: 'X', dependsOn: [], submitMode: 'turn_end', gates: { humanGate: false }, status: 'passed', attemptCount: 1,
      scriptBounceCount: 0, qaRevisionCount: 0, rubricBounceCount: 0, gateReceipts: {}, updatedAt: TS }],
  } as unknown as Parameters<JobLedger['prepare']>[0]);
  assert.equal(ledger.get('root', sneaky.job.jobId).steps, undefined, 'a raw steps[] must not be persisted past validation');
});

// S2 — a pending human request on the current attempt survives the multi-step fold.
test('S2: refresh() keeps input_required when the current attempt has a pending request', () => {
  const f = ledgerFixture();
  f.ledger.initializeJobSteps('root', f.jobId, linearDefs([{ gates: { script: {} } }, { gates: {} }]));
  assert.equal(f.ledger.get('root', f.jobId).executionStatus, 'working');
  f.ledger.observe(f.attemptId, { executionStatus: 'input_required' });
  assert.equal(f.ledger.get('root', f.jobId).executionStatus, 'input_required', 'a pending request must not fold back to working');
  // A later step transition also preserves the pending request by default.
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'submit' });
  assert.equal(f.ledger.get('root', f.jobId).executionStatus, 'input_required');
});

// =============================================================================================
// Round 3 CR fixes (must fail against 84cf613d).
// =============================================================================================

// M4 — all three step-scoped submission bypasses are closed.
test('M4 (Round 3): fabricated / legacy / non-current stepId bypasses all fail closed', () => {
  const isTicketError = (pattern: RegExp) => (error: unknown) => error instanceof TicketError && pattern.test((error as Error).message);

  // (1) pure function: a fabricated step id on a ticket that declares real steps is rejected.
  const scoped = openTicket('role', 'case', undefined, { selfChecks: [{ id: 'A1', kind: 'self', severity: 'must', rule: 'r', stepId: 's1' }] }).ticket;
  assert.throws(() => submitTicket(scoped, scoped.round, 'executor', 'totally-bogus-step'), isTicketError(/不是本任务的合法步骤/));

  // (2) legacy ticket with NO stepId anywhere: a global required self-check still blocks a step-scoped submit.
  const legacy = openTicket('role', 'case', undefined, { selfChecks: [{ id: 'G1', kind: 'self', severity: 'must', rule: 'global' }] }).ticket;
  assert.throws(() => submitTicket(legacy, legacy.round, 'executor', 's1'), /G1/, 'a global (step-less) required check still blocks');

  // (3) RPC: a forged stepId is rejected, and a non-current stepId is rejected after advancing.
  const selfChecks = [
    { id: 'A1', kind: 'self' as const, severity: 'must' as const, rule: 's1 rule', stepId: 's1' },
    { id: 'B1', kind: 'self' as const, severity: 'must' as const, rule: 's2 rule', stepId: 's2' },
  ];
  const f = ledgerFixture();
  f.ledger.initializeJobSteps('root', f.jobId, linearDefs([{ gates: { script: {} } }, { gates: {} }]));
  invokeTicket(f.ledger, 'ticket_open', { originSessionId: 'root', jobId: f.jobId, roleId: 'role', caseId: 'demo', selfChecks });
  assert.throws(() => invokeTicket(f.ledger, 'ticket_submit', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', stepId: 'not-a-real-step' }), isTicketError(/必须是当前步/));
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'submit' });
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'gate_pass' });
  assert.equal(f.ledger.get('root', f.jobId).currentStepId, 's2');
  assert.throws(() => invokeTicket(f.ledger, 'ticket_submit', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', stepId: 's1' }), isTicketError(/必须是当前步/));
});

// M6 — the executor surface auto-binds job.currentStepId without any tool signature change.
test('M6: ticket tools auto-bind job.currentStepId; show is step-scoped; cross-step edits are refused', () => {
  const selfChecks = [
    { id: 'A1', kind: 'self' as const, severity: 'must' as const, rule: 's1 rule', stepId: 's1' },
    { id: 'B1', kind: 'self' as const, severity: 'must' as const, rule: 's2 rule', stepId: 's2' },
  ];
  const f = ledgerFixture();
  f.ledger.initializeJobSteps('root', f.jobId, linearDefs([{ gates: { script: {} } }, { gates: {} }]));
  assert.equal(f.ledger.get('root', f.jobId).currentStepId, 's1');
  invokeTicket(f.ledger, 'ticket_open', { originSessionId: 'root', jobId: f.jobId, roleId: 'role', caseId: 'demo', selfChecks });
  invokeTicket(f.ledger, 'ticket_self_check', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', checkId: 'A1', status: 'pass', note: 'ok' });

  // cross-step self-check refused (current step is s1, B1 belongs to s2)
  assert.throws(() => invokeTicket(f.ledger, 'ticket_self_check', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', checkId: 'B1', status: 'pass', note: 'x' }),
    (error: unknown) => error instanceof TicketError && /属于其他步骤/.test((error as Error).message));

  // show is step-scoped: only s1's self-check is visible
  const shown = invokeTicket(f.ledger, 'ticket_show', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session' }) as Ticket;
  assert.deepEqual(shown.selfChecks?.map(check => check.id), ['A1']);

  // submit with NO stepId auto-binds s1 and is not dead-locked by s2's pending self-check
  const submitted = invokeTicket(f.ledger, 'ticket_submit', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session' });
  assert.equal(submitted.status, 'ready_for_review');
  assert.ok(f.ledger.events('root', f.jobId).some(event => event.type === 'ticket.submitted' && (event.data as { stepId?: string }).stepId === 's1'));
});

test('M6 (SHOULD-3): ticket_mark refuses an item owned by another step', () => {
  const f = ledgerFixture();
  f.ledger.initializeJobSteps('root', f.jobId, linearDefs([{ gates: { script: {} } }, { gates: {} }])); // current step s1
  invokeTicket(f.ledger, 'ticket_open', { originSessionId: 'root', jobId: f.jobId, roleId: 'role', caseId: 'demo' });
  // File the program item against the CURRENT (running) step s1 — S4 forbids filing against a locked step.
  invokeTicket(f.ledger, 'ticket_checks', { originSessionId: 'root', jobId: f.jobId, results: [{ itemId: 'P1', pass: false, evidence: [] }], stepId: 's1' });
  // Advance s1 to passed so s2 becomes the current step; the item stays owned by s1 (not locked → still addressable).
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'submit' });
  f.ledger.transitionJobStep('root', f.jobId, 's1', { type: 'gate_pass' });
  assert.equal(f.ledger.get('root', f.jobId).currentStepId, 's2');
  invokeTicket(f.ledger, 'ticket_revise', { originSessionId: 'root', jobId: f.jobId, note: '打回' });
  assert.throws(() => invokeTicket(f.ledger, 'ticket_mark', { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', itemId: 'P1-P1', state: 'done', note: 'x' }),
    (error: unknown) => error instanceof TicketError && /属于其他步骤/.test((error as Error).message));
});

// SHOULD-1 — request_changes clears the stale candidate.
test('SHOULD-1: request_changes clears resultRevision/resultDigest so rework needs a fresh candidate', () => {
  let steps = apply(initOne({ humanGate: true }), 's1', {
    type: 'submit', resultRevision: 'r1', resultDigest: 'd1', frozenArtifacts: [{ path: 'f', digest: 'x', size: 1 }],
  }).steps;
  assert.equal(steps[0]!.status, 'awaiting_approval');
  const reworked = apply(steps, 's1', { type: 'request_changes', decidedBy: { kind: 'person' }, note: '改' }).steps;
  assert.equal(reworked[0]!.status, 'running');
  assert.equal(reworked[0]!.resultRevision, undefined);
  assert.equal(reworked[0]!.resultDigest, undefined);
  assert.equal(reworked[0]!.frozenArtifacts, undefined);
  assert.throws(() => apply(reworked, 's1', { type: 'submit' }), /must provide non-empty resultRevision and resultDigest/);
});

// SHOULD-2 — prepare seeding records step.unlocked.
test('SHOULD-2: prepare({ stepDefinitions }) records a step.unlocked audit event', () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({
    originSessionId: 'root', targetSnapshot: { targetId: 't' }, input: {},
    stepDefinitions: [
      { stepId: 'a', title: 'A', gates: { humanGate: false } },
      { stepId: 'b', title: 'B', dependsOn: ['a'], gates: { humanGate: false } },
    ],
  });
  const types = ledger.events('root', prepared.job.jobId).map(event => event.type);
  assert.ok(types.includes('job.created'));
  assert.ok(types.includes('step.unlocked'));
  assert.equal(ledger.get('root', prepared.job.jobId).currentStepId, 'a');
});

// SHOULD-4 — recovery clears stale gate receipts and the expired candidate.
test('SHOULD-4: recover_retry / recover_reset_session clear gateReceipts and stale candidate', () => {
  let steps = apply(initOne({ script: { maxBounces: 0 }, humanGate: false }), 's1', { type: 'submit', resultRevision: 'r', resultDigest: 'd' }).steps;
  steps = apply(steps, 's1', { type: 'gate_bounce' }).steps;
  assert.equal(steps[0]!.status, 'blocked');
  assert.ok(steps[0]!.gateReceipts.script, 'the bounce left a script receipt');
  const retried = apply(steps, 's1', { type: 'recover_retry' }).steps;
  assert.deepEqual(retried[0]!.gateReceipts, {});
  assert.equal(retried[0]!.resultRevision, undefined);
  assert.equal(retried[0]!.frozenArtifacts, undefined);
  const reset = apply(steps, 's1', { type: 'recover_reset_session' }).steps;
  assert.deepEqual(reset[0]!.gateReceipts, {});
  assert.equal(reset[0]!.resultDigest, undefined);
});
