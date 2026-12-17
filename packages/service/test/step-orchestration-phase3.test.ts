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
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import {
  advanceStepJob, prepareStepWorkflow, buildStepDispatchPrompt, buildCheckerPrompt, artifactsDigest, mergeFrozenArtifacts, normalizeSafeHttpUrl,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult, type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';
import { projectApprovals } from '../src/execution/approvals-view.js';
import { workbenchCases, projectWorkbenchCase, projectWorkbenchCaseList } from '../src/execution/case-view.js';
import { projectWorkbenchTask, resolveActiveStepIndex, workbenchSnapshot, type WorkbenchSource } from '../src/execution/workbench.js';
import { initializeSteps, type FrozenStepArtifact, type StepRecord } from '../src/execution/step-orchestration.js';
import { type StepWorkflow } from '../src/rsi/engine.js';
import { serveA2AGateway, frozenArtifactSchema, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { approvalKindLabel, blockedReasonLabel, companionRoleLabel, gateStageLabel, stepStatusLabel } from '../workbench-ui/src/glossary.js';
import { filterApprovalQueue, sortApprovalQueue } from '../workbench-ui/src/approvals-queue.js';
import { buildResetSessionRequest, canResetBlockedSession } from '../workbench-ui/src/step-actions.js';
import { createTaskReloader } from '../workbench-ui/src/task-reload.js';
import {
  collectPreviewableArtifactPaths, formatStepProgressBadge, hasPreviewableArtifact, isPreviewableArtifact,
  parseWorkflowBlueprint, summarizeStepControlNodes,
} from '../workbench-ui/src/step-viz.js';
import type { AcpStepRecord } from '../workbench-ui/src/types.js';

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
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

/** Seed a legacy single-step job (no `steps` list at all) — the "old task" shape Phase 3 must not disturb. */
function seedLegacyJob(ledger: JobLedger, origin = ORIGIN): string {
  return ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: 'host:host' }, input: {} }).job.jobId;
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

  // A scoped (case-inbox) read now also surfaces its own step gates: the awaiting step's gate for this
  // job scope is visible, while the blocked job (a different jobId, outside this scope) never leaks in.
  const scoped = projectApprovals(sourceOf(ledger), { jobIds: new Set([awaiting.jobId]) });
  const scopedGates = scoped.items.filter(item => item.kind === 'step_gate');
  assert.equal(scopedGates.length, 1, 'a scoped read carries its own in-scope step_gate');
  assert.equal(scopedGates[0]!.jobId, awaiting.jobId);
  assert.equal(scoped.counts.step_gate, 1, 'the scoped read counts its step_gate');
  assert.equal(scoped.items.some(item => item.jobId === blocked.jobId), false, 'a step gate from an out-of-scope job never leaks');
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
  const { jobId, attemptId } = seedJob(f.gateway.ledger, wf);
  f.gateway.ledger.knownNotSubmitted(attemptId, { executionStatus: 'canceled', diagnostic: 'test seed: initial submit not dispatched' });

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

// ---------------------------------------------------------------------------------------------
// 7. PR #85 follow-up · Optimization 1: `FrozenStepArtifact.size` is optional end to end. A human
//    takeover from a remote page omits `size` (no fabricated byte count); the prompt builders and the
//    candidate digest never splice a literal `undefined` / `undefinedB`; the gateway still rejects an
//    invalid size when one is supplied.
// ---------------------------------------------------------------------------------------------

test('P4-opt1: a takeover artifact with no size flows through the state machine and never fabricates a byte count', () => {
  const ledger = jsonLedger();
  const { jobId } = seedJob(ledger, { schemaVersion: 2, steps: [{ id: 's1', title: '接管步', gates: { humanGate: false } }] });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'lost' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', {
    type: 'recover_takeover_pass', decidedBy: { kind: 'person', id: 'local-owner' },
    resultRevision: 'r1', resultDigest: 'd1', frozenArtifacts: [{ path: 'out/final.mp4', digest: 'd1' }],
  });
  const step = stepOf(ledger, jobId, 's1');
  assert.equal(step.status, 'passed');
  assert.deepEqual(step.frozenArtifacts, [{ path: 'out/final.mp4', digest: 'd1' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(step.frozenArtifacts![0], 'size'), false, 'no size key is injected');
});

test('P4-opt1: prompt builders render a size-less artifact without "undefinedB"; a real size still renders', () => {
  const step = initializeSteps([{ stepId: 's1', title: 'Step 1', gates: { humanGate: false } }], '2026-12-02T00:00:00.000Z')[0]!;
  const injected: FrozenStepArtifact[] = [
    { path: 'audio/cloned.wav', digest: 'd-audio' },
    { path: 'video/avatar.mp4', digest: 'd-video', size: 2048 },
  ];

  const dispatch = buildStepDispatchPrompt({ step, title: 'Step 1', targetPrompt: 'do it', injectedArtifacts: injected });
  assert.match(dispatch, /- audio\/cloned\.wav（digest=d-audio）/);
  assert.match(dispatch, /- video\/avatar\.mp4（digest=d-video，size=2048B）/);
  assert.doesNotMatch(dispatch, /undefinedB/, 'no fabricated byte count for a size-less artifact');

  const checker = buildCheckerPrompt({ step, title: 'Step 1', checklistRefs: ['C1'], artifacts: injected, blind: true, incremental: false });
  assert.match(checker, /- audio\/cloned\.wav（digest=d-audio）/);
  assert.match(checker, /- video\/avatar\.mp4（digest=d-video，size=2048B）/);
  assert.doesNotMatch(checker, /undefinedB/);
});

test('P4-opt1: artifactsDigest omits the size field entirely when absent and never hashes the literal "undefined"', () => {
  const noSize: FrozenStepArtifact[] = [{ path: 'a.wav', digest: 'd1' }];
  assert.equal(artifactsDigest(noSize, 'fallback'), createHash('sha256').update('a.wav:d1').digest('hex'));
  assert.notEqual(artifactsDigest(noSize, 'fallback'), createHash('sha256').update('a.wav:d1:undefined').digest('hex'));
  const withSize: FrozenStepArtifact[] = [{ path: 'a.wav', digest: 'd1', size: 2048 }];
  assert.equal(artifactsDigest(withSize, 'fallback'), createHash('sha256').update('a.wav:d1:2048').digest('hex'));
});

