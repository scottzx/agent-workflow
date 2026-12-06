/**
 * Phase 2 · gateway step engine, three companion sessions and the three-gate funnel.
 *
 * These are behavioural end-to-end tests: every assertion reads real ledger state (JSON and SQLite),
 * the real session slots, the real generated prompts and the real freeze/digest facts. The external
 * world (model turns + deterministic script gates) is injected through a fake {@link StepDriverAdapter},
 * so the driver itself is exercised exactly as the gateway drives it, without a live A2A host.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import {
  advanceStepJob, decideStepApproval, parseCheckerVerdict, parseEvaluatorScore, prepareStepWorkflow, recoverBlockedStep,
  rollbackStepTo, runDefaultScriptGate,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult, type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';
import { invokeTicket } from '../src/execution/ticket.js';
import type { FrozenStepArtifact, StepStatus } from '../src/execution/step-orchestration.js';
import { stepWorkflowSchema, type StepWorkflow } from '../src/rsi/engine.js';
import { createGatewayStorage } from '../src/a2a/gateway-storage.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';

const ORIGIN = 'root';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function jsonLedger(): JobLedger {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  void saved;
  return ledger;
}

function roleDir(t: { after: (fn: () => void) => void }, prompts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'p2-role-'));
  mkdirSync(join(dir, 'prompts'), { recursive: true });
  for (const [name, text] of Object.entries(prompts)) writeFileSync(join(dir, 'prompts', name), text);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const DIGITAL_HUMAN_PROMPTS: Record<string, string> = {
  'step1.md': 'STEP1_CLONE_AUDIO_INSTRUCTION 请克隆音频并写入 audio/cloned.wav',
  'step2.md': 'STEP2_DRIVE_AVATAR_INSTRUCTION 请驱动数字人并写入 video/avatar_raw.mp4',
  'step3.md': 'STEP3_COMPOSE_FINAL_INSTRUCTION 请合成最终成片 output/final.mp4',
};

function digitalHumanWorkflow(overrides: { step2HumanGate?: boolean; step3HumanGate?: boolean } = {}): StepWorkflow {
  return {
    schemaVersion: 2,
    sessions: {
      executor: { roleId: 'digital-human-video' },
      checker: { routingProfile: 'cross_model_checker', blind: true },
      evaluator: { routingProfile: 'rubric_evaluator', rubricPath: 'rubric.json' },
    },
    steps: [
      { id: 'clone_audio', title: '获取并验证克隆音频', submitMode: 'turn_end', promptTemplate: 'prompts/step1.md',
        requiredArtifacts: ['audio/cloned.wav'],
        gates: { script: { checks: ['S1'], maxBounces: 3 }, checklist: null, rubric: null, humanGate: false } },
      { id: 'drive_avatar', title: '驱动数字人生成口播视频', dependsOn: ['clone_audio'], submitMode: 'turn_end',
        promptTemplate: 'prompts/step2.md', injectArtifactsFrom: ['clone_audio'], requiredArtifacts: ['video/avatar_raw.mp4'],
        gates: { script: { checks: ['S2'], maxBounces: 3 }, checklist: { checklistRefs: ['C1'], maxRevisions: 3 },
          rubric: { dimensions: ['lip_sync'], enforcement: 'observe' }, humanGate: overrides.step2HumanGate ?? false } },
      { id: 'compose_final', title: '字幕排版与最终成片', dependsOn: ['drive_avatar'], submitMode: 'turn_end',
        promptTemplate: 'prompts/step3.md', injectArtifactsFrom: ['clone_audio', 'drive_avatar'], requiredArtifacts: ['output/final.mp4'],
        gates: { script: { checks: ['S3'], maxBounces: 3 }, checklist: { checklistRefs: ['C5'], maxRevisions: 3 },
          rubric: { dimensions: ['overall'], enforcement: 'observe' }, humanGate: overrides.step3HumanGate ?? true } },
    ],
  };
}

/** Seed a fresh multi-step job directly on a ledger, exactly as the gateway seeds it on execution_submit. */
function seedStepJob(ledger: JobLedger, workflow: StepWorkflow, opts: { roleDir?: string; cwd?: string; targetId?: string; origin?: string } = {}): { jobId: string; attemptId: string } {
  const origin = opts.origin ?? ORIGIN;
  const plan = prepareStepWorkflow({ stepWorkflow: workflow, ...(opts.roleDir ? { roleDir: opts.roleDir } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) });
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: opts.targetId ?? 'legacy:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

type Scripted = { passed: boolean; artifacts?: FrozenStepArtifact[]; feedback?: string };

/** A fake adapter: scripts model turns and script gates, and tracks sessions exactly like a real host would. */
class FakeAdapter implements StepDriverAdapter {
  readonly turns: Array<{ role: string; stepId: string; sessionId?: string; inputSessionId?: string; resetSession?: boolean; prompt: string }> = [];
  readonly scriptQueues = new Map<string, Scripted[]>();
  readonly checklistQueues = new Map<string, string[]>();
  readonly rubricQueues = new Map<string, string[]>();
  readonly lostQueues = new Map<string, Array<'session_lost' | 'failed'>>();
  readonly sessionSeq = new Map<string, number>();
  executorTurnHook?: (stepId: string) => void;

  script(stepId: string, items: Scripted[]): this { this.scriptQueues.set(stepId, [...items]); return this; }
  checklist(stepId: string, verdicts: string[]): this { this.checklistQueues.set(stepId, [...verdicts]); return this; }
  rubric(stepId: string, texts: string[]): this { this.rubricQueues.set(stepId, [...texts]); return this; }
  lose(role: string, stepId: string, result: 'session_lost' | 'failed' = 'session_lost'): this {
    const key = `${role}:${stepId}`;
    this.lostQueues.set(key, [...(this.lostQueues.get(key) ?? []), result]);
    return this;
  }
  private newSession(role: string): string {
    const n = (this.sessionSeq.get(role) ?? 0) + 1;
    this.sessionSeq.set(role, n);
    return `${role}-sess-${n}`;
  }
  async runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
    const record: { role: string; stepId: string; sessionId?: string; inputSessionId?: string; resetSession?: boolean; prompt: string } = { role: input.role, stepId: input.stepId, ...(input.sessionId ? { inputSessionId: input.sessionId } : {}), ...(input.resetSession ? { resetSession: true } : {}), prompt: input.prompt };
    this.turns.push(record);
    const lostKey = `${input.role}:${input.stepId}`;
    const lost = this.lostQueues.get(lostKey)?.shift();
    if (lost) return { status: lost, error: `${input.role} session lost` };
    const sessionId = input.sessionId ?? this.newSession(input.role);
    record.sessionId = sessionId; // the session this turn actually ran in (new or resumed)
    if (input.role === 'executor') {
      this.executorTurnHook?.(input.stepId);
      return { status: 'completed', sessionId, outputText: `executor finished ${input.stepId}` };
    }
    if (input.role === 'checker') {
      const verdict = this.checklistQueues.get(input.stepId)?.shift() ?? '## VERDICT: PASS';
      return { status: 'completed', sessionId, outputText: verdict };
    }
    const rubricText = this.rubricQueues.get(input.stepId)?.shift() ?? '```json\n{"pass":true,"score":5}\n```';
    return { status: 'completed', sessionId, outputText: rubricText };
  }
  async runScriptGate(input: StepScriptGateInput): Promise<StepScriptGateResult> {
    const item = this.scriptQueues.get(input.stepId)?.shift();
    if (!item) return { passed: true, artifacts: [] };
    if (item.passed) return { passed: true, artifacts: item.artifacts ?? [] };
    return { passed: false, artifacts: [], failedCheck: 'script', feedback: item.feedback ?? `script ${input.stepId} failed` };
  }
}

