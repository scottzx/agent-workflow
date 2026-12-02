/**
 * Phase 3 · A2A workbench step-bar visualisation, three companion-session observation and the
 * `awaiting_approval` / `blocked` human-recovery loop.
 *
 * These are behavioural end-to-end tests: the backend projections read real ledger state, the HTTP
 * routes run against a real `RemoteAgentGateway` server, and the frontend dictionary / queue helpers
 * are exercised as pure functions. The external world (model turns + deterministic script gates) is
 * injected through a fake {@link StepDriverAdapter}, exactly as the gateway drives it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import {
  advanceStepJob, prepareStepWorkflow,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult, type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';
import { projectApprovals } from '../src/execution/approvals-view.js';
import { projectWorkbenchTask, resolveActiveStepIndex, type WorkbenchSource } from '../src/execution/workbench.js';
import type { FrozenStepArtifact } from '../src/execution/step-orchestration.js';
import { type StepWorkflow } from '../src/rsi/engine.js';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { approvalKindLabel, blockedReasonLabel, companionRoleLabel, gateStageLabel, stepStatusLabel } from '../workbench-ui/src/glossary.js';
import { filterApprovalQueue, sortApprovalQueue } from '../workbench-ui/src/approvals-queue.js';
import { buildResetSessionRequest, canResetBlockedSession } from '../workbench-ui/src/step-actions.js';

const ORIGIN = 'root';
const TOKEN = 'p3-workbench-token';
const RELAY = 'p3-page-relay-secret-0123456789abcdefghij';

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function jsonLedger(): JobLedger {
  return new JobLedger(undefined, (_next: LedgerState) => { /* in-memory only */ });
}

/** Seed a fresh job (with its step list) directly on a ledger, exactly as execution_submit does. */
function seedJob(ledger: JobLedger, workflow: StepWorkflow, origin = ORIGIN): { jobId: string; attemptId: string } {
  const plan = prepareStepWorkflow({ stepWorkflow: workflow });
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: 'legacy:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

/** Seed a legacy single-step job (no `steps` list at all) — the "old task" shape Phase 3 must not disturb. */
function seedLegacyJob(ledger: JobLedger, origin = ORIGIN): string {
  return ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: 'legacy:host' }, input: {} }).job.jobId;
}

type Scripted = { passed: boolean; artifacts?: FrozenStepArtifact[]; feedback?: string };

class FakeAdapter implements StepDriverAdapter {
  readonly scriptQueues = new Map<string, Scripted[]>();
  readonly checklistQueues = new Map<string, string[]>();
  readonly rubricQueues = new Map<string, string[]>();
  readonly lostQueues = new Map<string, 'session_lost' | 'failed'>();
  readonly sessionSeq = new Map<string, number>();
  failExecutor = false;

  script(stepId: string, items: Scripted[]): this { this.scriptQueues.set(stepId, [...items]); return this; }
  checklist(stepId: string, verdicts: string[]): this { this.checklistQueues.set(stepId, [...verdicts]); return this; }
  rubric(stepId: string, texts: string[]): this { this.rubricQueues.set(stepId, [...texts]); return this; }
  lose(role: string, stepId: string, result: 'session_lost' | 'failed' = 'session_lost'): this {
    this.lostQueues.set(`${role}:${stepId}`, result); return this;
  }
  private newSession(role: string): string {
    const n = (this.sessionSeq.get(role) ?? 0) + 1;
    this.sessionSeq.set(role, n);
    return `${role}-sess-${n}`;
  }
  async runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
    if (input.role === 'executor' && this.failExecutor) return { status: 'failed', error: 'executor failed (test)' };
    const lost = this.lostQueues.get(`${input.role}:${input.stepId}`);
    if (lost) { this.lostQueues.delete(`${input.role}:${input.stepId}`); return { status: lost, error: `${input.role} session lost` }; }
    const sessionId = input.sessionId ?? this.newSession(input.role);
    const usage = { inputTokens: 11, outputTokens: 7, elapsedMs: 123 };
    if (input.role === 'executor') return { status: 'completed', sessionId, outputText: `executor finished ${input.stepId}`, usage };
    if (input.role === 'checker') return { status: 'completed', sessionId, outputText: this.checklistQueues.get(input.stepId)?.shift() ?? '## VERDICT: PASS', usage };
    return { status: 'completed', sessionId, outputText: this.rubricQueues.get(input.stepId)?.shift() ?? '```json\n{"pass":true,"score":5}\n```', usage };
  }
  async runScriptGate(input: StepScriptGateInput): Promise<StepScriptGateResult> {
    const item = this.scriptQueues.get(input.stepId)?.shift();
    if (!item) return { passed: true, artifacts: [] };
    if (item.passed) return { passed: true, artifacts: item.artifacts ?? [] };
    return { passed: false, artifacts: [], failedCheck: 'script', feedback: item.feedback ?? `script ${input.stepId} failed` };
  }
}