test('P4-opt1: HTTP /recover takeover_pass accepts a size-less artifact; a negative/non-integer size is still 400', async (t) => {
  const f = await httpFixture(t);
  const adapter = new FakeAdapter();
  (f.gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => adapter;

  const blockedJob = (stepId: string) => {
    const seeded = seedJob(f.gateway.ledger, { schemaVersion: 2, steps: [{ id: stepId, title: '接管步', gates: { humanGate: false } }] });
    f.gateway.ledger.transitionJobStep(ORIGIN, seeded.jobId, stepId, { type: 'session_lost', role: 'executor', detail: 'executor lost' });
    return seeded.jobId;
  };

  const okJob = blockedJob('z1');
  const ok = await f.request(recoverPath(okJob, 'z1'), relayed({
    action: 'takeover_pass', resultRevision: 'm1', resultDigest: 'd1',
    frozenArtifacts: [{ path: 'out/final.mp4', digest: 'd1' }],
  }));
  assert.equal(ok.status, 200, 'a size-less takeover is accepted');
  const landed = stepOf(f.gateway.ledger, okJob, 'z1');
  assert.equal(landed.status, 'passed');
  assert.deepEqual(landed.frozenArtifacts, [{ path: 'out/final.mp4', digest: 'd1' }]);
  assert.equal(landed.frozenArtifacts![0]!.size, undefined, 'no fabricated byte count lands on disk');

  const negJob = blockedJob('z2');
  assert.equal((await f.request(recoverPath(negJob, 'z2'), relayed({
    action: 'takeover_pass', resultRevision: 'm2', resultDigest: 'd2',
    frozenArtifacts: [{ path: 'a', digest: 'd2', size: -1 }],
  }))).status, 400, 'a negative size is still rejected');

  const fracJob = blockedJob('z3');
  assert.equal((await f.request(recoverPath(fracJob, 'z3'), relayed({
    action: 'takeover_pass', resultRevision: 'm3', resultDigest: 'd3',
    frozenArtifacts: [{ path: 'a', digest: 'd3', size: 1.5 }],
  }))).status, 400, 'a non-integer size is still rejected');
});

// ---------------------------------------------------------------------------------------------
// 8. PR #85 follow-up · Optimization 2: a case inbox surfaces its own multi-step `step_gate` items
//    (awaiting_approval + blocked) with metadata, excludes non-gate steps, and never leaks another
//    case's gate. The full snapshot and the on-demand projections stay 100% deep-equal.
// ---------------------------------------------------------------------------------------------

/** Seed a job with a step list AND a caseId so it groups into a case for the inbox projection. */
function seedCaseJob(ledger: JobLedger, workflow: StepWorkflow, caseId: string, title: string, origin = ORIGIN): { jobId: string } {
  const plan = prepareStepWorkflow({ stepWorkflow: workflow });
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: { targetId: 'host:host' }, input: {}, caseId, title,
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  return { jobId: prepared.job.jobId };
}

test('P4-opt2: a case inbox surfaces its own step_gate items (awaiting + blocked) with metadata and never another case\'s', () => {
  const ledger = jsonLedger();
  const awaiting = seedCaseJob(ledger, { schemaVersion: 2, steps: [{ id: 'a1', title: '待放行步', gates: { humanGate: true } }] }, 'case-A', 'Case A awaiting');
  ledger.transitionJobStep(ORIGIN, awaiting.jobId, 'a1', { type: 'submit', resultRevision: 'ra', resultDigest: 'da' });
  const blocked = seedCaseJob(ledger, { schemaVersion: 2, steps: [{ id: 'b1', title: '阻塞步', gates: { humanGate: false } }] }, 'case-A', 'Case A blocked');
  ledger.transitionJobStep(ORIGIN, blocked.jobId, 'b1', { type: 'session_lost', role: 'checker', detail: 'checker lost' });
  // A running step is not a gate: it must never enter the inbox.
  const running = seedCaseJob(ledger, { schemaVersion: 2, steps: [{ id: 'r1', title: '执行中步', gates: { humanGate: false } }] }, 'case-A', 'Case A running');
  // Another case's awaiting gate must never leak into case-A.
  const other = seedCaseJob(ledger, { schemaVersion: 2, steps: [{ id: 'o1', title: '别的放行步', gates: { humanGate: true } }] }, 'case-B', 'Case B awaiting');
  ledger.transitionJobStep(ORIGIN, other.jobId, 'o1', { type: 'submit', resultRevision: 'ro', resultDigest: 'do' });

  const source = sourceOf(ledger);
  const snapshot = workbenchSnapshot(source);
  const cases = workbenchCases(source, snapshot);
  const detailA = Object.values(cases.details).find(detail => detail.caseId === 'case-A')!;
  assert.ok(detailA, 'case-A detail exists');

  const aGates = detailA.inbox.filter(item => item.kind === 'step_gate');
  assert.equal(aGates.length, 2, 'both the awaiting and the blocked step of case-A are in its inbox');
  const awaitingItem = aGates.find(item => item.stepGate?.mode === 'awaiting_approval')!;
  assert.ok(awaitingItem, 'awaiting gate present');
  assert.equal(awaitingItem.stepGate!.stepId, 'a1');
  assert.equal(awaitingItem.stepGate!.resultRevision, 'ra');
  assert.equal(awaitingItem.stepGate!.resultDigest, 'da');
  assert.equal(typeof awaitingItem.stepGate!.stepIndex, 'number');
  assert.equal(awaitingItem.stepGate!.totalSteps >= 1, true);
  const blockedItem = aGates.find(item => item.stepGate?.mode === 'blocked')!;
  assert.ok(blockedItem, 'blocked gate present');
  assert.equal(blockedItem.stepGate!.blockedReason, 'session_lost');
  assert.equal(blockedItem.stepGate!.blockedSessionRole, 'checker');

  assert.equal(detailA.pendingCount >= 2, true, 'summary.pendingCount auto-counts the step_gate items');
  assert.equal(detailA.inbox.some(item => item.jobId === running.jobId), false, 'a running step never enters the inbox');
  assert.equal(detailA.inbox.some(item => item.jobId === other.jobId), false, 'another case\'s step gate never leaks');

  const detailB = Object.values(cases.details).find(detail => detail.caseId === 'case-B')!;
  assert.equal(detailB.inbox.filter(item => item.kind === 'step_gate').every(item => item.jobId === other.jobId), true);
  assert.equal(detailB.inbox.some(item => item.jobId === awaiting.jobId || item.jobId === blocked.jobId), false, 'case-B never shows case-A gates');

  // PR-C4 equivalence: the full snapshot and the on-demand projections remain 100% deep-equal.
  assert.deepEqual(projectWorkbenchCaseList(source), cases.list);
  assert.deepEqual(projectWorkbenchCase(source, 'case-A', ORIGIN), detailA);
  assert.deepEqual(projectWorkbenchCase(source, 'case-B', ORIGIN), detailB);
});

// ---------------------------------------------------------------------------------------------
// 9. PR #85 follow-up · Optimization 3: the single-flight task reloader. Pure in-memory tests of
//    `workbench-ui/src/task-reload.ts`: poll single-flight, post-write forced refresh that waits out
//    an older poll and only resolves on a newer request, merged concurrent reloads, failure recovery,
//    and reset isolation.
// ---------------------------------------------------------------------------------------------

test('P4-opt3: concurrent load() reuses the same in-flight promise (fetcher called once)', async () => {
  let calls = 0;
  const releases: Array<(value: string) => void> = [];
  const reloader = createTaskReloader(() => { calls += 1; return new Promise<string>(resolve => { releases.push(resolve); }); });
  const first = reloader.load();
  const second = reloader.load();
  assert.equal(first, second, 'load() hands back the same in-flight promise');
  assert.equal(calls, 1, 'the fetcher runs once for overlapping polls');
  releases[0]!('v1');
  assert.equal(await first, 'v1');
  assert.equal(await second, 'v1');
});

test('P4-opt3: reload() during a slow poll waits for it, then fires one fresh request and resolves only after it lands', async () => {
  let calls = 0;
  const releases: Array<(value: string) => void> = [];
  const reloader = createTaskReloader(() => { calls += 1; return new Promise<string>(resolve => { releases.push(resolve); }); });

  const poll = reloader.load();
  assert.equal(calls, 1);
  let reloadSettled = false;
  const reload = reloader.reload().then(value => { reloadSettled = true; return value; });
  await Promise.resolve();
  assert.equal(calls, 1, 'reload() does not fire a fresh request while the old poll is still in flight');
  assert.equal(reloadSettled, false, 'reload() never resolves on the old poll result');

  releases[0]!('old-poll');
  assert.equal(await poll, 'old-poll');
  assert.equal(calls, 2, 'exactly one fresh request fires after the old poll settles');
  assert.equal(reloadSettled, false, 'reload() stays pending until the fresh request lands');

  releases[1]!('fresh');
  assert.equal(await reload, 'fresh');
  assert.equal(reloadSettled, true);
});

test('P4-opt3: several concurrent reload() calls merge into exactly one follow-up fresh request', async () => {
  let calls = 0;
  const releases: Array<(value: string) => void> = [];
  const reloader = createTaskReloader(() => { calls += 1; return new Promise<string>(resolve => { releases.push(resolve); }); });

  const poll = reloader.load();
  const reloads = [reloader.reload(), reloader.reload(), reloader.reload()];
  assert.equal(calls, 1, 'the three reloads add no request while the poll is in flight');

  releases[0]!('old-poll');
  await poll;
  assert.equal(calls, 2, 'the three reloads collapse into exactly one fresh request');

  releases[1]!('fresh');
  assert.deepEqual(await Promise.all(reloads), ['fresh', 'fresh', 'fresh']);
  assert.equal(calls, 2, 'still exactly one follow-up request in total');
});

test('P4-opt3: a failed in-flight request does not deadlock a later reload()', async () => {
  let calls = 0;
  const releases: Array<(value: string) => void> = [];
  const rejects: Array<(error: unknown) => void> = [];
  const reloader = createTaskReloader(() => {
    calls += 1;
    return new Promise<string>((resolve, reject) => { releases.push(resolve); rejects.push(reject); });
  });

  const poll = reloader.load().then(() => 'poll-ok', () => 'poll-failed');
  const reload = reloader.reload();
  assert.equal(calls, 1);

  rejects[0]!(new Error('boom'));
  assert.equal(await poll, 'poll-failed', 'the failed poll surfaces to its own caller');
  assert.equal(calls, 2, 'a fresh request fires even though the old poll rejected');

  releases[1]!('fresh');
  assert.equal(await reload, 'fresh', 'the later reload still resolves with a fresh value');
});

test('P4-opt3: reset() isolates a new job from an old in-flight response', async () => {
  const seen: string[] = [];
  let releaseOld!: (value: string) => void;
  const reloader = createTaskReloader(() => new Promise<string>(resolve => { releaseOld = resolve; }), { onData: value => seen.push(value) });

  const oldJob = reloader.load();
  reloader.reset();
  releaseOld('old-job');
  assert.equal(await oldJob, 'old-job');
  assert.deepEqual(seen, [], 'a response that resolves after reset() never applies to the new job');
});

// ---------------------------------------------------------------------------------------------
// 10. PR #89 follow-up · Key-control-node visualisation pure functions (`workbench-ui/src/step-viz.ts`).
//     All pure, in-memory: they run in a read-only sandbox with no DOM, no network and no build.
// ---------------------------------------------------------------------------------------------

/** Build a well-formed `AcpStepRecord` with sane defaults so each test only states what it exercises. */
function stepRec(partial: Partial<AcpStepRecord> & { stepId: string; status: AcpStepRecord['status'] }): AcpStepRecord {
  return {
    title: partial.stepId,
    dependsOn: [],
    submitMode: 'turn_end',
    attemptCount: 0,
    scriptBounceCount: 0,
    qaRevisionCount: 0,
    rubricBounceCount: 0,
    gateReceipts: {},
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...partial,
  };
}

test('step-viz: summarizeStepControlNodes counts frozen / human-gate / auto-pass and every status (no-gates compatible)', () => {
  const steps: AcpStepRecord[] = [
    stepRec({ stepId: 's1', status: 'passed', gates: { humanGate: false } }),
    stepRec({ stepId: 's2', status: 'awaiting_approval', gates: { humanGate: true } }),
    stepRec({ stepId: 's3', status: 'blocked', gates: { humanGate: false } }),
    stepRec({ stepId: 's4', status: 'running', gates: { humanGate: true } }),
    stepRec({ stepId: 's5', status: 'locked' }), // no gates at all: neither human nor auto, must not throw
    stepRec({ stepId: 's6', status: 'canceled', gates: { humanGate: false } }),
    stepRec({ stepId: 's7', status: 'checking', gates: { humanGate: true } }),
  ];
  const summary = summarizeStepControlNodes(steps);
  assert.equal(summary.total, 7);
  assert.equal(summary.passed, 1, 'one frozen / passed node');
  assert.equal(summary.humanGateCount, 3, 's2 / s4 / s7 declare humanGate:true');
  assert.equal(summary.autoPassCount, 3, 's1 / s3 / s6 declare humanGate:false; the no-gates step is counted in neither');
  assert.equal(summary.awaitingApproval, 1);
  assert.equal(summary.blocked, 1);
  assert.equal(summary.running, 1, 'only the running step; checking is a transient sub-phase of total');
  assert.equal(summary.locked, 1);
  assert.equal(summary.canceled, 1);
  // An empty list is a clean all-zero object, never NaN or a partial shape.
  assert.deepEqual(summarizeStepControlNodes([]), {
    total: 0, passed: 0, humanGateCount: 0, autoPassCount: 0, awaitingApproval: 0, blocked: 0, running: 0, locked: 0, canceled: 0,
  });
});

test('step-viz: parseWorkflowBlueprint reads the 数字人口播 3-step v2 blueprint, safe sessions, v1 compatibility and graceful none', () => {
  const v2 = {
    schemaVersion: 2,
    sessions: {
      executor: { provider: 'group', model: 'deepseek-v4.1', roleId: 'executor', secretToken: 'leak-me', targetId: 'host:host', preset: 'x' },
      checker: { provider: 'magpie', model: 'gpt-5', blind: true },
      evaluator: { routingProfile: 'rubric', rubricPath: 'evals/rubric.json' },
    },
    steps: [
      { id: 'clone_audio', title: '获取并验证克隆音频', requiredArtifacts: ['audio/cloned.wav'],
        gates: { script: { checks: ['S1'] }, humanGate: false } },
      { id: 'drive_avatar', title: '驱动数字人生成口播视频', dependsOn: ['clone_audio'], injectArtifactsFrom: ['clone_audio'],
        gates: { script: { checks: ['S2'] }, checklist: { checklistRefs: ['C1'] }, rubric: { dimensions: ['lip_sync'], enforcement: 'observe' }, humanGate: false } },
      { id: 'compose_final', title: '字幕排版与最终成片', dependsOn: ['drive_avatar'], gates: { humanGate: true } },
    ],
  };
  const blueprint = parseWorkflowBlueprint(v2);
  assert.equal(blueprint.kind, 'v2');
  assert.ok(blueprint.kind === 'v2', 'narrowed to the v2 branch');
  if (blueprint.kind !== 'v2') return;
  assert.equal(blueprint.totalSteps, 3);
  assert.equal(blueprint.humanGateCount, 1, 'only compose_final is a human gate');
  assert.equal(blueprint.autoPassCount, 2, 'clone_audio and drive_avatar auto-pass');
  assert.deepEqual(blueprint.steps.map(step => step.id), ['clone_audio', 'drive_avatar', 'compose_final']);

  const [clone, drive, compose] = blueprint.steps;
  assert.equal(clone!.hasScript, true);
  assert.deepEqual(clone!.scriptChecks, ['S1']);
  assert.equal(clone!.hasChecklist, false);
  assert.equal(clone!.hasRubric, false);
  assert.equal(clone!.humanGate, false);
  assert.deepEqual(drive!.dependsOn, ['clone_audio']);
  assert.deepEqual(drive!.injectArtifactsFrom, ['clone_audio']);
  assert.equal(drive!.hasScript, true);
  assert.deepEqual(drive!.scriptChecks, ['S2']);
  assert.equal(drive!.hasChecklist, true);
  assert.deepEqual(drive!.checklistRefs, ['C1']);
  assert.equal(drive!.hasRubric, true);
  assert.equal(drive!.rubricEnforcement, 'observe', 'observe rubric stays observe, never upgraded to block');
  assert.equal(compose!.humanGate, true);
  assert.equal(compose!.hasScript, false);
  assert.deepEqual(compose!.dependsOn, ['drive_avatar']);

  // Sessions expose only declared safe display fields; an unknown secret never leaks.
  assert.deepEqual(blueprint.sessions.map(session => session.role), ['executor', 'checker', 'evaluator']);
  assert.equal(blueprint.sessions[0]!.provider, 'group');
  assert.equal(blueprint.sessions[0]!.model, 'deepseek-v4.1');
  assert.equal(blueprint.sessions[1]!.blind, true);
  assert.equal(blueprint.sessions[2]!.rubricPath, 'evals/rubric.json');
  assert.equal('secretToken' in blueprint.sessions[0]!, false, 'unknown session fields are dropped');
  assert.equal('targetId' in blueprint.sessions[0]!, false, 'targetId is not in the backend sessionSlotSchema and is dropped');
  assert.equal('preset' in blueprint.sessions[0]!, false, 'preset is not in the backend sessionSlotSchema and is dropped');
  assert.doesNotMatch(JSON.stringify(blueprint.sessions), /leak-me/, 'no sensitive field value leaks out');

  // v1 micro-DAG stays 100% compatible: nodes/policies/cycles preserved.
  const v1 = parseWorkflowBlueprint({
    schemaVersion: 1,
    entry: 'implement',
    nodes: [{ id: 'l1_gate', type: 'program_check', dependsOn: ['implement'] }, { id: 'implement', type: 'executor_turn' }],
    cycles: { programBounce: { from: 'l1_gate', to: 'implement' }, qaRevise: { from: 'cr', to: 'implement' } },
    policies: { trial: { maxProgramBounces: 1 }, formal: { maxProgramBounces: 2 } },
  });
  assert.equal(v1.kind, 'v1');
  if (v1.kind === 'v1') {
    assert.equal(v1.nodes.length, 2);
    assert.equal(v1.nodes[0]!.id, 'l1_gate');
    assert.equal(v1.nodes[0]!.type, 'program_check');
    assert.deepEqual(v1.nodes[0]!.dependsOn, ['implement']);
    assert.equal(v1.policies?.trial?.maxProgramBounces, 1);
    assert.deepEqual(v1.cycles?.programBounce, { from: 'l1_gate', to: 'implement' });
  }

  // Malformed / empty / wrong-schema inputs degrade to `none`, never throw.
  for (const broken of [null, undefined, 'garbage', 42, {}, { schemaVersion: 2, steps: [] }, { schemaVersion: 2 },
    { nodes: [] }, { schemaVersion: 3, steps: [{ id: 'x' }] }]) {
    assert.deepEqual(parseWorkflowBlueprint(broken), { kind: 'none' }, `none for ${JSON.stringify(broken)}`);
  }
});

test('step-viz: parseWorkflowBlueprint defaults humanGate to true when gates / humanGate are omitted (backend `?? true` semantics)', () => {
  const blueprint = parseWorkflowBlueprint({
    schemaVersion: 2,
    steps: [
      { id: 'no_gates', title: '无 gates' },                                                          // omitted entirely -> human gate
      { id: 'gates_no_human', title: '有 gates 但省略 humanGate', gates: { script: { checks: ['S1'] } } }, // omitted humanGate -> human gate
      { id: 'auto', title: '显式自动放行', gates: { script: { checks: ['S2'] }, humanGate: false } },      // explicit false -> auto-pass
      { id: 'human', title: '显式人工关口', gates: { humanGate: true } },                                 // explicit true -> human gate
    ],
  });
  assert.equal(blueprint.kind, 'v2');
  if (blueprint.kind !== 'v2') return;
  assert.equal(blueprint.totalSteps, 4);
  assert.equal(blueprint.humanGateCount, 3, 'no gates / omitted humanGate / explicit true are all human gates');
  assert.equal(blueprint.autoPassCount, 1, 'only the explicit humanGate:false step auto-passes');
  assert.equal(blueprint.steps[0]!.humanGate, true, 'omitted gates defaults to a human gate');
  assert.equal(blueprint.steps[1]!.humanGate, true, 'gates without humanGate defaults to a human gate');
  assert.equal(blueprint.steps[2]!.humanGate, false, 'explicit humanGate:false auto-passes');
  assert.equal(blueprint.steps[3]!.humanGate, true, 'explicit humanGate:true stays a human gate');
});

test('step-viz: formatStepProgressBadge renders bilingual multi-step text and null for a single-step legacy job', () => {
  assert.equal(formatStepProgressBadge({ currentIndex: 2, total: 3, currentStatus: 'awaiting_approval' }, 'zh-CN'), '第 2/3 步 · 待人工放行');
  assert.equal(formatStepProgressBadge({ currentIndex: 2, total: 3, currentStatus: 'awaiting_approval' }, 'en'), 'Step 2/3 · Awaiting approval');
  assert.equal(formatStepProgressBadge({ currentIndex: 1, total: 1, currentStatus: 'passed' }, 'zh-CN'), '第 1/1 步 · 已通过');
  assert.equal(formatStepProgressBadge({ currentIndex: 1, total: 1, currentStatus: 'passed' }, 'en'), 'Step 1/1 · Passed');
  // A missing status must not leave a dangling `· `.
  assert.equal(formatStepProgressBadge({ currentIndex: 2, total: 3 }, 'zh-CN'), '第 2/3 步', 'no status -> no trailing separator (zh)');
  assert.equal(formatStepProgressBadge({ currentIndex: 2, total: 3 }, 'en'), 'Step 2/3', 'no status -> no trailing separator (en)');
  assert.equal(formatStepProgressBadge({ currentIndex: 2, total: 3, currentStatus: '' as never }, 'zh-CN'), '第 2/3 步', 'empty status -> no trailing separator');
  assert.equal(formatStepProgressBadge(undefined, 'zh-CN'), null, 'a single-step legacy job has no badge');
  assert.equal(formatStepProgressBadge({ currentIndex: 0, total: 0 }, 'en'), null, 'a non-positive total is a legacy job');
});

test('step-viz: collectPreviewableArtifactPaths keeps only registered non-empty string paths and ignores junk', () => {
  const detail = {
    artifacts: [
      { revision: 'r1', artifacts: [
        { path: 'a/one.mp4' }, { path: '' }, { path: '   ' }, { url: 'http://x/y.png' }, null, 'string-only', { path: 42 },
      ] as unknown[] },
      { revision: 'r2', artifacts: [{ path: 'b/two.mp4' }, { path: 'a/one.mp4' }] as unknown[] },
    ],
  };
  const paths = collectPreviewableArtifactPaths(detail);
  assert.deepEqual([...paths].sort(), ['a/one.mp4', 'b/two.mp4'], 'the duplicate is de-duped and invalid entries are ignored');
  assert.equal(collectPreviewableArtifactPaths({ artifacts: undefined }).size, 0);
  assert.equal(collectPreviewableArtifactPaths({}).size, 0);
});

test('step-viz: the new pure module and edited views contain none of the deprecated glossary terms', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const uiSrcDir = join(repoRoot, 'packages/service/workbench-ui/src');
  const deprecated = ['全部渠道', '过程请求', '规范提议', '交接提议', '程序检查', '晋升 Formal', '任务单'];
  for (const file of ['step-viz.ts', 'StepOrchestrationPanel.tsx', 'TaskDetail.tsx', 'main.tsx', 'AgentModule.tsx']) {
    const lines = readFileSync(join(uiSrcDir, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      for (const term of deprecated) {
        assert.ok(!line.includes(term), `${file}:${index + 1} contains deprecated term "${term}"`);
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// 8. Task A regression: companion-slot routing. A checker/evaluator turn must never send the slot
//    name as a host roleId; an explicitly configured slot provider/model/roleId travels verbatim.
// ---------------------------------------------------------------------------------------------

async function remoteFixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'p3-remote-'));
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0,
    remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json' };
  const host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(done => setImmediate(done));
  // The fixture remote is not a real server; keep the read-only probe from marking the target unavailable.
  (host.gateway as any).probeTarget = async () => {};
  host.gateway.config.remotes.fixture = { url: 'http://127.0.0.1:1', token: 'fixture-a2a-token' };
  host.gateway.targets.ensureLegacyRemotes();
  (host.gateway.targets as any).health.clear();
  t.after(async () => { try { await host.close(); } catch { /* already closed */ } rmSync(root, { recursive: true, force: true }); });
  return host.gateway;
}

function seedRemoteStepJob(ledger: JobLedger, workflow: StepWorkflow, cwd: string): { jobId: string; stepId: string } {
  const plan = prepareStepWorkflow({ stepWorkflow: workflow });
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:fixture' }, input: { cwd },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.knownNotSubmitted(prepared.attempt.attemptId, { executionStatus: 'canceled', diagnostic: 'test seed: initial submit not dispatched' });
  return { jobId: prepared.job.jobId, stepId: plan.workflow.steps[0]!.id };
}

test('companion dispatch: checker/evaluator never fake a host roleId; a configured slot provider/model/roleId passes through', async (t) => {
  const gateway = await remoteFixture(t);
  const sent: any[] = [];
  (gateway as any).client = async () => ({
    sendMessage: async (request: any) => {
      sent.push(request);
      return Task.fromJSON({ id: `remote-${sent.length}`, contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' } });
    },
    getTask: async () => Task.fromJSON({ id: 'unused', contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' } }),
  });
  const cwd = tmpdir();

  // No slot config: roleId/provider/model must all stay undefined. In particular 'checker'/'evaluator'
  // must not travel as a host roleId (the production `Unknown host role` bug).
  const plain = seedRemoteStepJob(gateway.ledger, { schemaVersion: 2, steps: [{ id: 's1', title: '步一', gates: { humanGate: true } }] }, cwd);
  for (const role of ['checker', 'evaluator'] as const) {
    const result = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId: plain.jobId, role,
      stepId: plain.stepId, prompt: '复核', targetId: 'host:fixture' });
    assert.equal(result.status, 'completed', `${role} dispatch failed: ${JSON.stringify(result)}`);
    const meta = sent.at(-1).metadata['1agents'];
    assert.equal(meta.roleId, undefined, `${role} turn must not send a fabricated host roleId`);
    assert.equal(meta.provider, undefined, `${role} turn must not invent a provider`);
    assert.equal(meta.model, undefined, `${role} turn must not invent a model`);
  }

  // Explicit slot provider/model/roleId travel verbatim; provider and model stay paired.
  const configured = seedRemoteStepJob(gateway.ledger, { schemaVersion: 2,
    sessions: { checker: { provider: 'magpie', model: 'gpt-5', roleId: 'qa-reviewer', blind: true },
      evaluator: { provider: 'group', model: 'deepseek-v4.1', roleId: 'rubric-judge' } },
    steps: [{ id: 's2', title: '步二', gates: { humanGate: true } }] }, cwd);
  const stepId2 = gateway.ledger.get(ORIGIN, configured.jobId).steps![0]!.stepId;
  const checker = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId: configured.jobId, role: 'checker',
    stepId: stepId2, prompt: '盲审', targetId: 'host:fixture', blind: true });
  assert.equal(checker.status, 'completed');
  const checkerMeta = sent.at(-1).metadata['1agents'];
  assert.equal(checkerMeta.roleId, 'qa-reviewer');
  assert.equal(checkerMeta.provider, 'magpie');
  assert.equal(checkerMeta.model, 'gpt-5');

  const evaluator = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId: configured.jobId, role: 'evaluator',
    stepId: stepId2, prompt: '评分', targetId: 'host:fixture' });
  assert.equal(evaluator.status, 'completed');
  const evaluatorMeta = sent.at(-1).metadata['1agents'];
  assert.equal(evaluatorMeta.roleId, 'rubric-judge');
  assert.equal(evaluatorMeta.provider, 'group');
  assert.equal(evaluatorMeta.model, 'deepseek-v4.1');
});

// ---------------------------------------------------------------------------------------------
// 9. Task B regression: step-frozen artifact direct read (200 / 409 tamper / 404 escape & symlink)
//    and the safe `url` schema + render/digest handling.
// ---------------------------------------------------------------------------------------------

function seedFrozenJob(ledger: JobLedger, workflow: StepWorkflow, cwd: string, frozenArtifacts: FrozenStepArtifact[]): { jobId: string } {
  const plan = prepareStepWorkflow({ stepWorkflow: workflow });
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: { cwd }, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.transitionJobStep(ORIGIN, prepared.job.jobId, plan.workflow.steps[0]!.id,
    { type: 'submit', resultRevision: 'r', resultDigest: 'd', frozenArtifacts });
  return { jobId: prepared.job.jobId };
}

test('workbench artifact: a step-frozen file is served securely, tampered bytes 409, escape/symlink 404', async (t) => {
  const f = await httpFixture(t);
  const filesDir = mkdtempSync(join(tmpdir(), 'p3-art-'));
  t.after(() => rmSync(filesDir, { recursive: true, force: true }));
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: '产物步', gates: { humanGate: true } }] };
  const route = (id: string, sha: string) => `/workbench/tasks/${id}/artifacts/${sha}`;

  const body = 'hello review material\n';
  writeFileSync(join(filesDir, '01-script.md'), body);
  const digest = createHash('sha256').update(body).digest('hex');
  const { jobId } = seedFrozenJob(f.gateway.ledger, wf, filesDir, [{ path: '01-script.md', digest, size: Buffer.byteLength(body) }]);
  // Not registered in state.jobs result.artifacts: only the step-frozen list can answer.
  assert.equal((f.gateway as any).state.jobs.some((job: any) => job.ledgerJobId === jobId), false);

  const ok = await f.request(route(jobId, digest));
  assert.equal(ok.status, 200, 'step-frozen artifact is served');
  assert.equal(await ok.text(), body);
  assert.match(ok.headers.get('content-security-policy') ?? '', /sandbox/, 'served under a sandbox CSP');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');

  // Same digest, changed disk bytes -> 409 artifact-digest-mismatch (never serve stale bytes).
  writeFileSync(join(filesDir, '01-script.md'), 'tampered\n');
  const tampered = await f.request(route(jobId, digest));
  assert.equal(tampered.status, 409);
  assert.equal((await tampered.json() as any).error, 'artifact-digest-mismatch');

  // Traversal escape (`../file`) -> 404.
  const outsideName = `outside-${process.pid}.md`;
  const outsidePath = join(filesDir, '..', outsideName);
  writeFileSync(outsidePath, 'outside\n');
  t.after(() => rmSync(outsidePath, { force: true }));
  const outsideDigest = createHash('sha256').update('outside\n').digest('hex');
  const traversal = seedFrozenJob(f.gateway.ledger, wf, filesDir, [{ path: `../${outsideName}`, digest: outsideDigest }]);
  assert.equal((await f.request(route(traversal.jobId, outsideDigest))).status, 404, 'path traversal is refused');

  // Symlink escape (a link inside the root pointing outside) -> 404.
  const linkDir = mkdtempSync(join(tmpdir(), 'p3-art-link-'));
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  const secretPath = join(linkDir, 'secret.txt');
  writeFileSync(secretPath, 'secret\n');
  const linkDigest = createHash('sha256').update('secret\n').digest('hex');
  symlinkSync(secretPath, join(filesDir, 'link.md'));
  const linked = seedFrozenJob(f.gateway.ledger, wf, filesDir, [{ path: 'link.md', digest: linkDigest }]);
  assert.equal((await f.request(route(linked.jobId, linkDigest))).status, 404, 'symlink escape is refused');
});