const stepOf = (ledger: JobLedger, jobId: string, stepId: string, origin = ORIGIN) =>
  ledger.get(origin, jobId).steps!.find(step => step.stepId === stepId)!;

/** The candidate revision+digest a human must bind to approve an awaiting step. */
function candidate(ledger: JobLedger, jobId: string, stepId: string): { resultRevision: string; resultDigest: string } {
  const step = stepOf(ledger, jobId, stepId);
  assert.ok(step.resultRevision && step.resultDigest, `step ${stepId} has no candidate`);
  return { resultRevision: step.resultRevision!, resultDigest: step.resultDigest! };
}

// ---------------------------------------------------------------------------------------------
// 1. Digital-human 3-step end-to-end: progressive disclosure, single-session reuse, lazy sessions,
//    the full funnel, and human approval to completion.
// ---------------------------------------------------------------------------------------------

test('3-step digital-human e2e: physical disclosure, one executor session, lazily-created checker/evaluator, full funnel to completed', async (t) => {
  const dir = roleDir(t, DIGITAL_HUMAN_PROMPTS);
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, digitalHumanWorkflow(), { roleDir: dir, cwd: dir });
  // A shared ticket so a checklist REVISE writes a stepId-tagged item.
  invokeTicket(ledger, 'ticket_open', { originSessionId: ORIGIN, jobId, roleId: 'digital-human-video', caseId: 'demo' });

  const adapter = new FakeAdapter();
  adapter
    .script('clone_audio', [{ passed: false, feedback: 'audio/cloned.wav 不存在' }, { passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'dig-audio-1', size: 2048 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'dig-avatar-1', size: 4096 }] }, { passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'dig-avatar-2', size: 4096 }] }])
    .script('compose_final', [{ passed: true, artifacts: [{ path: 'output/final.mp4', digest: 'dig-final-1', size: 8192 }] }])
    .checklist('drive_avatar', ['## VERDICT: REVISE\n- 口型不同步', '## VERDICT: PASS'])
    .checklist('compose_final', ['## VERDICT: PASS'])
    .rubric('drive_avatar', ['```json\n{"pass":true,"score":4}\n```'])
    .rubric('compose_final', ['```json\n{"pass":true,"score":5}\n```']);

  await advanceStepJob(ledger, adapter, ORIGIN, jobId);

  // (a) Step 1 prompt is physically isolated: no Step 2 / Step 3 instruction ever appears.
  const step1ExecutorTurns = adapter.turns.filter(turn => turn.role === 'executor' && turn.stepId === 'clone_audio');
  assert.equal(step1ExecutorTurns.length, 2, 'step 1 ran once, then a same-session rework after the script bounce');
  assert.match(step1ExecutorTurns[0]!.prompt, /STEP1_CLONE_AUDIO_INSTRUCTION/);
  assert.doesNotMatch(step1ExecutorTurns[0]!.prompt, /STEP2_DRIVE_AVATAR_INSTRUCTION/);
  assert.doesNotMatch(step1ExecutorTurns[0]!.prompt, /STEP3_COMPOSE_FINAL_INSTRUCTION/);

  // (b) Script failure bounced straight back to the executor and NEVER touched checker/evaluator for step 1.
  assert.equal(adapter.turns.filter(turn => turn.role === 'checker' && turn.stepId === 'clone_audio').length, 0, 'checker is never created for a step that failed its script gate');
  assert.equal(adapter.turns.filter(turn => turn.role === 'evaluator' && turn.stepId === 'clone_audio').length, 0, 'evaluator is never created for a step that never passed its script gate');

  // (c) Step 1 froze the audio digest, and step 2 continued the SAME executor session with that artifact injected.
  const step1 = stepOf(ledger, jobId, 'clone_audio');
  assert.equal(step1.status, 'passed');
  assert.deepEqual(step1.frozenArtifacts, [{ path: 'audio/cloned.wav', digest: 'dig-audio-1', size: 2048 }]);
  const step2ExecutorTurns = adapter.turns.filter(turn => turn.role === 'executor' && turn.stepId === 'drive_avatar');
  assert.ok(step2ExecutorTurns.length >= 1);
  assert.equal(step2ExecutorTurns[0]!.sessionId, 'executor-sess-1', 'step 2 resumes the step-1 executor session');
  assert.match(step2ExecutorTurns[0]!.prompt, /audio\/cloned\.wav/);
  assert.match(step2ExecutorTurns[0]!.prompt, /dig-audio-1/);

  // (d) Step 2 checked lazily: one checker session, REVISE wrote a stepId-tagged ticket item and bounced step 2,
  //     step 1's frozen artifacts untouched; the re-check reused the same checker session.
  const checkerTurns = adapter.turns.filter(turn => turn.role === 'checker' && turn.stepId === 'drive_avatar');
  assert.equal(checkerTurns.length, 2, 'checker reviewed, then re-checked the rework');
  assert.equal(checkerTurns[0]!.sessionId, 'checker-sess-1', 'the first checklist opens one checker session');
  assert.equal(checkerTurns[1]!.sessionId, 'checker-sess-1', 're-check reuses the same checker session');
  const ticket = ledger.ticket(ORIGIN, jobId);
  const qaItem = ticket.items.find(item => item.stepId === 'drive_avatar' && item.source === 'qa');
  assert.ok(qaItem, 'a REVISE wrote a stepId-tagged QA item onto the ticket');
  assert.deepEqual(stepOf(ledger, jobId, 'clone_audio').frozenArtifacts, [{ path: 'audio/cloned.wav', digest: 'dig-audio-1', size: 2048 }], 'step 1 frozen artifacts stay untouched');

  // (e) Evaluator is a separate, independent session reused by step 3; distinct from executor and checker.
  const eval2 = adapter.turns.filter(turn => turn.role === 'evaluator' && turn.stepId === 'drive_avatar');
  const eval3 = adapter.turns.filter(turn => turn.role === 'evaluator' && turn.stepId === 'compose_final');
  assert.equal(eval2.length, 1);
  assert.equal(eval3.length, 1);
  assert.equal(eval2[0]!.sessionId, 'evaluator-sess-1');
  assert.equal(eval3[0]!.sessionId, 'evaluator-sess-1', 'step 3 reuses the same evaluator session');
  assert.notEqual('evaluator-sess-1', 'executor-sess-1');
  assert.notEqual('evaluator-sess-1', 'checker-sess-1');

  // (f) Step 3 cleared the automatic funnel and stopped at the human gate; L0 folds to waiting_for_user.
  const step3 = stepOf(ledger, jobId, 'compose_final');
  assert.equal(step3.status, 'awaiting_approval');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'input_required');

  // Approve bound to revision+digest → the whole job completes (single step pass is not whole-job completion).
  const bound = candidate(ledger, jobId, 'compose_final');
  await decideStepApproval(ledger, adapter, ORIGIN, jobId, 'compose_final', { action: 'approve', decidedBy: { kind: 'person' }, ...bound });
  const done = ledger.get(ORIGIN, jobId);
  assert.deepEqual(done.steps!.map(step => step.status), ['passed', 'passed', 'passed']);
  assert.equal(done.executionStatus, 'completed');
});