const stepOf = (ledger: JobLedger, jobId: string, stepId: string) => ledger.get(ORIGIN, jobId).steps!.find(step => step.stepId === stepId)!;

function sourceOf(ledger: JobLedger): WorkbenchSource {
  return { ledger: ledger.readonlyState(), runs: [], reviews: [], processRequests: [], actorId: 'local-owner' };
}

const threeStepWorkflow = (): StepWorkflow => ({
  schemaVersion: 2,
  steps: [
    { id: 'clone_audio', title: '获取并验证克隆音频', requiredArtifacts: ['audio/cloned.wav'],
      gates: { script: { checks: ['S1'] }, humanGate: false } },
    { id: 'drive_avatar', title: '驱动数字人生成口播视频', dependsOn: ['clone_audio'], requiredArtifacts: ['video/avatar.mp4'],
      gates: { script: { checks: ['S2'] }, checklist: { checklistRefs: ['C1'] }, rubric: { dimensions: ['lip_sync'], enforcement: 'observe' }, humanGate: false } },
    { id: 'compose_final', title: '字幕排版与最终成片', dependsOn: ['drive_avatar'], requiredArtifacts: ['output/final.mp4'],
      gates: { humanGate: true } },
  ],
});

// ---------------------------------------------------------------------------------------------
// 1. Backend projection: stepOrchestration + stepProgress on a multi-step job; both undefined on a
//    legacy single-step job (100% backwards compatible).
// ---------------------------------------------------------------------------------------------

test('backend projection: multi-step detail exposes stepOrchestration + stepProgress; legacy single-step omits both', async () => {
  const ledger = jsonLedger();
  const { jobId } = seedJob(ledger, threeStepWorkflow());
  const adapter = new FakeAdapter()
    .script('clone_audio', [{ passed: true, artifacts: [{ path: 'audio/cloned.wav', digest: 'dig-audio', size: 2048 }] }])
    .script('drive_avatar', [{ passed: true, artifacts: [{ path: 'video/avatar.mp4', digest: 'dig-video', size: 4096 }] }])
    .checklist('drive_avatar', ['## VERDICT: PASS'])
    .rubric('drive_avatar', ['```json\n{"pass":true,"score":4}\n```']);
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);

  const detail = projectWorkbenchTask(sourceOf(ledger), jobId);
  const orch = detail.stepOrchestration;
  assert.ok(orch, 'multi-step detail carries stepOrchestration');
  assert.equal(orch!.steps.length, 3);
  assert.deepEqual(orch!.steps.map(step => step.status), ['passed', 'passed', 'awaiting_approval']);
  assert.equal(orch!.currentStepId, 'compose_final');
  // Three gate receipts on step 2 (script/checklist/rubric) with the observe rubric recorded.
  assert.equal(orch!.steps[1]!.gateReceipts.script?.outcome, 'pass');
  assert.equal(orch!.steps[1]!.gateReceipts.checklist?.outcome, 'pass');
  assert.equal(orch!.steps[1]!.gateReceipts.rubric?.outcome, 'pass');
  // Frozen artifacts present with path/digest/size.
  assert.deepEqual(orch!.steps[0]!.frozenArtifacts, [{ path: 'audio/cloned.wav', digest: 'dig-audio', size: 2048 }]);
  // All three companion sessions were lazily created, each with a sessionId + usage observation.
  for (const role of ['executor', 'checker', 'evaluator'] as const) {
    assert.ok(orch!.sessions?.[role]?.sessionId, `${role} companion session is exposed`);
    assert.equal(orch!.sessions?.[role]?.usage?.inputTokens, 11, `${role} usage is exposed`);
  }
  // stepProgress focuses the current (awaiting) step.
  assert.ok(detail.stepProgress);
  assert.equal(detail.stepProgress!.currentIndex, 3);
  assert.equal(detail.stepProgress!.total, 3);
  assert.equal(detail.stepProgress!.currentStepId, 'compose_final');
  assert.equal(detail.stepProgress!.currentStatus, 'awaiting_approval');

  // A legacy single-step job exposes neither field.
  const legacyId = seedLegacyJob(ledger);
  const legacy = projectWorkbenchTask(sourceOf(ledger), legacyId);
  assert.equal(legacy.stepOrchestration, undefined);
  assert.equal(legacy.stepProgress, undefined);
});

// ---------------------------------------------------------------------------------------------
// 2. Approvals aggregation: awaiting_approval + blocked steps become step_gate items; running /
//    passed / locked / canceled never enter the queue.
// ---------------------------------------------------------------------------------------------