test('artifact url schema + render/digest: safe https url accepted, javascript/file/data rejected, url folded into render & digest', () => {
  const base = { path: 'report.md', digest: 'd'.repeat(64) };
  assert.equal(frozenArtifactSchema.safeParse({ ...base, url: 'https://example.com/report' }).success, true);
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi']) {
    assert.equal(frozenArtifactSchema.safeParse({ ...base, url: bad }).success, false, `${bad} must be rejected`);
  }

  const step = initializeSteps([{ stepId: 's1', title: 'Step 1', gates: { humanGate: true } }], '2026-12-02T00:00:00.000Z')[0]!;
  const withUrl = buildStepDispatchPrompt({ step, title: 'Step 1', targetPrompt: 'x', injectedArtifacts: [{ ...base, url: 'https://example.com/a' }] });
  assert.match(withUrl, /url=https:\/\/example\.com\/a/, 'renderArtifacts shows the url when present');
  const withoutUrl = buildStepDispatchPrompt({ step, title: 'Step 1', targetPrompt: 'x', injectedArtifacts: [base] });
  assert.doesNotMatch(withoutUrl, /url=/, 'renderArtifacts stays unchanged without a url');

  const plainDigest = artifactsDigest([{ ...base }], 'fallback');
  assert.equal(artifactsDigest([{ ...base }], 'fallback'), plainDigest, 'digest is deterministic');
  assert.notEqual(artifactsDigest([{ ...base, url: 'https://example.com/a' }], 'fallback'), plainDigest, 'url is folded into the digest');
});