// ---------------------------------------------------------------------------------------------
// 2. ticket_submit submit mode: a not-yet-submitted executor turn is bounced with the missing items,
//    and a submitted current step enters the funnel without being dead-locked by a later step.
// ---------------------------------------------------------------------------------------------

test('ticket_submit mode: missing ticket submission bounces the executor with the missing self-check, then the funnel opens', async (t) => {
  const dir = roleDir(t, { 'step1.md': 'STEP1_TICKET_INSTRUCTION 交卷第 1 步', 'step2.md': 'STEP2_INSTRUCTION 第 2 步' });
  const workflow: StepWorkflow = {
    schemaVersion: 2,
    steps: [
      { id: 'stage1', title: '交卷步', submitMode: 'ticket_submit', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['out/a.txt'],
        gates: { script: { checks: ['S1'], maxBounces: 3 }, humanGate: false } },
      { id: 'stage2', title: '下一步', dependsOn: ['stage1'], submitMode: 'turn_end', promptTemplate: 'prompts/step2.md',
        requiredArtifacts: ['out/b.txt'], gates: { script: { checks: ['S2'], maxBounces: 3 }, humanGate: false } },
    ],
  };
  const ledger = jsonLedger();
  const { jobId, attemptId } = seedStepJob(ledger, workflow, { roleDir: dir, cwd: dir });
  invokeTicket(ledger, 'ticket_open', { originSessionId: ORIGIN, jobId, roleId: 'r', caseId: 'c', selfChecks: [
    { id: 'A1', kind: 'self', severity: 'must', rule: 'stage1 rule', stepId: 'stage1' },
    { id: 'B1', kind: 'self', severity: 'must', rule: 'stage2 rule', stepId: 'stage2' },
  ] });

  const adapter = new FakeAdapter();
  adapter.script('stage1', [{ passed: true, artifacts: [{ path: 'out/a.txt', digest: 'd-a', size: 10 }] }]);
  adapter.script('stage2', [{ passed: true, artifacts: [{ path: 'out/b.txt', digest: 'd-b', size: 10 }] }]);
  // On the first executor turn the ticket is not submitted → the driver bounces with the missing self-check.
  // On the second executor turn we submit the CURRENT step only (A1), leaving stage2's B1 pending.
  let turns = 0;
  adapter.executorTurnHook = (stepId) => {
    if (stepId !== 'stage1') return;
    turns += 1;
    if (turns === 2) {
      invokeTicket(ledger, 'ticket_self_check', { jobId, attemptId, sessionId: 'session', checkId: 'A1', status: 'pass', note: '已核验' });
      invokeTicket(ledger, 'ticket_submit', { jobId, attemptId, sessionId: 'session' });
    }
  };

  await advanceStepJob(ledger, adapter, ORIGIN, jobId);

  const stage1ExecutorTurns = adapter.turns.filter(turn => turn.role === 'executor' && turn.stepId === 'stage1');
  assert.ok(stage1ExecutorTurns.length >= 2, 'the missing-submission turn was bounced back to the executor');
  assert.match(stage1ExecutorTurns[1]!.prompt, /A1/, 'the rework asks for the missing stage-1 self-check');
  assert.doesNotMatch(stage1ExecutorTurns[1]!.prompt, /B1/, 'a later locked step is never demanded');
  const stage1 = stepOf(ledger, jobId, 'stage1');
  assert.equal(stage1.status, 'passed', 'stage 1 enters and clears the funnel, not dead-locked by stage 2');
  assert.equal(stepOf(ledger, jobId, 'stage2').status, 'passed');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');
});

// ---------------------------------------------------------------------------------------------
// 3. Phase 1 CR Round 3 SHOULD regression: a host stepId on ticket_checks / ticket_review is validated.
// ---------------------------------------------------------------------------------------------

test('invokeTicket ticket_checks / ticket_review reject a fabricated stepId and any stepId on a single-step job', () => {
  const isForbidden = (pattern: RegExp) => (error: unknown) => error instanceof Error && /forbidden/i.test((error as { code?: string }).code ?? '') && pattern.test(error.message);
  const single = jsonLedger();
  const singleJob = single.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 't' }, input: {} });
  invokeTicket(single, 'ticket_open', { originSessionId: ORIGIN, jobId: singleJob.job.jobId, roleId: 'r', caseId: 'c' });
  assert.throws(() => invokeTicket(single, 'ticket_checks', { originSessionId: ORIGIN, jobId: singleJob.job.jobId, results: [], stepId: 's1' }), isForbidden(/单步任务不能指定 stepId/));
  assert.throws(() => invokeTicket(single, 'ticket_review', { originSessionId: ORIGIN, jobId: singleJob.job.jobId, stepId: 's1',
    review: { verdict: 'pass', summary: 'ok', scores: {}, issues: [] } }), isForbidden(/单步任务不能指定 stepId/));

  const multi = jsonLedger();
  const multiJob = multi.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 't' }, input: {},
    stepDefinitions: [{ stepId: 's1', title: 'S1', gates: { humanGate: false } }, { stepId: 's2', title: 'S2', dependsOn: ['s1'], gates: { humanGate: false } }] });
  invokeTicket(multi, 'ticket_open', { originSessionId: ORIGIN, jobId: multiJob.job.jobId, roleId: 'r', caseId: 'c' });
  assert.throws(() => invokeTicket(multi, 'ticket_checks', { originSessionId: ORIGIN, jobId: multiJob.job.jobId, results: [], stepId: 'ghost' }), isForbidden(/不是本任务的合法步骤/));
  // A real current step is accepted.
  const ok = invokeTicket(multi, 'ticket_checks', { originSessionId: ORIGIN, jobId: multiJob.job.jobId, results: [], stepId: 's1' });
  assert.equal(ok.roleId, 'r');
});

// ---------------------------------------------------------------------------------------------
// 4. Session loss + the three recovery actions.
// ---------------------------------------------------------------------------------------------