test('approvals: only awaiting_approval / blocked steps become step_gate items, with detail and default counts', () => {
  const ledger = jsonLedger();
  // awaiting_approval
  const awaiting = seedJob(ledger, { schemaVersion: 2, steps: [{ id: 'a1', title: '待放行步', gates: { humanGate: true } }] });
  ledger.transitionJobStep(ORIGIN, awaiting.jobId, 'a1', { type: 'submit', resultRevision: 'ra', resultDigest: 'da' });
  // blocked (checker lost)
  const blocked = seedJob(ledger, { schemaVersion: 2, steps: [{ id: 'b1', title: '阻塞步', gates: { humanGate: false } }] });
  ledger.transitionJobStep(ORIGIN, blocked.jobId, 'b1', { type: 'session_lost', role: 'checker', detail: 'checker disconnected' });
  // running (never queued)
  seedJob(ledger, { schemaVersion: 2, steps: [{ id: 'r1', title: '执行中步', gates: { humanGate: false } }] });
  // passed (never queued)
  const passed = seedJob(ledger, { schemaVersion: 2, steps: [{ id: 'p1', title: '已通过步', gates: { humanGate: false } }] });
  ledger.transitionJobStep(ORIGIN, passed.jobId, 'p1', { type: 'submit' });
  // legacy single-step (never queued)
  seedLegacyJob(ledger);

  const view = projectApprovals(sourceOf(ledger));
  assert.equal(view.counts.step_gate, 2, 'two step gates pending');
  const gates = view.items.filter(item => item.kind === 'step_gate');
  assert.equal(gates.length, 2);
  assert.ok(view.items.some(item => item.kind === 'step_gate'), 'the global view carries step_gate items');

  const awaitingItem = gates.find(item => item.kind === 'step_gate' && item.stepGate?.mode === 'awaiting_approval')!;
  assert.ok(awaitingItem);
  assert.match(awaitingItem.title, /第 1\/1 步/);
  assert.match(awaitingItem.title, /待人工放行/);
  assert.equal(awaitingItem.stepGate!.stepId, 'a1');
  assert.equal(awaitingItem.stepGate!.resultRevision, 'ra');
  assert.equal(awaitingItem.stepGate!.resultDigest, 'da');

  const blockedItem = gates.find(item => item.kind === 'step_gate' && item.stepGate?.mode === 'blocked')!;
  assert.ok(blockedItem);
  assert.match(blockedItem.title, /阻塞待处理/);
  assert.equal(blockedItem.stepGate!.blockedReason, 'session_lost');
  assert.equal(blockedItem.stepGate!.blockedSessionRole, 'checker');
  assert.ok(blockedItem.stepGate!.blockedDetail);

  // running / passed / legacy jobs contribute nothing.
  const queuedJobIds = new Set(gates.map(item => item.jobId));
  assert.deepEqual([...queuedJobIds].sort(), [awaiting.jobId, blocked.jobId].sort());

  // A scoped (case-inbox) read never carries step_gate items; its counts still default step_gate to 0.
  const scoped = projectApprovals(sourceOf(ledger), { jobIds: new Set([awaiting.jobId]) });
  assert.equal(scoped.items.length, 0, 'a scoped (case-inbox) read carries no step_gate items');
  assert.equal(scoped.counts.step_gate, 0);
});

// ---------------------------------------------------------------------------------------------
// 3. HTTP page routes: security (PAGE_ONLY_ROUTES / origin), auth, and the full business loop.
// ---------------------------------------------------------------------------------------------