// ---------------------------------------------------------------------------------------------
// 11. P0 async companion turns: non-blocking dispatch + reconcile-driven continuation.
//     A fake remote parks every companion turn at WORKING; the driver must return `pending`
//     immediately, register the companion task in `state.jobs`, and let each later reconcile observe
//     progress with NO duplicate `sendMessage` until the remote reaches a terminal state.
// ---------------------------------------------------------------------------------------------

interface FakeTurn { text?: string; artifacts?: unknown[] }

/** A controllable fake remote: `sendMessage` parks a task at WORKING; `getTask` returns the stored task
 *  which a test advances to completed / failed / input_required. */
function fakeRemote() {
  const tasks = new Map<string, Task>();
  const sent: Array<{ request: any; id: string }> = [];
  let n = 0;
  const build = (id: string, state: string, opts: FakeTurn = {}): Task => Task.fromJSON({
    id, contextId: `ctx-${id}`,
    status: { state, ...(opts.text ? { message: { messageId: `msg-${id}`, role: 'ROLE_AGENT', parts: [{ text: opts.text }] } } : {}) },
    artifacts: [],
    metadata: { '1agents': { sessionId: `sess-${id}`, ...(opts.artifacts ? { result: { artifacts: opts.artifacts } } : {}) } },
  });
  const client = {
    sendMessage: async (request: any): Promise<Task> => {
      n += 1;
      const id = `task-${n}`;
      sent.push({ request, id });
      const task = build(id, 'TASK_STATE_WORKING');
      tasks.set(id, task);
      return task;
    },
    getTask: async (request: any): Promise<Task> => {
      const task = tasks.get(request.id);
      if (!task) throw new Error(`fake remote: unknown task ${request.id}`);
      return task;
    },
  };
  return {
    client, sent,
    count: () => sent.length,
    taskIdAt: (index: number) => sent[index]?.id,
    advance: (id: string, state: string, opts: FakeTurn = {}) => { tasks.set(id, build(id, state, opts)); },
    meta: (index: number) => (sent[index]?.request?.metadata?.['1agents'] ?? {}) as Record<string, unknown>,
  };
}