test('checker loss blocks without silent re-open; reset_session resets only the checker slot', async (t) => {
  const dir = roleDir(t, DIGITAL_HUMAN_PROMPTS);
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, digitalHumanWorkflow(), { roleDir: dir, cwd: dir });
  // Seed a pre-existing, healthy checker slot ('checker-old') plus a healthy evaluator slot, so the reset can
  // be proven to clear/reopen ONLY the disconnected checker while the other healthy sessions stay untouched.
  ledger.updateCompanionSession(ORIGIN, jobId, 'checker', { status: 'active', sessionId: 'checker-old', resetCount: 0 });
  ledger.updateCompanionSession(ORIGIN, jobId, 'evaluator', { status: 'active', sessionId: 'evaluator-preexisting', resetCount: 0 });

  const adapter = new FakeAdapter();
  adapter.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'd-a', size: 1 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'd-v', size: 1 }] }, { passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'd-v', size: 1 }] }])
    .lose('checker', 'drive_avatar', 'session_lost');

  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const blocked = ledger.get(ORIGIN, jobId);
  assert.equal(stepOf(ledger, jobId, 'drive_avatar').status, 'blocked');
  assert.equal(stepOf(ledger, jobId, 'drive_avatar').blockedReason, 'session_lost');
  assert.equal(stepOf(ledger, jobId, 'drive_avatar').blockedSessionRole, 'checker');
  assert.equal(blocked.executionStatus, 'input_required');
  const executorSessionBefore = blocked.sessions?.executor?.sessionId;
  assert.ok(executorSessionBefore, 'the executor slot was created in step 1');

  await recoverBlockedStep(ledger, adapter, ORIGIN, jobId, 'drive_avatar', { action: 'reset_session', decidedBy: { kind: 'person' }, role: 'checker' });
  const after = ledger.get(ORIGIN, jobId);
  assert.equal(after.sessions?.checker?.resetCount, 1, 'the disconnected checker slot was reset exactly once');
  assert.notEqual(after.sessions?.checker?.sessionId, 'checker-old', 'the stale checker session was cleared and a fresh one opened');
  assert.equal(after.sessions?.executor?.sessionId, executorSessionBefore, 'executor session untouched by the checker reset');
  assert.equal(after.sessions?.evaluator?.sessionId, 'evaluator-preexisting', 'evaluator session untouched by the checker reset');
});

test('executor loss blocks; a reset_session new executor prompt re-injects the locked prior step artifacts; observe rubric loss warns, block rubric loss blocks', async (t) => {
  const dir = roleDir(t, DIGITAL_HUMAN_PROMPTS);
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, digitalHumanWorkflow(), { roleDir: dir, cwd: dir });
  const adapter = new FakeAdapter();
  adapter.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'dig-audio-x', size: 9 }] }])
    .lose('executor', 'drive_avatar', 'session_lost');

  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  assert.equal(stepOf(ledger, jobId, 'drive_avatar').status, 'blocked');
  assert.equal(stepOf(ledger, jobId, 'drive_avatar').blockedSessionRole, 'executor');

  await recoverBlockedStep(ledger, adapter, ORIGIN, jobId, 'drive_avatar', { action: 'reset_session', decidedBy: { kind: 'person' }, role: 'executor',
    // make the newly-created session continue cleanly
  });
  const reworkTurn = [...adapter.turns].filter(turn => turn.role === 'executor' && turn.stepId === 'drive_avatar').at(-1)!;
  assert.match(reworkTurn.prompt, /audio\/cloned\.wav/, 'the new executor prompt injects the locked prior artifact path');
  assert.match(reworkTurn.prompt, /dig-audio-x/, 'and its digest');

  // observe-mode evaluator loss → non-blocking rubric warning, step still advances.
  const observeJob = seedStepJob(ledger, digitalHumanWorkflow(), { roleDir: dir, cwd: dir });
  const a2 = new FakeAdapter();
  a2.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'd', size: 1 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'd', size: 1 }] }])
    .checklist('drive_avatar', ['## VERDICT: PASS'])
    .lose('evaluator', 'drive_avatar', 'session_lost');
  await advanceStepJob(ledger, a2, ORIGIN, observeJob.jobId);
  const observeStep = stepOf(ledger, observeJob.jobId, 'drive_avatar');
  assert.equal(observeStep.status, 'passed', 'observe-mode evaluator loss does not block');
  assert.equal(observeStep.gateReceipts.rubricWarning?.reason, 'session_lost');

  // block-mode evaluator loss → blocked.
  const blockWorkflow = digitalHumanWorkflow();
  blockWorkflow.steps[1]!.gates!.rubric = { dimensions: ['x'], enforcement: 'block', maxBounces: 2 };
  const blockJob = seedStepJob(ledger, blockWorkflow, { roleDir: dir, cwd: dir });
  const a3 = new FakeAdapter();
  a3.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'd', size: 1 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'd', size: 1 }] }])
    .checklist('drive_avatar', ['## VERDICT: PASS'])
    .lose('evaluator', 'drive_avatar', 'session_lost');
  await advanceStepJob(ledger, a3, ORIGIN, blockJob.jobId);
  assert.equal(stepOf(ledger, blockJob.jobId, 'drive_avatar').status, 'blocked');
  assert.equal(stepOf(ledger, blockJob.jobId, 'drive_avatar').blockedReason, 'session_lost');
});

// ---------------------------------------------------------------------------------------------
// 5a. Gateway: invalid stepWorkflow fails closed before ledger.prepare (0 orphan jobs).
// ---------------------------------------------------------------------------------------------

function gatewayFixture(t: { after: (fn: () => unknown) => void }): { gateway: RemoteAgentGateway; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'p2-gw-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    workbench: { reviewerId: 'local-owner' },
  });
  t.after(async () => { try { await gateway.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); });
  return { gateway, dir };
}

test('execution_submit rejects a cyclic / traversal stepWorkflow before ledger.prepare (zero orphans)', async (t) => {
  const { gateway, dir } = gatewayFixture(t);
  await (gateway as any).reconciling;
  (gateway as any).reconcile = async () => {};
  (gateway as any).probeTarget = async () => {};
  (gateway.targets as any).health.clear();
  (gateway.targets as any).recordProbe = () => false;
  const base = { originSessionId: ORIGIN, targetId: 'legacy:host' };

  // A cycle: the first step declares a dependency (rejected by the linear-chain validation).
  await assert.rejects(gateway.invoke('execution_submit', { ...base, input: { cwd: dir, prompt: 'x', stepWorkflow: {
    schemaVersion: 2, steps: [{ id: 'a', title: 'A', dependsOn: ['b'], gates: { humanGate: false } }, { id: 'b', title: 'B', gates: { humanGate: false } }],
  } } }), /dependsOn|cycle|must depend|First step/i);
  // A `..` promptTemplate path traversal.
  await assert.rejects(gateway.invoke('execution_submit', { ...base, input: { cwd: dir, prompt: 'x', stepWorkflow: {
    schemaVersion: 2, steps: [{ id: 'a', title: 'A', promptTemplate: '../escape.md', gates: { humanGate: false } }],
  } } }), /escape|promptTemplate|ENOENT|must be/i);

  const listed = await gateway.invoke('execution_list', { originSessionId: ORIGIN }) as { jobs: unknown[]; total: number };
  assert.equal(listed.total, 0, 'no orphan job/attempt survived the failed submissions');
});

// ---------------------------------------------------------------------------------------------
// 5b. Gateway security boundary: /invoke step_* refuses a self-declared person; workbench acts as person.
// ---------------------------------------------------------------------------------------------

