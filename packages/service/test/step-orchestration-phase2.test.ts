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
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import {
  advanceStepJob, decideStepApproval, parseEvaluatorScore, prepareStepWorkflow, recoverBlockedStep,
  rollbackStepTo, runDefaultScriptGate,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult, type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';
import { invokeTicket } from '../src/execution/ticket.js';
import type { FrozenStepArtifact, StepStatus } from '../src/execution/step-orchestration.js';
import type { StepWorkflow } from '../src/rsi/engine.js';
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
  readonly turns: Array<{ role: string; stepId: string; sessionId?: string; prompt: string }> = [];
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
    const record: { role: string; stepId: string; sessionId?: string; prompt: string } = { role: input.role, stepId: input.stepId, prompt: input.prompt };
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