/** Step 2 auto-passes script, blind-checks (checker slot = magpie/gpt-5) then waits for a human gate. */
const twoStepAsyncWorkflow = (): StepWorkflow => ({
  schemaVersion: 2,
  sessions: { checker: { provider: 'magpie', model: 'gpt-5', blind: true } },
  steps: [
    { id: 'step1', title: '第一步', gates: { humanGate: false } },
    { id: 'step2', title: '第二步', dependsOn: ['step1'],
      gates: { script: { checks: [] }, checklist: { checklistRefs: ['C1'] }, humanGate: true } },
  ],
});

/** Step 2 auto-passes script then waits for a human gate (no checker — the restart/failure cases stay simple). */
const twoStepHumanWorkflow = (): StepWorkflow => ({
  schemaVersion: 2,
  steps: [
    { id: 'step1', title: '第一步', gates: { humanGate: false } },
    { id: 'step2', title: '第二步', dependsOn: ['step1'], gates: { script: { checks: [] }, humanGate: true } },
  ],
});

/** Boot a gateway on `root` with a `fixture` remote whose client is the test's fake (probe disabled). */
async function startAsyncGateway(root: string, remote: ReturnType<typeof fakeRemote>) {
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0,
    remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json' };
  const host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(done => setImmediate(done));
  (host.gateway as any).probeTarget = async () => {};
  host.gateway.config.remotes.fixture = { url: 'http://127.0.0.1:1', token: 'fixture-a2a-token' };
  host.gateway.targets.ensureLegacyRemotes();
  (host.gateway.targets as any).health.clear();
  (host.gateway as any).client = async () => remote.client;
  // The gateway constructor fires one eager reconcile() with the REAL client (a refusal for this fake
  // remote), which arms a long refresh backoff. Drain it and clear the backoff so the test's explicit
  // reconcile() actually polls the fake's getTask.
  try { await (host.gateway as any).reconciling; } catch { /* eager reconcile best-effort */ }
  (host.gateway as any).refreshBackoff?.clear?.();
  for (const job of (host.gateway as any).state.jobs) job.stale = false;
  return host;
}

const wrapperJobOf = (gateway: any, jobId: string, taskId: string) =>
  gateway.state.jobs.find((job: any) => job.ledgerJobId === jobId && job.taskId === taskId);