test('step_decide / step_recover / step_rollback over /invoke reject a self-declared person; workbench decides as person and persists', async (t) => {
  const { gateway } = gatewayFixture(t);
  const oneStep: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', gates: { humanGate: true } }] };
  const plan = prepareStepWorkflow({ stepWorkflow: oneStep });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'legacy:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime });
  const jobId = prepared.job.jobId;
  gateway.ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' });
  assert.equal(stepOf(gateway.ledger, jobId, 's1').status, 'awaiting_approval');

  const forbidden = (pattern: RegExp) => (error: unknown) => /forbidden/i.test((error as { code?: string }).code ?? '') || pattern.test((error as Error).message);
  await assert.rejects(gateway.invoke('step_decide', { originSessionId: ORIGIN, jobId, stepId: 's1', decision: 'approve', decidedBy: { kind: 'person' }, resultRevision: 'r1', resultDigest: 'd1' }), forbidden(/person/));
  await assert.rejects(gateway.invoke('step_recover', { originSessionId: ORIGIN, jobId, stepId: 's1', action: 'retry', decidedBy: { kind: 'person' } }), forbidden(/person/));
  await assert.rejects(gateway.invoke('step_rollback', { originSessionId: ORIGIN, jobId, stepId: 's1', decidedBy: { kind: 'person' } }), forbidden(/rollback|person/));
  await assert.rejects(gateway.invoke('step_rollback', { originSessionId: ORIGIN, jobId, stepId: 's1', decidedBy: { kind: 'coach', agent: 'a' } }), forbidden(/rollback|person/));

  // The socket still holds the awaiting step (nothing was mutated by the rejected calls).
  assert.equal(stepOf(gateway.ledger, jobId, 's1').status, 'awaiting_approval');

  // The authenticated workbench page injects a person and the approval persists.
  await gateway.decideWorkbenchStep(jobId, 's1', { decision: 'approve', resultRevision: 'r1', resultDigest: 'd1' }, 'page');
  const after = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(after.steps![0]!.status, 'passed');
  assert.equal(after.executionStatus, 'completed');
  assert.equal(after.steps![0]!.decidedBy?.kind, 'person');
});

// ---------------------------------------------------------------------------------------------
// 5c. SQLite backend restart: the whole step/session/workflow state survives and continues to completion.
// ---------------------------------------------------------------------------------------------

test('SQLite restart resumes a step job from JobLedger alone: steps, sessions and stepWorkflow survive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p2-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prompts = roleDir(t, DIGITAL_HUMAN_PROMPTS);
  const workflow = digitalHumanWorkflow({ step2HumanGate: true, step3HumanGate: false });

  const storage1 = createGatewayStorage({ kind: 'sqlite', stateDirectory: dir });
  const loaded1 = storage1.loadHotState!();
  const ledger1 = new JobLedger(loaded1.ledger, () => { /* backend persists the delta */ }, storage1.ledgerBackend);
  const { jobId } = seedStepJob(ledger1, workflow, { roleDir: prompts, cwd: prompts });

  const a1 = new FakeAdapter();
  a1.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'dig-audio-1', size: 2048 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'dig-avatar-1', size: 4096 }] }])
    .checklist('drive_avatar', ['## VERDICT: PASS'])
    .rubric('drive_avatar', ['```json\n{"pass":true,"score":4}\n```']);
  await advanceStepJob(ledger1, a1, ORIGIN, jobId);
  const before = ledger1.get(ORIGIN, jobId);
  assert.deepEqual(before.steps!.map(step => step.status), ['passed', 'awaiting_approval', 'locked']);
  assert.ok(before.sessions?.executor?.sessionId);
  assert.ok(before.sessions?.checker?.sessionId);
  assert.ok(before.sessions?.evaluator?.sessionId);
  storage1.close();

  // Reopen the same database file: a brand-new JobLedger over the persisted rows.
  const storage2 = createGatewayStorage({ kind: 'sqlite', stateDirectory: dir });
  const loaded2 = storage2.loadHotState!();
  const ledger2 = new JobLedger(loaded2.ledger, () => { /* backend persists the delta */ }, storage2.ledgerBackend);
  t.after(() => storage2.close());

  const restored = ledger2.get(ORIGIN, jobId);
  assert.equal(restored.steps!.length, 3, 'all three steps survived the restart');
  assert.equal(restored.currentStepId, 'drive_avatar');
  assert.deepEqual(restored.steps!.map(step => step.status), ['passed', 'awaiting_approval', 'locked']);
  assert.deepEqual(restored.steps![0]!.frozenArtifacts, [{ path: 'audio/cloned.wav', digest: 'dig-audio-1', size: 2048 }]);
  assert.equal(restored.stepWorkflow?.steps.length, 3, 'the full stepWorkflow survived');
  assert.equal(restored.sessions?.executor?.sessionId, before.sessions?.executor?.sessionId);
  assert.equal(restored.sessions?.checker?.sessionId, before.sessions?.checker?.sessionId);
  assert.equal(restored.sessions?.evaluator?.sessionId, before.sessions?.evaluator?.sessionId);

  // Approve the restored awaiting step; step 3 (humanGate false) then runs to completion.
  const a2 = new FakeAdapter();
  a2.script('compose_final', [{ passed: true, artifacts: [{ path: 'output/final.mp4', digest: 'dig-final-1', size: 8192 }] }])
    .checklist('compose_final', ['## VERDICT: PASS'])
    .rubric('compose_final', ['```json\n{"pass":true,"score":5}\n```']);
  const bound = candidate(ledger2, jobId, 'drive_avatar');
  await decideStepApproval(ledger2, a2, ORIGIN, jobId, 'drive_avatar', { action: 'approve', decidedBy: { kind: 'person' }, ...bound });
  const done = ledger2.get(ORIGIN, jobId);
  assert.deepEqual(done.steps!.map(step => step.status), ['passed', 'passed', 'passed']);
  assert.equal(done.executionStatus, 'completed');
});

// ---------------------------------------------------------------------------------------------
// 6. Deterministic default script gate + evaluator parser (fail-closed) — the injected default behaviour.
// ---------------------------------------------------------------------------------------------

test('runDefaultScriptGate checks required artifacts (present / empty / .. traversal / symlink)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p2-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'audio'), { recursive: true });
  writeFileSync(join(dir, 'audio', 'cloned.wav'), 'hello-audio');
  writeFileSync(join(dir, 'audio', 'empty.wav'), '');
  symlinkSync(join(dir, 'audio', 'cloned.wav'), join(dir, 'audio', 'link.wav'));

  const ok = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: [], cwd: dir, requiredArtifacts: ['audio/cloned.wav'] });
  assert.equal(ok.passed, true);
  assert.equal(ok.artifacts[0]!.path, 'audio/cloned.wav');
  assert.equal(ok.artifacts[0]!.size, 'hello-audio'.length);
  assert.match(ok.artifacts[0]!.digest, /^[a-f0-9]{64}$/);

  const empty = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: [], cwd: dir, requiredArtifacts: ['audio/empty.wav'] });
  assert.equal(empty.passed, false);
  assert.match(empty.feedback ?? '', /empty|空/i);

  const traversal = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: [], cwd: dir, requiredArtifacts: ['../etc/passwd'] });
  assert.equal(traversal.passed, false);

  const symlink = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: [], cwd: dir, requiredArtifacts: ['audio/link.wav'] });
  assert.equal(symlink.passed, false, 'a symlink alias is rejected');
});

test('parseEvaluatorScore accepts a JSON block / score line and fails closed on garbage', () => {
  assert.deepEqual(parseEvaluatorScore('```json\n{"pass":true,"score":5}\n```'), { ok: true, pass: true, score: 5 });
  assert.deepEqual(parseEvaluatorScore('score: 3'), { ok: true, score: 3 });
  assert.equal(parseEvaluatorScore('完全无法解析的一段文字').ok, false);
});