async function httpFixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'p3-gw-'));
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户', pageRelaySecret: RELAY } };
  const host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(done => setImmediate(done));
  t.after(async () => { try { await host.close(); } catch { /* already closed */ } rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${host.port}`;
  const request = (path: string, init: RequestInit = {}, credential: string | null = TOKEN) => fetch(base + path, {
    ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
  });
  return { gateway: host.gateway, base, request };
}
const postBody = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const relayed = (body: unknown, secret = RELAY): RequestInit => ({ ...postBody(body), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': secret } });
const decidePath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/decide`;
const recoverPath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/recover`;
const rollbackPath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/rollback`;

/** Log the workbench page in and return its session cookie (the page channel). */
async function pageCookie(base: string): Promise<string> {
  const response = await fetch(`${base}/workbench/ui/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(response.status, 200, 'page login succeeds');
  return (response.headers.get('set-cookie') ?? '').split(';')[0]!;
}

test('HTTP step routes: PAGE_ONLY_ROUTES + origin reject, invalid body 400, page/relay decide advances and persists', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  // A waiting step that a person approves.
  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: '第一步', gates: { humanGate: true } },
    { id: 's2', title: '第二步', dependsOn: ['s1'], gates: { humanGate: false } },
  ] };
  const { jobId } = seedJob(f.gateway.ledger, wf);
  f.gateway.ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' });

  // (a) No page session, no relay secret → PAGE_ONLY_ROUTES rejects with 403.
  assert.equal((await f.request(decidePath(jobId, 's1'), postBody({ decision: 'approve', resultRevision: 'r1', resultDigest: 'd1' }))).status, 403);
  // (b) A wrong/absent Origin on the bearer path is rejected (403).
  assert.equal((await f.request(decidePath(jobId, 's1'), { ...postBody({ decision: 'approve' }), headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' } })).status, 403);
  // (c) The page channel without a same-origin Origin is rejected (403) — the CSRF/same-origin guard.
  const noOrigin = await fetch(`${f.base}/workbench/ui/api/tasks/${jobId}/steps/s1/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }) });
  assert.equal(noOrigin.status, 403);
  // (d) Relay with a wrong secret is rejected (403).
  assert.equal((await f.request(decidePath(jobId, 's1'), relayed({ decision: 'approve' }, 'wrong-secret'))).status, 403);
  // (e) A schema-invalid body is 400.
  assert.equal((await f.request(decidePath(jobId, 's1'), relayed({}))).status, 400);
  // (f) Unknown job → 404; unknown step → 404 (never a bare 500).
  assert.equal((await f.request(decidePath('nope', 's1'), relayed({ decision: 'approve' }))).status, 404);
  assert.equal((await f.request(decidePath(jobId, 'ghost'), relayed({ decision: 'approve', resultRevision: 'r1', resultDigest: 'd1' }))).status, 404);

  // (g) The authenticated page approves: bound to revision+digest, the step passes and the next step runs to passed.
  const cookie = await pageCookie(f.base);
  const approved = await fetch(`${f.base}/workbench/ui/api/tasks/${jobId}/steps/s1/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: f.base, Cookie: cookie },
    body: JSON.stringify({ decision: 'approve', resultRevision: 'r1', resultDigest: 'd1' }),
  });
  assert.equal(approved.status, 200, 'page approve succeeds');
  const body = await approved.json() as { stepOrchestration?: { steps: { status: string }[] }; executionStatus: string };
  assert.deepEqual(body.stepOrchestration?.steps.map(step => step.status), ['passed', 'passed']);
  const view = f.gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.executionStatus, 'completed');
  assert.equal(view.steps![0]!.decidedBy?.kind, 'person');
  assert.equal(view.steps![0]!.decidedBy?.via, 'page', 'the page channel is recorded');

  // (h) Relay decides another waiting step identically (via = relay).
  const wf2: StepWorkflow = { schemaVersion: 2, steps: [{ id: 't1', title: '待放行 2', gates: { humanGate: true } }] };
  const second = seedJob(f.gateway.ledger, wf2);
  f.gateway.ledger.transitionJobStep(ORIGIN, second.jobId, 't1', { type: 'submit', resultRevision: 'r2', resultDigest: 'd2' });
  const relayRes = await f.request(decidePath(second.jobId, 't1'), relayed({ decision: 'approve', resultRevision: 'r2', resultDigest: 'd2' }));
  assert.equal(relayRes.status, 200);
  assert.equal(f.gateway.ledger.get(ORIGIN, second.jobId).steps![0]!.decidedBy?.via, 'relay');
});

test('HTTP /recover: retry, reset_session (only the lost slot) and takeover_pass all close the loop', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  // (a) retry: an executor-lost step resumes and completes.
  const retryJob = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'x1', title: '重试步', gates: { humanGate: false } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, retryJob.jobId, 'x1', { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  assert.equal(stepOf(f.gateway.ledger, retryJob.jobId, 'x1').status, 'blocked');
  const retryRes = await f.request(recoverPath(retryJob.jobId, 'x1'), relayed({ action: 'retry' }));
  assert.equal(retryRes.status, 200);
  assert.notEqual(stepOf(f.gateway.ledger, retryJob.jobId, 'x1').status, 'blocked', 'retry resumes the step');

  // (b) reset_session: only the disconnected checker slot resets; healthy executor/evaluator survive.
  const resetJob = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'y1', title: '重置步', gates: { humanGate: false } }] });
  f.gateway.ledger.updateCompanionSession(ORIGIN, resetJob.jobId, 'executor', { status: 'active', sessionId: 'exec-healthy', resetCount: 0 });
  f.gateway.ledger.updateCompanionSession(ORIGIN, resetJob.jobId, 'checker', { status: 'lost', sessionId: 'checker-dead', resetCount: 0 });
  f.gateway.ledger.updateCompanionSession(ORIGIN, resetJob.jobId, 'evaluator', { status: 'active', sessionId: 'eval-healthy', resetCount: 0 });
  f.gateway.ledger.transitionJobStep(ORIGIN, resetJob.jobId, 'y1', { type: 'session_lost', role: 'checker', detail: 'checker lost' });
  const resetRes = await f.request(recoverPath(resetJob.jobId, 'y1'), relayed({ action: 'reset_session', role: 'checker' }));
  assert.equal(resetRes.status, 200);
  const afterReset = f.gateway.ledger.get(ORIGIN, resetJob.jobId);
  assert.equal(afterReset.sessions?.checker?.resetCount, 1, 'the disconnected checker slot was reset exactly once');
  assert.notEqual(afterReset.sessions?.checker?.sessionId, 'checker-dead', 'the dead checker session was cleared');
  assert.equal(afterReset.sessions?.executor?.sessionId, 'exec-healthy', 'the healthy executor slot is untouched');
  assert.equal(afterReset.sessions?.evaluator?.sessionId, 'eval-healthy', 'the healthy evaluator slot is untouched');

  // (c) takeover_pass: a person supplies the artifacts and passes a blocked step.
  const takeJob = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'z1', title: '接管步', gates: { humanGate: false } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, takeJob.jobId, 'z1', { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  const takeRes = await f.request(recoverPath(takeJob.jobId, 'z1'), relayed({
    action: 'takeover_pass', resultRevision: 'manual-r1', resultDigest: 'manual-d1',
    frozenArtifacts: [{ path: 'output/final.mp4', digest: 'manual-d1', size: 100 }],
  }));
  assert.equal(takeRes.status, 200);
  const taken = stepOf(f.gateway.ledger, takeJob.jobId, 'z1');
  assert.equal(taken.status, 'passed');
  assert.deepEqual(taken.frozenArtifacts, [{ path: 'output/final.mp4', digest: 'manual-d1', size: 100 }]);
  assert.equal(f.gateway.ledger.get(ORIGIN, takeJob.jobId).executionStatus, 'completed');

  // (d) Invalid recover body → 400; recover on a non-blocked step → 409.
  assert.equal((await f.request(recoverPath(takeJob.jobId, 'z1'), relayed({ action: 'nope' }))).status, 400);
  assert.equal((await f.request(recoverPath(takeJob.jobId, 'z1'), relayed({ action: 'retry' }))).status, 409);
});

test('HTTP /rollback: re-freezes nothing, unfreezes the target step and re-locks every later step', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 'r1', title: '第一步', gates: { humanGate: false } },
    { id: 'r2', title: '第二步', dependsOn: ['r1'], gates: { humanGate: false } },
    { id: 'r3', title: '第三步', dependsOn: ['r2'], gates: { humanGate: false } },
  ] };
  const { jobId } = seedJob(f.gateway.ledger, wf);
  await advanceStepJob(f.gateway.ledger, adapter, ORIGIN, jobId);
  assert.deepEqual(f.gateway.ledger.get(ORIGIN, jobId).steps!.map(step => step.status), ['passed', 'passed', 'passed']);

  // After the rollback the target step runs again; force that re-run to block so the re-lock is observable.
  adapter.failExecutor = true;
  const res = await f.request(rollbackPath(jobId, 'r1'), relayed({ note: '回退重跑' }));
  assert.equal(res.status, 200);
  const view = f.gateway.ledger.get(ORIGIN, jobId);
  assert.notEqual(view.steps![0]!.status, 'passed', 'the target step is unfrozen');
  assert.deepEqual(view.steps!.slice(1).map(step => step.status), ['locked', 'locked'], 'every later step is re-locked');
  // Rollback on a locked step is an illegal transition → 409.
  assert.equal((await f.request(rollbackPath(jobId, 'r3'), relayed({}))).status, 409);
});

// ---------------------------------------------------------------------------------------------
// 4. Step-level `progress` subscription events fire while active, de-duplicate by eventKey, and
//    never pre-empt the single whole-job `terminal` event.
// ---------------------------------------------------------------------------------------------

test('step progress subscriber events fire per transition, dedupe by eventKey, and terminal stays exclusive to completion', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const fanouts: Array<{ event?: string; eventKey?: string; status?: string; summary?: string }> = [];
  const gw = f.gateway as unknown as { fanoutSubscribers: (input: { event?: string; eventKey?: string; status?: string; summary?: string }) => void };
  const original = gw.fanoutSubscribers.bind(f.gateway);
  gw.fanoutSubscribers = input => { fanouts.push({ event: input.event, eventKey: input.eventKey, status: input.status, summary: input.summary }); return original(input); };

  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: '第一步', gates: { humanGate: false } },
    { id: 's2', title: '第二步', dependsOn: ['s1'], gates: { humanGate: true } },
  ] };
  const { jobId } = seedJob(f.gateway.ledger, wf);

  await f.gateway.reconcile();
  assert.equal(stepOf(f.gateway.ledger, jobId, 's1').status, 'passed');
  assert.equal(stepOf(f.gateway.ledger, jobId, 's2').status, 'awaiting_approval');

  const progress = fanouts.filter(item => item.event === 'progress');
  assert.ok(progress.length >= 1, 'step progress events fired');
  assert.ok(progress.every(item => (item.eventKey ?? '').startsWith('step-progress:')), 'progress uses the step-progress event key namespace');
  assert.ok(progress.every(item => /第 \d+\/2 步/.test(item.summary ?? '')), 'progress summary names the k/N step');
  const terminalBefore = fanouts.filter(item => item.event === 'terminal');
  assert.equal(terminalBefore.length, 0, 'no terminal event while the job awaits human approval');

  // Repeated reconcile at the same job version adds no new distinct step-progress key (deterministic dedupe).
  const distinctBefore = new Set(progress.map(item => item.eventKey));
  await f.gateway.reconcile();
  const progressAfter = fanouts.filter(item => item.event === 'progress');
  const distinctAfter = new Set(progressAfter.map(item => item.eventKey));
  assert.deepEqual([...distinctAfter].sort(), [...distinctBefore].sort(), 'no new step-progress key on an unchanged reconcile');

  // Approving the final step completes the job: exactly one terminal fan-out, and no progress for a terminal status.
  const candidate = stepOf(f.gateway.ledger, jobId, 's2');
  await f.gateway.decideWorkbenchStep(jobId, 's2', { decision: 'approve', resultRevision: candidate.resultRevision, resultDigest: candidate.resultDigest }, 'page');
  assert.equal(f.gateway.ledger.get(ORIGIN, jobId).executionStatus, 'completed');
  const terminalAfter = fanouts.filter(item => item.event === 'terminal');
  assert.equal(terminalAfter.length, 1, 'exactly one whole-job terminal event on completion');
  assert.equal(terminalAfter[0]!.status, 'completed');
  await f.gateway.reconcile();
  assert.equal(fanouts.filter(item => item.event === 'terminal').length, 1, 'terminal is never duplicated');
});

// ---------------------------------------------------------------------------------------------
// 5. Frontend dictionary + queue pure functions, plus the deprecated-term static scan (0 violations).
// ---------------------------------------------------------------------------------------------

test('frontend glossary + approvals queue: step_gate and step labels/order/filter', () => {
  assert.equal(approvalKindLabel('step_gate', 'zh-CN'), '步骤门禁');
  assert.equal(approvalKindLabel('step_gate', 'en'), 'Step Gate');

  assert.equal(stepStatusLabel('locked', 'zh-CN'), '未解锁');
  assert.equal(stepStatusLabel('running', 'zh-CN'), '执行中');
  assert.equal(stepStatusLabel('checking', 'zh-CN'), '门阀检查中');
  assert.equal(stepStatusLabel('awaiting_approval', 'zh-CN'), '待人工放行');
  assert.equal(stepStatusLabel('passed', 'zh-CN'), '已通过');
  assert.equal(stepStatusLabel('blocked', 'zh-CN'), '阻塞待处理');
  assert.equal(stepStatusLabel('canceled', 'zh-CN'), '已中止');
  assert.equal(stepStatusLabel('blocked', 'en'), 'Blocked');

  assert.equal(gateStageLabel('script', 'zh-CN'), '脚本关口');
  assert.equal(gateStageLabel('checklist', 'zh-CN'), '交叉复审');
  assert.equal(gateStageLabel('rubric', 'zh-CN'), '评分评价');
  assert.equal(companionRoleLabel('executor', 'zh-CN'), '执行工位');
  assert.equal(companionRoleLabel('checker', 'zh-CN'), '交叉复审');
  assert.equal(companionRoleLabel('evaluator', 'zh-CN'), '评分评价');
  assert.equal(blockedReasonLabel('bounce_limit_exceeded', 'zh-CN'), '打回超限');
  assert.equal(blockedReasonLabel('session_lost', 'zh-CN'), '会话断连');
  assert.equal(blockedReasonLabel('gate_error', 'zh-CN'), '门禁异常');

  const t0 = '2026-12-02T00:00:00.000Z';
  const entries = [
    { kind: 'proposal' as const, createdAt: t0 },
    { kind: 'handoff' as const, createdAt: t0 },
    { kind: 'review' as const, createdAt: t0 },
    { kind: 'step_gate' as const, createdAt: t0 },
    { kind: 'process_request' as const, createdAt: t0 },
  ];
  assert.deepEqual(sortApprovalQueue(entries, Date.parse(t0)).map(item => item.kind), ['process_request', 'step_gate', 'review', 'handoff', 'proposal']);
  assert.deepEqual(filterApprovalQueue(entries, 'step_gate', 'all', Date.parse(t0)).map(item => item.kind), ['step_gate']);
});

test('frontend source contains none of the deprecated abstract legacy terms (0 violations)', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const uiSrcDir = join(repoRoot, 'packages/service/workbench-ui/src');
  const deprecated = ['全部渠道', '过程请求', '规范提议', '交接提议', '程序检查', '晋升 Formal', '任务单'];
  const violations: string[] = [];
  for (const file of readdirSync(uiSrcDir).filter(name => /\.(?:ts|tsx)$/.test(name))) {
    const lines = readFileSync(join(uiSrcDir, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      for (const term of deprecated) if (line.includes(term)) violations.push(`${file}:${index + 1} contains "${term}"`);
    });
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

// ---------------------------------------------------------------------------------------------
// 6. CR Round 1 regression (M1 / M3 / S5 / S6): route status codes, queue cleanup after a
//    decision, reset_session never touching a healthy slot, cancel-from-blocked, and the pure
//    step-action helpers plus the shared active-step resolver.
// ---------------------------------------------------------------------------------------------

/** One job whose only step is blocked at `bounce_limit_exceeded` with NO recorded lost session. */
function seedBounceBlocked(ledger: JobLedger): string {
  const { jobId } = seedJob(ledger, { schemaVersion: 2, steps: [
    { id: 'b1', title: '打回超限步', gates: { script: { checks: ['S1'], maxBounces: 0 }, humanGate: false } },
  ] });
  ledger.transitionJobStep(ORIGIN, jobId, 'b1', { type: 'submit' });
  ledger.transitionJobStep(ORIGIN, jobId, 'b1', { type: 'gate_bounce', stage: 'script' });
  return jobId;
}

const stepGateItemsFor = (ledger: JobLedger, jobId: string) =>
  projectApprovals(sourceOf(ledger)).items.filter(item => item.kind === 'step_gate' && item.jobId === jobId);

test('M1: GET /decide is 405, semantic-invalid bodies & malformed URI stepId are 400, bearer-only recover/rollback are 403', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const { jobId } = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 's1', title: '第一步', gates: { humanGate: true } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' });
  const blockedJob = seedBounceBlocked(f.gateway.ledger);

  // A read verb on a write route is 405, not 404 and not a decision.
  assert.equal((await f.request(decidePath(jobId, 's1'), { method: 'GET' })).status, 405);
  assert.equal((await f.request(recoverPath(blockedJob, 'b1'), { method: 'GET' })).status, 405);

  // Semantically incomplete bodies are 400 (Zod refinement), never the generic 404.
  assert.equal((await f.request(decidePath(jobId, 's1'), relayed({ decision: 'approve' }))).status, 400, 'approve without candidate is 400');
  assert.equal((await f.request(decidePath(jobId, 's1'), relayed({ decision: 'request_changes' }))).status, 400, 'request_changes without note is 400');
  assert.equal((await f.request(recoverPath(blockedJob, 'b1'), relayed({ action: 'takeover_pass' }))).status, 400, 'takeover_pass without candidate/artifacts is 400');

  // A malformed %-encoded stepId is a bad request (400) exactly like a bad jobId, never a 404.
  assert.equal((await f.request(`/workbench/tasks/${jobId}/steps/%E0%A4%A/decide`, relayed({ decision: 'approve', resultRevision: 'r1', resultDigest: 'd1' }))).status, 400);
  assert.equal((await f.request(`/workbench/tasks/${jobId}/steps/%E0%A4%A/recover`, relayed({ action: 'retry' }))).status, 400);

  // A plain bearer token with no page relay may not reach the page-only recover/rollback routes.
  assert.equal((await f.request(recoverPath(blockedJob, 'b1'), postBody({ action: 'retry' }))).status, 403);
  assert.equal((await f.request(rollbackPath(blockedJob, 'b1'), postBody({}))).status, 403);
});

test('M3/S6: a decided step leaves the workbenchApprovals step_gate queue (approve / recover / cancel / request_changes)', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  // approve → the step passes and its gate item is gone.
  const approved = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'a1', title: '放行步', gates: { humanGate: true } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, approved.jobId, 'a1', { type: 'submit', resultRevision: 'ra', resultDigest: 'da' });
  assert.equal(stepGateItemsFor(f.gateway.ledger, approved.jobId).length, 1);
  assert.equal((await f.request(decidePath(approved.jobId, 'a1'), relayed({ decision: 'approve', resultRevision: 'ra', resultDigest: 'da' }))).status, 200);
  assert.equal(stepGateItemsFor(f.gateway.ledger, approved.jobId).length, 0, 'approve empties the queue');

  // recover(retry) → the lost executor resumes, passes, and its gate item is gone.
  const recovered = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'r1', title: '恢复步', gates: { humanGate: false } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, recovered.jobId, 'r1', { type: 'session_lost', role: 'executor', detail: 'lost' });
  assert.equal(stepGateItemsFor(f.gateway.ledger, recovered.jobId).length, 1);
  assert.equal((await f.request(recoverPath(recovered.jobId, 'r1'), relayed({ action: 'retry' }))).status, 200);
  assert.equal(stepGateItemsFor(f.gateway.ledger, recovered.jobId).length, 0, 'recover empties the queue');

  // cancel a blocked step → canceled, gate item gone.
  const canceled = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'c1', title: '中止步', gates: { humanGate: false } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, canceled.jobId, 'c1', { type: 'session_lost', role: 'executor', detail: 'lost' });
  assert.equal(stepGateItemsFor(f.gateway.ledger, canceled.jobId).length, 1);
  assert.equal((await f.request(decidePath(canceled.jobId, 'c1'), relayed({ decision: 'cancel', note: '中止' }))).status, 200);
  assert.equal(stepGateItemsFor(f.gateway.ledger, canceled.jobId).length, 0, 'cancel empties the queue');

  // request_changes → the awaiting_approval gate leaves the queue (the step resumes and then blocks again).
  adapter.failExecutor = true;
  const revised = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'q1', title: '退修步', gates: { humanGate: true } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, revised.jobId, 'q1', { type: 'submit', resultRevision: 'rq', resultDigest: 'dq' });
  assert.ok(stepGateItemsFor(f.gateway.ledger, revised.jobId).some(item => item.stepGate?.mode === 'awaiting_approval'));
  assert.equal((await f.request(decidePath(revised.jobId, 'q1'), relayed({ decision: 'request_changes', note: '请重做' }))).status, 200);
  assert.ok(!stepGateItemsFor(f.gateway.ledger, revised.jobId).some(item => item.stepGate?.mode === 'awaiting_approval'), 'the awaiting gate left the queue after request_changes');
});

test('S6: bounce_limit_exceeded reset_session without a role never touches a healthy executor slot', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  adapter.failExecutor = true; // keep the post-reset advance from rewriting the executor slot
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const jobId = seedBounceBlocked(f.gateway.ledger);
  const blocked = stepOf(f.gateway.ledger, jobId, 'b1');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.blockedReason, 'bounce_limit_exceeded');
  assert.equal(blocked.blockedSessionRole, undefined, 'a bounce-limit block names no lost session');
  f.gateway.ledger.updateCompanionSession(ORIGIN, jobId, 'executor', { status: 'active', sessionId: 'exec-healthy', resetCount: 5 });

  const res = await f.request(recoverPath(jobId, 'b1'), relayed({ action: 'reset_session' }));
  assert.equal(res.status, 200);
  const after = f.gateway.ledger.get(ORIGIN, jobId);
  assert.equal(after.sessions?.executor?.sessionId, 'exec-healthy', 'healthy executor session id is untouched');
  assert.equal(after.sessions?.executor?.resetCount, 5, 'healthy executor resetCount is untouched');
});

test('S6: a blocked step can be aborted whole with /decide { decision: cancel }', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const { jobId } = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: 'k1', title: '阻塞步', gates: { humanGate: false } }] });
  f.gateway.ledger.transitionJobStep(ORIGIN, jobId, 'k1', { type: 'session_lost', role: 'executor', detail: 'lost' });
  assert.equal(stepOf(f.gateway.ledger, jobId, 'k1').status, 'blocked');

  const res = await f.request(decidePath(jobId, 'k1'), relayed({ decision: 'cancel', note: '人工中止整单' }));
  assert.equal(res.status, 200);
  assert.equal(stepOf(f.gateway.ledger, jobId, 'k1').status, 'canceled');
  assert.equal(f.gateway.ledger.get(ORIGIN, jobId).executionStatus, 'canceled');
});

test('S5/S6: reset-session pure helpers never fabricate a role, and resolveActiveStepIndex names the same step', () => {
  // Only a lost session that names its role may be reopened.
  assert.equal(canResetBlockedSession({ blockedReason: 'session_lost', blockedSessionRole: 'checker' }), true);
  assert.equal(canResetBlockedSession({ blockedReason: 'session_lost' }), false);
  assert.equal(canResetBlockedSession({ blockedReason: 'bounce_limit_exceeded' }), false);
  assert.equal(canResetBlockedSession({ blockedReason: 'gate_error' }), false);

  // The request carries `role` only when the block recorded one; no `'executor'` default is invented.
  assert.deepEqual(buildResetSessionRequest({ blockedReason: 'session_lost', blockedSessionRole: 'checker' }, ' 重开 '), { action: 'reset_session', role: 'checker', note: '重开' });
  assert.deepEqual(buildResetSessionRequest({ blockedReason: 'session_lost', blockedSessionRole: 'executor' }), { action: 'reset_session', role: 'executor' });
  assert.deepEqual(buildResetSessionRequest({ blockedReason: 'bounce_limit_exceeded' }, '  '), { action: 'reset_session' });
  assert.deepEqual(buildResetSessionRequest({ blockedReason: 'gate_error' }), { action: 'reset_session' });

  // resolveActiveStepIndex: explicit currentStepId → first active → first pending → last.
  const steps = [
    { stepId: 's1', status: 'passed' as const },
    { stepId: 's2', status: 'awaiting_approval' as const },
    { stepId: 's3', status: 'locked' as const },
  ];
  assert.equal(resolveActiveStepIndex(steps), 1);
  assert.equal(resolveActiveStepIndex(steps, 's3'), 2);
  assert.equal(resolveActiveStepIndex([{ stepId: 'a', status: 'passed' as const }, { stepId: 'b', status: 'running' as const }, { stepId: 'c', status: 'locked' as const }]), 1);
  assert.equal(resolveActiveStepIndex([{ stepId: 'a', status: 'passed' as const }, { stepId: 'b', status: 'locked' as const }]), 1);
  assert.equal(resolveActiveStepIndex([{ stepId: 'a', status: 'passed' as const }, { stepId: 'b', status: 'canceled' as const }]), 1);
  assert.equal(resolveActiveStepIndex([], undefined), 0);
});