test('P0 async loop: step2 executor + checker dispatch non-blocking, never re-dispatch while WORKING, and resume script → checker → awaiting_approval', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'p3-async-'));
  const remote = fakeRemote();
  const host = await startAsyncGateway(root, remote);
  t.after(async () => { try { await host.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  const gateway: any = host.gateway;
  const { jobId } = seedRemoteStepJob(gateway.ledger, twoStepAsyncWorkflow(), tmpdir());

  // Step 1 executor turn is async (WORKING) → returns pending, step1 keeps running.
  await gateway.reconcile();
  assert.equal(stepOf(gateway.ledger, jobId, 'step1').status, 'running', 'step1 stays running while its executor turn is pending');
  assert.equal(remote.count(), 1);

  // Complete step 1 → same reconcile consumes it, passes step1, dispatches step2 executor.
  remote.advance(remote.taskIdAt(0)!, 'TASK_STATE_COMPLETED', { text: 'step1 done' });
  await gateway.reconcile();
  assert.equal(stepOf(gateway.ledger, jobId, 'step1').status, 'passed');
  assert.equal(stepOf(gateway.ledger, jobId, 'step2').status, 'running', 'step2 is dispatched and stays running (never blocked)');
  assert.equal(remote.count(), 2, 'exactly one step2 executor dispatch');
  const step2TaskId = remote.taskIdAt(1)!;
  assert.ok(wrapperJobOf(gateway, jobId, step2TaskId), 'the step2 companion task is registered in state.jobs (a2a_jobs)');

  // Still WORKING / INPUT_REQUIRED across reconciles: NO duplicate dispatch.
  await gateway.reconcile();
  assert.equal(remote.count(), 2, 'no redispatch while WORKING');
  remote.advance(step2TaskId, 'TASK_STATE_INPUT_REQUIRED');
  await gateway.reconcile();
  assert.equal(remote.count(), 2, 'no redispatch while INPUT_REQUIRED (mid-turn process approval)');

  // Complete the step2 executor → consume → script gate passes → async checker dispatch (checking + pending).
  remote.advance(step2TaskId, 'TASK_STATE_COMPLETED', { text: 'step2 done',
    artifacts: [{ path: 'video/avatar.mp4', sha256: 'a'.repeat(64), url: 'https://EXAMPLE.com/avatar' }] });
  await gateway.reconcile();
  const checking = stepOf(gateway.ledger, jobId, 'step2');
  assert.equal(checking.status, 'checking', 'step2 is checking at the checklist gate');
  assert.equal(checking.gateStage, 'checklist');
  assert.equal(remote.count(), 3, 'the checker turn is dispatched asynchronously');
  const checkerMeta = remote.meta(2);
  assert.equal(checkerMeta.provider, 'magpie', 'blind review uses the checker-slot provider (异模型)');
  assert.equal(checkerMeta.model, 'gpt-5');
  assert.equal(checkerMeta.sandboxMode, 'read-only', 'a blind checker is sandboxed read-only');
  assert.equal(checking.frozenArtifacts?.find(item => item.path === 'video/avatar.mp4')?.url, 'https://example.com/avatar',
    'S5: the executor receipt URL is stored normalised (frozenArtifactsFromReceipts)');

  // Complete the checker with PASS → next reconcile advances the human gate; no new dispatch.
  const checkerTaskId = remote.taskIdAt(2)!;
  remote.advance(checkerTaskId, 'TASK_STATE_COMPLETED', { text: '## VERDICT: PASS' });
  await gateway.reconcile();
  assert.equal(stepOf(gateway.ledger, jobId, 'step2').status, 'awaiting_approval');
  assert.equal(remote.count(), 3, 'completing the checker dispatches nothing new');
  const view = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.sessions?.checker?.sessionId, `sess-${checkerTaskId}`, 'the checker slot adopts the async sessionId');
  const checkerAttempt = view.attempts.find((a: any) => a.sessionRole === 'checker' && a.stepId === 'step2')!;
  assert.equal(checkerAttempt.routing?.selected.model, 'gpt-5', 'the checker attempt records the blind-review model route');
});

test('P0 restart recovery: a WORKING step2 companion task resumes across a gateway restart with zero duplicate dispatch', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'p3-restart-'));
  const remote = fakeRemote();
  let host = await startAsyncGateway(root, remote);
  const gateway0: any = host.gateway;
  const { jobId } = seedRemoteStepJob(gateway0.ledger, twoStepHumanWorkflow(), tmpdir());

  await gateway0.reconcile();
  remote.advance(remote.taskIdAt(0)!, 'TASK_STATE_COMPLETED', { text: 'step1 done' });
  await gateway0.reconcile();
  const step2TaskId = remote.taskIdAt(1)!;
  assert.equal(stepOf(gateway0.ledger, jobId, 'step2').status, 'running');
  assert.equal(remote.count(), 2);

  // Graceful shutdown persists the JSON wrapper/ledger state to the same stateDirectory.
  await host.close();

  // Remote finishes while the gateway is down; boot a NEW gateway on the same state directory.
  remote.advance(step2TaskId, 'TASK_STATE_COMPLETED', { text: 'step2 done' });
  host = await startAsyncGateway(root, remote);
  const gateway: any = host.gateway;
  t.after(async () => { try { await host.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });

  await gateway.reconcile();
  assert.equal(stepOf(gateway.ledger, jobId, 'step2').status, 'awaiting_approval', 'the funnel resumes after a restart');
  assert.equal(remote.count(), 2, 'the step2 executor turn is never re-dispatched after a restart');
  const execAttempts = gateway.ledger.get(ORIGIN, jobId).attempts.filter((a: any) => a.stepId === 'step2' && a.sessionRole === 'executor');
  assert.equal(execAttempts.length, 1, 'exactly one step2 executor attempt survives the restart');
});

test('P0 async failure fail-closed: a companion turn ending TASK_STATE_FAILED blocks the step and stops re-dispatch', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'p3-fail-'));
  const remote = fakeRemote();
  const host = await startAsyncGateway(root, remote);
  t.after(async () => { try { await host.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  const gateway: any = host.gateway;
  const { jobId } = seedRemoteStepJob(gateway.ledger, twoStepHumanWorkflow(), tmpdir());

  await gateway.reconcile();
  remote.advance(remote.taskIdAt(0)!, 'TASK_STATE_COMPLETED', { text: 'step1 done' });
  await gateway.reconcile();
  const step2TaskId = remote.taskIdAt(1)!;
  assert.equal(remote.count(), 2);

  remote.advance(step2TaskId, 'TASK_STATE_FAILED', { text: 'simulated executor failure' });
  await gateway.reconcile();
  assert.equal(stepOf(gateway.ledger, jobId, 'step2').status, 'blocked', 'a failed async turn fail-closes the step');
  const afterBlock = remote.count();
  await gateway.reconcile();
  await gateway.reconcile();
  assert.equal(remote.count(), afterBlock, 'a blocked step is never re-dispatched');
});

test('rollback epoch: a pre-rollback step2 attempt at the same attemptCount is never consumed after rollback', async () => {
  const ledger = jsonLedger();
  const wf: StepWorkflow = { schemaVersion: 2, steps: [
    { id: 's1', title: '第一步', gates: { humanGate: false } },
    { id: 's2', title: '第二步', dependsOn: ['s1'], gates: { humanGate: false } },
  ] };
  const { jobId } = seedJob(ledger, wf);
  // Pass s1 (no gates) directly → s2 unlocks as running, attemptCount 1.
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit' });
  assert.equal(stepOf(ledger, jobId, 's2').status, 'running');
  assert.equal(stepOf(ledger, jobId, 's2').attemptCount, 1);

  // Fabricate a COMPLETED s2 executor attempt for attemptCount 1 — this is the pre-rollback epoch result.
  const old = ledger.prepare({ originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:host' }, operation: 'step_turn',
    input: {}, stepId: 's2', sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.markDispatching(old.attempt.attemptId);
  ledger.accept(old.attempt.attemptId, { provider: 'a2a', remote: 'x', taskId: 'old-s2' }, { executionStatus: 'completed', resultSummary: 'OLD-STEP2-RESULT' });
  // No wall-clock gap: the monotonic event sequence must exclude the stale attempt even on a same-ms rollback.

  // Roll the job back to s1 (person only) — resets s2 to locked / attemptCount 0 and emits step.rolled_back.
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'person', id: 'local-owner' } });
  assert.equal(stepOf(ledger, jobId, 's1').status, 'running');
  assert.equal(stepOf(ledger, jobId, 's2').status, 'locked');
  assert.equal(stepOf(ledger, jobId, 's2').attemptCount, 0);

  // Re-drive: s1 passes again, s2 unlocks at attemptCount 1. The stale completed attempt shares that index,
  // so ONLY the rollback-epoch guard can keep it from being consumed — a fresh executor turn must run.
  let s2ExecutorTurns = 0;
  const adapter: StepDriverAdapter = {
    async runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
      if (input.role === 'executor' && input.stepId === 's2') s2ExecutorTurns += 1;
      return { status: 'completed', sessionId: `${input.role}-fresh`, outputText: input.role === 'executor' ? 'NEW-STEP2-RESULT' : 'pass' };
    },
    async runScriptGate(): Promise<StepScriptGateResult> { return { passed: true, artifacts: [] }; },
  };
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);

  assert.equal(stepOf(ledger, jobId, 's2').status, 'passed');
  assert.equal(s2ExecutorTurns, 1, 'a fresh step2 executor turn was dispatched, not the stale pre-rollback one');
});