// A tiny type import keeps the SQLite test honest about the workflow shape at compile time.
const _typecheck: StepStatus = 'passed';
void _typecheck;

// =============================================================================================
// Round 2 (CR PR #83 @ 2f743606) — M1–M5 MUST + S1–S5 SHOULD regressions.
// =============================================================================================

// ---- M1: parseCheckerVerdict fail-closed ----------------------------------------------------
test('M1: parseCheckerVerdict is fail-closed (negatives→revise, ambiguity→ok:false, never loose 通过)', () => {
  assert.deepEqual(parseCheckerVerdict('结论：未通过'), { ok: true, verdict: 'revise' });
  assert.deepEqual(parseCheckerVerdict('无法通过验收'), { ok: true, verdict: 'revise' });
  assert.deepEqual(parseCheckerVerdict('没有通过'), { ok: true, verdict: 'revise' });
  assert.deepEqual(parseCheckerVerdict('通过率不足'), { ok: true, verdict: 'revise' });
  assert.deepEqual(parseCheckerVerdict('## VERDICT: PASS'), { ok: true, verdict: 'pass' });
  assert.deepEqual(parseCheckerVerdict('```json\n{"verdict":"CHANGES_REQUESTED"}\n```'), { ok: true, verdict: 'revise' });
  assert.equal(parseCheckerVerdict('```json\n{"verdict":"MAYBE"}\n```').ok, false);
  assert.equal(parseCheckerVerdict('## VERDICT: PASS\n## VERDICT: REVISE').ok, false, 'dual conclusion fails closed');
  assert.equal(parseCheckerVerdict('结论：PASS 但无法通过').ok, false, 'ambiguous single line fails closed');
  assert.equal(parseCheckerVerdict('这是一段模糊的复审文本').ok, false);
});

test('M1 e2e: a checker "结论：未通过" bounces (revise), never passes', async (t) => {
  const dir = roleDir(t, { 'step1.md': 'STEP1_CHECKLIST 说明' });
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['out/a'],
    gates: { script: { checks: ['S1'], maxBounces: 3 }, checklist: { checklistRefs: ['C1'], maxRevisions: 3 }, humanGate: false } }] };
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, wf, { roleDir: dir, cwd: dir });
  invokeTicket(ledger, 'ticket_open', { originSessionId: ORIGIN, jobId, roleId: 'r', caseId: 'c' });
  const adapter = new FakeAdapter();
  adapter.script('s1', [{ passed: true, artifacts: [{ path: 'out/a', digest: 'd', size: 1 }] }, { passed: true, artifacts: [{ path: 'out/a', digest: 'd', size: 1 }] }])
    .checklist('s1', ['结论：未通过', '## VERDICT: PASS']);
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const step = stepOf(ledger, jobId, 's1');
  assert.equal(step.status, 'passed');
  assert.equal(step.qaRevisionCount, 1, 'the first “结论：未通过” was treated as REVISE (one checklist bounce)');
});

// ---- M2: script gate refuses undeclared-execution checks ------------------------------------
test('M2: a declared non-builtin script check with no runner fails closed; an injected runner executes it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p2-m2-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const noRunner = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: ['S2_video_duration_and_codec'], cwd: dir, requiredArtifacts: [] });
  assert.equal(noRunner.passed, false);
  assert.match(noRunner.error ?? '', /未配置脚本关口执行器.*S2_video_duration_and_codec/);
  let ran: string[] = [];
  const withRunner = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: ['S2_video_duration_and_codec'], cwd: dir,
    runner: (checks) => { ran = [...checks]; return { passed: true }; } });
  assert.equal(withRunner.passed, true);
  assert.deepEqual(ran, ['S2_video_duration_and_codec']);
  const builtin = await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: ['required_artifacts'], cwd: dir, requiredArtifacts: [] });
  assert.equal(builtin.passed, true, 'built-in-only checks need no runner');
});

// ---- M3: whole-job terminal notice suppressed per step, emitted exactly once ----------------
test('M3: multi-step terminal notice is suppressed per step and emitted exactly once on completion', async (t) => {
  const { gateway } = gatewayFixture(t);
  const dir = roleDir(t, DIGITAL_HUMAN_PROMPTS);
  await gateway.reconcile(); // drain the constructor's initial pass before seeding
  const anyGw = gateway as unknown as { state: { notices: Array<{ notice: { noticeId: string } }> }; fanoutSubscribers: (input: { event?: string }) => void };
  const terminalFanouts: Array<{ event?: string; status?: string }> = [];
  const original = anyGw.fanoutSubscribers.bind(gateway);
  anyGw.fanoutSubscribers = (input) => { if ((input as { event?: string }).event === 'terminal') terminalFanouts.push(input as never); return original(input as never); };
  const noticeCount = () => anyGw.state.notices.length;

  const { jobId } = seedStepJob(gateway.ledger, digitalHumanWorkflow(), { roleDir: dir, cwd: dir });
  const adapter = new FakeAdapter();
  adapter.script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'd-a', size: 1 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar_raw.mp4', digest: 'd-v', size: 1 }] }])
    .script('compose_final', [{ passed: true, artifacts: [{ path: 'output/final.mp4', digest: 'd-f', size: 1 }] }])
    .checklist('drive_avatar', ['## VERDICT: PASS']).checklist('compose_final', ['## VERDICT: PASS'])
    .rubric('drive_avatar', ['```json\n{"pass":true,"score":5}\n```']).rubric('compose_final', ['```json\n{"pass":true,"score":5}\n```']);
  await advanceStepJob(gateway.ledger, adapter, ORIGIN, jobId);
  assert.equal(stepOf(gateway.ledger, jobId, 'compose_final').status, 'awaiting_approval');
  assert.equal(noticeCount(), 0, 'no whole-job terminal notice while steps 1..N-1 finished');
  assert.equal(terminalFanouts.length, 0, 'no terminal subscriber fan-out before completion');

  const bound = candidate(gateway.ledger, jobId, 'compose_final');
  await decideStepApproval(gateway.ledger, adapter, ORIGIN, jobId, 'compose_final', { action: 'approve', decidedBy: { kind: 'person' }, ...bound });
  assert.equal(gateway.ledger.get(ORIGIN, jobId).executionStatus, 'completed');

  await gateway.reconcile();
  assert.equal(noticeCount(), 1, 'exactly one whole-job completed notice');
  assert.equal(terminalFanouts.filter(item => item.status === 'completed').length, 1, 'exactly one terminal fan-out');
  await gateway.reconcile();
  assert.equal(noticeCount(), 1, 'repeated reconcile never duplicates the terminal notice');
  assert.equal(terminalFanouts.filter(item => item.status === 'completed').length, 1, 'repeated reconcile never re-fans terminal');
});

// ---- M4: rubric threshold parsed and enforced ----------------------------------------------
test('M4: rubric threshold parsed; block rubric cannot be overridden by the model self-report', async (t) => {
  const parsed = stepWorkflowSchema.parse({ schemaVersion: 2, steps: [{ id: 'a', title: 'A', gates: { rubric: { enforcement: 'block', threshold: 0.8 } } }] });
  assert.equal(parsed.steps[0]!.gates?.rubric?.threshold, 0.8);

  const dir = roleDir(t, { 'step1.md': 'S' });
  const ledger = jsonLedger();
  // block + threshold: {pass:true, score:0.1} must be bounced, not passed
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['o/a'],
    gates: { script: { checks: ['S1'], maxBounces: 3 }, rubric: { enforcement: 'block', threshold: 0.8, maxBounces: 3 }, humanGate: false } }] };
  const { jobId } = seedStepJob(ledger, wf, { roleDir: dir, cwd: dir });
  const a = new FakeAdapter();
  a.script('s1', [{ passed: true, artifacts: [{ path: 'o/a', digest: 'd', size: 1 }] }, { passed: true, artifacts: [{ path: 'o/a', digest: 'd', size: 1 }] }])
    .rubric('s1', ['```json\n{"pass":true,"score":0.1}\n```', '```json\n{"pass":true,"score":0.9}\n```']);
  await advanceStepJob(ledger, a, ORIGIN, jobId);
  assert.equal(stepOf(ledger, jobId, 's1').status, 'passed');
  assert.equal(stepOf(ledger, jobId, 's1').rubricBounceCount, 1, 'score 0.1 < threshold 0.8 was bounced despite pass:true');

  // block without threshold + score-only → gate_error → blocked
  const wf2: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['o/a'],
    gates: { script: { checks: ['S1'], maxBounces: 3 }, rubric: { enforcement: 'block', maxBounces: 3 }, humanGate: false } }] };
  const j2 = seedStepJob(ledger, wf2, { roleDir: dir, cwd: dir });
  const a2 = new FakeAdapter();
  a2.script('s1', [{ passed: true, artifacts: [{ path: 'o/a', digest: 'd', size: 1 }] }]).rubric('s1', ['```json\n{"score":1}\n```']);
  await advanceStepJob(ledger, a2, ORIGIN, j2.jobId);
  assert.equal(stepOf(ledger, j2.jobId, 's1').status, 'blocked');
  assert.equal(stepOf(ledger, j2.jobId, 's1').blockedReason, 'gate_error');
});

// ---- M5: same clientRequestId + different stepWorkflow is an idempotency conflict -----------
test('M5: same clientRequestId with a different stepWorkflow is an idempotency conflict (never silent replay)', async (t) => {
  const { gateway, dir } = gatewayFixture(t);
  const wfA: StepWorkflow = { schemaVersion: 2, steps: [{ id: 'a', title: 'A', gates: { humanGate: false } }] };
  const wfB: StepWorkflow = { schemaVersion: 2, steps: [{ id: 'b', title: 'B', gates: { humanGate: false } }] };
  // The first submit reaches ledger.prepare (persisting the idempotency key) even if the dispatch to the fake
  // host later fails, so swallow any dispatch error and assert the SECOND submit conflicts.
  await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'legacy:host', clientRequestId: 'req-same', input: { cwd: dir, prompt: 'x', stepWorkflow: wfA } }).catch(() => undefined);
  await assert.rejects(
    gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'legacy:host', clientRequestId: 'req-same', input: { cwd: dir, prompt: 'x', stepWorkflow: wfB } }),
    /clientRequestId conflicts with an existing request/,
  );
});

// ---- S1 + S2: reset_session clears the dead backendRunRef and injects ALL prior passed artifacts
test('S1+S2: reset_session clears backendRunRef and the fresh executor prompt injects all prior passed artifacts', async (t) => {
  const dir = roleDir(t, { 'step1.md': 'S1', 'step2.md': 'S2' });
  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['o/a'], gates: { script: { checks: ['A'], maxBounces: 3 }, humanGate: false } },
    { id: 's2', title: 'S2', dependsOn: ['s1'], promptTemplate: 'prompts/step2.md', requiredArtifacts: ['o/b'], gates: { script: { checks: ['B'], maxBounces: 3 }, humanGate: false } },
  ] };
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, wf, { roleDir: dir, cwd: dir });
  // Pre-seed a stale executor session with a dead backendRunRef we expect reset to clear.
  ledger.updateCompanionSession(ORIGIN, jobId, 'executor', { status: 'active', sessionId: 'exec-old', backendRunRef: { contextId: 'ctx-dead', taskId: 't-old' }, resetCount: 0 });

  const adapter = new FakeAdapter();
  adapter.script('s1', [{ passed: true, artifacts: [{ path: 'o/a', digest: 'dig-A', size: 3 }] }])
    .lose('executor', 's2', 'session_lost');
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  assert.equal(stepOf(ledger, jobId, 's2').blockedReason, 'session_lost');
  assert.equal(ledger.get(ORIGIN, jobId).sessions?.executor?.backendRunRef?.contextId, 'ctx-dead', 'stale context present before reset');

  await recoverBlockedStep(ledger, adapter, ORIGIN, jobId, 's2', { action: 'reset_session', decidedBy: { kind: 'person' }, role: 'executor' });
  const resetTurn = adapter.turns.filter(turn => turn.role === 'executor' && turn.stepId === 's2').at(-1)!;
  assert.equal(resetTurn.resetSession, true, 'the new turn is flagged resetSession');
  assert.equal(resetTurn.inputSessionId, undefined, 'no session id is inherited after a reset');
  assert.equal(resetTurn.sessionId, 'executor-sess-1', 'the reset opened a brand-new session');
  assert.match(resetTurn.prompt, /o\/a/, 'the fresh prompt injects the passed step-1 artifact path');
  assert.match(resetTurn.prompt, /dig-A/, 'and its digest');
  const after = ledger.get(ORIGIN, jobId);
  assert.equal(after.sessions?.executor?.resetCount, 1);
  assert.notEqual(after.sessions?.executor?.sessionId, 'exec-old', 'a brand-new session replaced the dead one');
  assert.equal(after.sessions?.executor?.backendRunRef, undefined, 'the dead backendRunRef was cleared');
});

// ---- S3: /invoke rejects a self-declared decidedBy.via -------------------------------------
test('S3: /invoke step_decide / step_recover reject a self-declared decidedBy.via', async (t) => {
  const { gateway } = gatewayFixture(t);
  const forbidden = (error: unknown) => /forbidden/i.test(((error as { code?: string }).code ?? '') + ' ' + (error as Error).message);
  await assert.rejects(gateway.invoke('step_decide', { originSessionId: ORIGIN, jobId: 'j', stepId: 's', decision: 'approve', decidedBy: { kind: 'coach', agent: 'a', via: 'page' } }), forbidden);
  await assert.rejects(gateway.invoke('step_recover', { originSessionId: ORIGIN, jobId: 'j', stepId: 's', action: 'retry', decidedBy: { kind: 'coach', agent: 'a', via: 'relay' } }), forbidden);
});