test('M1: a half-pinned submit provider survives into the companion turn, merged per-field with the target binding model', async (t) => {
  const gateway = await remoteFixture(t);
  const sent: any[] = [];
  (gateway as any).client = async () => ({
    sendMessage: async (request: any) => {
      sent.push(request);
      return Task.fromJSON({ id: 't-1', contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [],
        metadata: { '1agents': { sessionId: 'sess-1' } } });
    },
    getTask: async () => Task.fromJSON({ id: 'unused', contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' } }),
  });
  // The target binding pins a default provider+model; the initial submit only pins the PROVIDER. Exactly like a
  // normal submit (gateway.ts ~1318), the companion turn must merge field-by-field: pinned provider + binding model.
  (gateway as any).targets.resolve = () => ({
    target: { targetId: 'agent:bound', kind: 'agent_host', name: 'bound', binding: { provider: 'binding-provider', model: 'binding-model' } },
    connection: { connectionId: 'c' }, configVersion: 1, connectionVersion: 1, remote: 'fixture', endpoint: 'http://127.0.0.1:1', cwd: tmpdir(), input: {},
  });
  const cwd = tmpdir();
  const plan = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, steps: [{ id: 's1', title: '步一', gates: { humanGate: true } }] } });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'agent:bound' },
    input: { cwd, provider: 'pinned-provider' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });

  const res = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId: prepared.job.jobId, role: 'executor', stepId: 's1', prompt: '继续', targetId: 'agent:bound' });
  assert.equal(res.status, 'completed', JSON.stringify(res));
  const meta = sent.at(-1).metadata['1agents'];
  assert.equal(meta.provider, 'pinned-provider', 'the pinned submit provider must not be dropped');
  assert.equal(meta.model, 'binding-model', 'the model comes from the target binding (per-field merge)');
  const turn = gateway.ledger.get(ORIGIN, prepared.job.jobId).attempts.find((a: any) => a.operation === 'step_turn' && a.routing?.selected)!;
  assert.equal(turn.routing?.selected.provider, 'pinned-provider');
  assert.equal(turn.routing?.selected.model, 'binding-model');
});

test('P1 baseInput: a step_turn keeps the initial submit provider/model/agentPreset; S5 stores the normalised href', async (t) => {
  const gateway = await remoteFixture(t);
  const sent: any[] = [];
  let n = 0;
  (gateway as any).client = async () => ({
    sendMessage: async (request: any) => {
      sent.push(request); n += 1;
      return Task.fromJSON({ id: `t-${n}`, contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [],
        metadata: { '1agents': { sessionId: 'sess-x', result: { artifacts: [{ path: 'a.md', sha256: 'a'.repeat(64), url: 'https://EXAMPLE.com/a' }] } } } });
    },
    getTask: async () => Task.fromJSON({ id: 'unused', contextId: 'ctx', status: { state: 'TASK_STATE_COMPLETED' } }),
  });
  const cwd = tmpdir();
  const plan = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, steps: [{ id: 's1', title: '步一', gates: { humanGate: true } }] } });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:fixture' },
    input: { cwd, provider: 'group', model: 'deepseek-v4.1', agentPreset: 'standard' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  const jobId = prepared.job.jobId;
  // Simulate a prior `step_turn` turn that overwrote currentAttemptId WITHOUT the original route fields.
  gateway.ledger.prepare({ originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:fixture' }, operation: 'step_turn',
    input: { cwd, prompt: 'previous step turn' }, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });

  const result = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId, role: 'executor', stepId: 's1', prompt: '继续', targetId: 'host:fixture' });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  const meta = sent.at(-1).metadata['1agents'];
  assert.equal(meta.provider, 'group', 'P1: the step turn keeps the submit attempt provider, not currentAttemptId');
  assert.equal(meta.model, 'deepseek-v4.1');
  const view = gateway.ledger.get(ORIGIN, jobId);
  const turnAttempt = view.attempts.find((a: any) => a.operation === 'step_turn' && a.routing?.selected)!;
  assert.equal((turnAttempt.input as any).model, 'deepseek-v4.1', 'the resolved pair is recorded on the attempt input');
  assert.equal(turnAttempt.routing?.selected.model, 'deepseek-v4.1', 'the resolved pair is recorded on the accepted routing');
  // S5: stepTurnArtifacts stores the normalised href.
  assert.equal(result.artifacts?.[0]?.url, 'https://example.com/a');
});

test('S4 half-configured companion slot fails closed before ledger.prepare (zero orphan attempt, no dispatch)', async (t) => {
  const gateway = await remoteFixture(t);
  let sends = 0;
  (gateway as any).client = async () => ({
    sendMessage: async () => { sends += 1; throw new Error('must not dispatch a half-configured slot'); },
    getTask: async () => { throw new Error('unused'); },
  });
  const cwd = tmpdir();

  for (const partial of [{ provider: 'magpie' }, { model: 'gpt-5' }] as const) {
    const plan = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, sessions: { checker: partial },
      steps: [{ id: 's1', title: '步一', gates: { humanGate: false } }] } });
    const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:fixture' }, input: { cwd },
      stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
      stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
    const before = gateway.ledger.get(ORIGIN, prepared.job.jobId).attempts.length;
    const res = await (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId: prepared.job.jobId, role: 'checker', stepId: 's1', prompt: 'x', targetId: 'host:fixture' });
    assert.equal(res.status, 'failed', `half slot ${JSON.stringify(partial)} is refused`);
    assert.match(res.error, /provider and model together/);
    assert.equal(gateway.ledger.get(ORIGIN, prepared.job.jobId).attempts.length, before, 'no orphan attempt is created');
  }
  assert.equal(sends, 0, 'a half-configured slot never dispatches');
});

test('S5 normalizeSafeHttpUrl + frozenArtifactSchema: reject control chars / userinfo / oversize, store normalised href', () => {
  assert.equal(normalizeSafeHttpUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(normalizeSafeHttpUrl('https://EXAMPLE.com/a/../b'), 'https://example.com/b', 'host is lowercased and path resolved');
  assert.equal(normalizeSafeHttpUrl('http://x'), 'http://x/');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi',
    'https://user:pass@example.com/x', 'https://example.com/a\u0001b', `https://example.com/${'a'.repeat(3000)}`]) {
    assert.equal(normalizeSafeHttpUrl(bad), undefined, `rejected: ${bad.slice(0, 24)}`);
  }
  const base = { path: 'a', digest: 'd'.repeat(64) };
  // A <=2048 raw URL whose spaces percent-encode (%20) past the 2048 cap: the NORMALISED href length is what counts.
  const spaced = 'https://example.com/' + 'a'.repeat(900) + ' '.repeat(100) + 'b'.repeat(1010);
  assert.equal(spaced.length, 2030, 'raw length stays within the 2048 cap');
  assert.equal(normalizeSafeHttpUrl(spaced), undefined, 'percent-encoding pushes the normalised href past 2048');
  assert.equal(frozenArtifactSchema.safeParse({ ...base, url: spaced }).success, false);
  assert.equal(frozenArtifactSchema.safeParse({ ...base, url: 'https://user:pass@example.com/x' }).success, false);
  assert.equal(frozenArtifactSchema.safeParse({ ...base, url: 'https://example.com/a\u0001b' }).success, false);
  assert.equal(frozenArtifactSchema.safeParse({ ...base, url: `https://example.com/${'a'.repeat(3000)}` }).success, false);
  const parsed = frozenArtifactSchema.parse({ ...base, url: 'https://EXAMPLE.com/a/../b' });
  assert.equal(parsed.url, 'https://example.com/b', 'the schema stores the normalised href');
});

test('S2 previewability: digest / safe url / registered preview path all count for the step-panel warning', () => {
  assert.equal(isPreviewableArtifact({ digest: 'a'.repeat(64) }), true);
  assert.equal(isPreviewableArtifact({ digest: 'not-a-digest' }), false);
  assert.equal(isPreviewableArtifact({ url: 'https://example.com/y' }), true);
  assert.equal(isPreviewableArtifact({ url: 'javascript:alert(1)' }), false);
  assert.equal(isPreviewableArtifact({ path: 'a.mp4' }), false, 'a bare path needs a registered previewable set');
  assert.equal(isPreviewableArtifact({ path: 'a.mp4' }, new Set(['a.mp4'])), true, 'a registered path is previewable');
  assert.equal(hasPreviewableArtifact([{ digest: 'x' }, { path: 'a.mp4' }], new Set(['a.mp4'])), true);
  assert.equal(hasPreviewableArtifact([{ digest: 'x' }], new Set()), false);
  assert.equal(hasPreviewableArtifact([], new Set(['a.mp4'])), false);
});

test('rework step_turn inherits deliveryMode & manifest resultContract for executor, never for read-only checker', async (t) => {
  const gateway = await remoteFixture(t);
  const sent: any[] = [];
  (gateway as any).client = async () => ({
    sendMessage: async (req: any) => {
      sent.push(req);
      const id = `task-delivery-${sent.length}`;
      return Task.fromJSON({ id, contextId: `ctx-delivery-${sent.length}`, status: { state: 'TASK_STATE_COMPLETED' },
        history: [{ messageId: `m-${sent.length}`, role: 'ROLE_AGENT', parts: [{ text: 'done' }] }],
        metadata: { '1agents': { sessionId: `sess-${sent.length}` } } });
    },
    getTask: async () => { throw new Error('unused'); },
  });
  const cwd = mkdtempSync(join(tmpdir(), 'step-delivery-inherit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const plan = prepareStepWorkflow({
    stepWorkflow: {
      schemaVersion: 2,
      sessions: { checker: { blind: true } },
      steps: [{ id: 's1', title: '步一', gates: { checklist: { checklistRefs: ['c1'], maxRevisions: 2 }, humanGate: false } }],
    },
    cwd,
  });
  const prepared = gateway.ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:fixture' },
    input: { cwd, provider: 'magpie', model: 'group/work', prompt: 'initial' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  const jobId = prepared.job.jobId;
  // Mirror real submitExecution: the initial a2a_job records deliveryMode='workspace_files' even when ledger_attempts.input omits it.
  (gateway as any).state.jobs.push({
    taskId: 'task-init-1', contextId: 'ctx-init-1', remote: 'fixture', remoteEndpoint: 'http://127.0.0.1:1/',
    originSessionId: ORIGIN, cwd, title: 'init', ledgerJobId: jobId, attemptId: prepared.attempt.attemptId,
    deliveryMode: 'workspace_files', task: { id: 'task-init-1', contextId: 'ctx-init-1', status: { state: 'TASK_STATE_COMPLETED' } },
    checkedAt: new Date().toISOString(),
  });

  // 1. Executor rework step_turn MUST inherit deliveryMode='workspace_files', fresh manifest-<attemptId>.json, jobDirectory, and deliveryInstructions.
  const execRes = await (gateway as any).dispatchStepCompanionTurn({
    originSessionId: ORIGIN, jobId, role: 'executor', stepId: 's1', prompt: '请根据评审意见修改配图', targetId: 'host:fixture',
  });
  assert.equal(execRes.status, 'completed', JSON.stringify(execRes));
  const execReq = sent[0];
  const execMeta = execReq.metadata['1agents'];
  const execAttemptId = execMeta.execution.attemptId;
  assert.equal(execMeta.resultContract?.deliveryMode, 'workspace_files');
  assert.equal(execMeta.resultContract?.jobId, jobId);
  assert.equal(execMeta.resultContract?.artifactManifestPath, `${cwd}/.1agents/jobs/${jobId}/manifest-${execAttemptId}.json`);
  assert.equal(execMeta.preflight?.jobDirectory, `${cwd}/.1agents/jobs/${jobId}`);
  assert.match(JSON.stringify(execReq.message.parts), new RegExp(`manifest-${execAttemptId}\\.json`));
  const execA2aJob = (gateway as any).state.jobs.find((item: any) => item.attemptId === execAttemptId);
  assert.equal(execA2aJob?.deliveryMode, 'workspace_files');

  // 2. Blind read-only checker step_turn MUST NOT inherit writable deliveryMode or jobDirectory.
  const checkRes = await (gateway as any).dispatchStepCompanionTurn({
    originSessionId: ORIGIN, jobId, role: 'checker', stepId: 's1', prompt: '复核产物', targetId: 'host:fixture',
  });
  assert.equal(checkRes.status, 'completed', JSON.stringify(checkRes));
  const checkMeta = sent[1].metadata['1agents'];
  assert.equal(checkMeta.sandboxMode, 'read-only');
  assert.equal(checkMeta.resultContract, undefined);
  assert.equal(checkMeta.preflight, undefined);
});

test('checklist rework refreshes step.frozenArtifacts both from new turn.artifacts and via local disk re-hash fallback', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'step-rework-freeze-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const fileA = join(cwd, 'a.png');
  const fileB = join(cwd, 'b.png');
  const sha = (buf: string) => createHash('sha256').update(buf).digest('hex');

  writeFileSync(fileA, 'v1-image-a');
  writeFileSync(fileB, 'v1-image-b');
  const aV1 = sha('v1-image-a');
  const bV1 = sha('v1-image-b');

  // mergeFrozenArtifacts must never copy stale size from extra when digest changed for the same path.
  const mergedNoSize = mergeFrozenArtifacts(
    [{ path: fileA, digest: sha('v2-image-a-longer') }],
    [{ path: fileA, digest: aV1, size: 10, mediaType: 'image/png' }],
  );
  assert.equal(mergedNoSize[0]?.digest, sha('v2-image-a-longer'));
  assert.equal(mergedNoSize[0]?.size, undefined, 'must not copy stale size onto a new digest');
  assert.equal(mergedNoSize[0]?.mediaType, 'image/png');

  const plan = prepareStepWorkflow({
    stepWorkflow: {
      schemaVersion: 2,
      sessions: { checker: { blind: true } },
      steps: [{ id: 's1', title: '定稿', gates: { checklist: { checklistRefs: ['c1'], maxRevisions: 2 }, humanGate: false } }],
    },
    cwd,
  });
  const ledger = new JobLedger(undefined, () => { /* in-memory */ });
  const { job } = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: { cwd, prompt: 'init' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  // Round 1 submit completes with v1 digests for fileA and fileB.
  ledger.markDispatching(job.currentAttemptId!);
  ledger.accept(job.currentAttemptId!, { provider: 'a2a', remote: 'x', taskId: 'r1-task' }, {
    executionStatus: 'completed',
    resultSummary: 'r1 done',
    resultArtifacts: [
      { path: fileA, sha256: aV1, size: Buffer.byteLength('v1-image-a'), mediaType: 'image/png' },
      { path: fileB, sha256: bV1, size: Buffer.byteLength('v1-image-b'), mediaType: 'image/png' },
    ],
  });

  const checkerPrompts: string[] = [];
  let execCalls = 0;
  let checkCalls = 0;
  const adapter: StepDriverAdapter = {
    runRoleTurn: async (input: StepRoleTurnInput): Promise<StepRoleTurnResult> => {
      if (input.role === 'checker') {
        checkCalls += 1;
        checkerPrompts.push(input.prompt);
        if (checkCalls === 1) {
          return { status: 'completed', sessionId: 'chk-1', outputText: 'VERDICT: REVISE\n请重绘 a.png 和 b.png' };
        }
        return { status: 'completed', sessionId: 'chk-1', outputText: 'VERDICT: PASS\n两张配图 digest 与磁盘一致' };
      }
      execCalls += 1;
      // Rework round: executor updates BOTH files on disk, reports ONLY fileA in turn.artifacts,
      // and leaves fileB modified in-place on disk without listing it in turn.artifacts.
      writeFileSync(fileA, 'v2-image-a-updated');
      writeFileSync(fileB, 'v2-image-b-updated-in-place');
      return {
        status: 'completed',
        sessionId: 'exe-1',
        outputText: 'reworked both images',
        artifacts: [{ path: fileA, digest: sha('v2-image-a-updated'), size: Buffer.byteLength('v2-image-a-updated'), mediaType: 'image/png' }],
      };
    },
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
  };

  await advanceStepJob(ledger, adapter, ORIGIN, job.jobId);
  assert.equal(execCalls, 1, 'executor ran one rework turn after checker REVISE');
  assert.equal(checkCalls, 2, 'checker ran round 1 (REVISE) and round 2 (PASS)');
  const finalJob = ledger.get(ORIGIN, job.jobId);
  const step = finalJob.steps![0]!;
  assert.equal(step.status, 'passed');
  const frozenA = step.frozenArtifacts?.find(a => a.path === fileA);
  const frozenB = step.frozenArtifacts?.find(a => a.path === fileB);
  assert.equal(frozenA?.digest, sha('v2-image-a-updated'), 'fileA refreshed from turn.artifacts');
  assert.equal(frozenA?.size, Buffer.byteLength('v2-image-a-updated'));
  assert.equal(frozenB?.digest, sha('v2-image-b-updated-in-place'), 'fileB refreshed from local disk fallback');
  assert.equal(frozenB?.size, Buffer.byteLength('v2-image-b-updated-in-place'));
  // Round 2 checker prompt must receive BOTH new digests and NEITHER old digest!
  assert.match(checkerPrompts[1]!, new RegExp(sha('v2-image-a-updated').slice(0, 12)));
  assert.match(checkerPrompts[1]!, new RegExp(sha('v2-image-b-updated-in-place').slice(0, 12)));
  assert.doesNotMatch(checkerPrompts[1]!, new RegExp(aV1.slice(0, 12)));
  assert.doesNotMatch(checkerPrompts[1]!, new RegExp(bV1.slice(0, 12)));
});