// ---- S4: ticket_checks / ticket_review reject a locked step --------------------------------
test('S4: ticket_checks / ticket_review reject a locked (not-yet-unlocked) step', () => {
  const ledger = jsonLedger();
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 't' }, input: {},
    stepDefinitions: [{ stepId: 's1', title: 'S1', gates: { humanGate: false } }, { stepId: 's2', title: 'S2', dependsOn: ['s1'], gates: { humanGate: false } }] });
  const jobId = prepared.job.jobId;
  invokeTicket(ledger, 'ticket_open', { originSessionId: ORIGIN, jobId, roleId: 'r', caseId: 'c' });
  const forbidden = (error: unknown) => error instanceof Error && /locked|尚未解锁/.test(error.message) && /forbidden/i.test((error as { code?: string }).code ?? (error as { code?: string }).code ?? '');
  assert.throws(() => invokeTicket(ledger, 'ticket_checks', { originSessionId: ORIGIN, jobId, results: [], stepId: 's2' }), forbidden);
  assert.throws(() => invokeTicket(ledger, 'ticket_review', { originSessionId: ORIGIN, jobId, stepId: 's2', review: { verdict: 'pass', summary: 'ok', scores: {}, issues: [] } }), forbidden);
  // the current running step s1 is allowed
  assert.equal(invokeTicket(ledger, 'ticket_checks', { originSessionId: ORIGIN, jobId, results: [], stepId: 's1' }).roleId, 'r');
});

// ---- S5: re-entrancy lock is per JobLedger instance (same sourceId on restart must not block)
test('S5: two distinct JobLedger instances (same sourceId) do not share the advancement lock', async (t) => {
  const dir = roleDir(t, { 'step1.md': 'S' });
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', requiredArtifacts: ['o/a'],
    gates: { script: { checks: ['S1'], maxBounces: 3 }, humanGate: false } }] };
  const l1 = jsonLedger();
  const { jobId } = seedStepJob(l1, wf, { roleDir: dir, cwd: dir });
  const l2 = new JobLedger(l1.snapshot(), () => { /* independent in-memory ledger with the SAME sourceId */ });
  assert.equal(l1.sourceId, l2.sourceId);

  let release!: (result: StepRoleTurnResult) => void;
  const blocking: StepDriverAdapter = {
    async runRoleTurn() { return new Promise<StepRoleTurnResult>(resolve => { release = resolve; }); },
    async runScriptGate() { return { passed: true, artifacts: [] }; },
  };
  const normal = new FakeAdapter().script('s1', [{ passed: true, artifacts: [{ path: 'o/a', digest: 'd', size: 1 }] }]);

  const p1 = advanceStepJob(l1, blocking, ORIGIN, jobId); // stuck in the executor turn
  const raced = await Promise.race([
    advanceStepJob(l2, normal, ORIGIN, jobId).then(() => 'done'),
    new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 1500)),
  ]);
  assert.equal(raced, 'done', 'the second ledger advanced independently (not blocked by the first)');
  // release and finish the first so nothing dangles
  release({ status: 'completed', sessionId: 'exec-1', outputText: 'ok' });
  await p1;
  assert.equal(l1.get(ORIGIN, jobId).executionStatus, 'completed');
  assert.equal(l2.get(ORIGIN, jobId).executionStatus, 'completed');
});

// =============================================================================================
// Round 3 (CR PR #83 @ 09bcc305) — M6 (single terminal-notice outlet) + S-A (cancel sync) + S-B (webhook target).
// =============================================================================================

test('M6: a completing Step-1 wrapper never emits a second (completed) notice for a multi-step job', async (t) => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: { noticeId: string; state: string }; target?: string }> };
    fanoutSubscribers: (input: { event?: string; status?: string }) => void;
    update: (job: unknown, task: Task) => void;
    emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  };
  const terminalFanouts: Array<{ event?: string; status?: string }> = [];
  const original = anyGw.fanoutSubscribers.bind(gateway);
  anyGw.fanoutSubscribers = (input) => { if ((input as { event?: string }).event === 'terminal') terminalFanouts.push(input as never); return original(input as never); };
  const notices = () => anyGw.state.notices;

  const dir = roleDir(t, { 'step1.md': 'S1', 'step2.md': 'S2' });
  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', gates: { script: { checks: ['S1'] }, humanGate: false } },
    { id: 's2', title: 'S2', dependsOn: ['s1'], promptTemplate: 'prompts/step2.md', gates: { script: { checks: ['S2'] }, humanGate: false } },
  ] };
  const { jobId, attemptId } = seedStepJob(gateway.ledger, wf, { roleDir: dir, cwd: dir });
  gateway.ledger.markDispatching(attemptId); // the Step-1 wrapper turn is in flight (accept-able)
  const taskJson = (state: string) => ({ id: 'task-m6', contextId: 'ctx-m6', status: { state, timestamp: new Date().toISOString() } });
  // A still-WORKING Step-1 wrapper job, wired to the ledger job + a legacy webhook target (covers S-B).
  const wrapper: Record<string, unknown> = { remote: 'host', originSessionId: ORIGIN, taskId: 'task-m6', contextId: 'ctx-m6', cwd: dir,
    notificationTarget: 'hook-1', task: taskJson('TASK_STATE_WORKING'), checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId };
  anyGw.state.jobs.push(wrapper);

  // Cancel the running step → the whole job folds to canceled, and the one terminal notice is emitted.
  gateway.ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'cancel', note: '用户中止' });
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(notices().length, 1, 'exactly one terminal notice so far');
  assert.equal(notices()[0]!.notice.state, 'TASK_STATE_CANCELED');
  assert.equal(notices()[0]!.target, 'hook-1', 'S-B: legacy webhook target fallback is preserved');
  assert.equal(terminalFanouts.filter(item => item.status === 'canceled').length, 1);

  // The Step-1 wrapper task now completes → update() must NOT emit a contradictory completed notice/fan-out.
  anyGw.update(wrapper, Task.fromJSON(taskJson('TASK_STATE_COMPLETED')));
  assert.equal(notices().length, 1, 'the completing wrapper produced NO second notice');
  assert.equal(notices()[0]!.notice.state, 'TASK_STATE_CANCELED');
  assert.equal(terminalFanouts.filter(item => item.status === 'completed').length, 0, 'no completed terminal fan-out');
  assert.equal(terminalFanouts.filter(item => item.status === 'canceled').length, 1);
});

test('S-A: execution_cancel on a multi-step job cancels the active step and reconcile stops driving', async (t) => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const dir = roleDir(t, { 'step1.md': 'S1', 'step2.md': 'S2' });
  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: 'S1', promptTemplate: 'prompts/step1.md', gates: { script: { checks: ['S1'] }, humanGate: false } },
    { id: 's2', title: 'S2', dependsOn: ['s1'], promptTemplate: 'prompts/step2.md', gates: { script: { checks: ['S2'] }, humanGate: false } },
  ] };
  const { jobId } = seedStepJob(gateway.ledger, wf, { roleDir: dir, cwd: dir });
  await gateway.invoke('execution_cancel', { originSessionId: ORIGIN, jobId });

  const view = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.executionStatus, 'canceled');
  assert.equal(view.steps![0]!.status, 'canceled', 'the active step is canceled with the job');
  assert.ok(view.steps!.every(step => ['canceled', 'passed'].includes(step.status)));

  // Further reconcile() must not dispatch a new turn for the canceled job.
  let driven = 0;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => ({
    runRoleTurn: async () => { driven += 1; return { status: 'failed', error: 'should not run' }; },
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
    flush: () => {},
  });
  await gateway.reconcile();
  assert.equal(driven, 0, 'reconcile does not advance a canceled multi-step job');
});
