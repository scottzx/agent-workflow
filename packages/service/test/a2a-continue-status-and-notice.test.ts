/**
 * Regression coverage for continuing a finished multi-step job.
 *
 * A `continue` on an all-passed step flow is a NEW top-level round: the ledger must not fold the job
 * back to the old `completed`, the gateway must deliver the single-round notice with the fresh reply
 * and artifact links, and the workbench summary must expose additive attempt metadata for the sidebar.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger } from '../src/execution/ledger.js';
import { projectWorkbenchSummaries, type WorkbenchSource } from '../src/execution/workbench.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';

const ORIGIN = 'origin-continue';

function jsonLedger(): JobLedger {
  return new JobLedger(undefined, () => { /* in-memory */ });
}

/** Seed a step job directly on a ledger (same prepare call the gateway uses on execution_submit). */
function seedStepJob(ledger: JobLedger, steps = 1): { jobId: string; attemptId: string } {
  const prepared = ledger.prepare({
    originSessionId: ORIGIN,
    targetSnapshot: { targetId: 'host:host' },
    input: {},
    stepDefinitions: Array.from({ length: steps }, (_, index) => ({
      stepId: `s${index + 1}`,
      title: `S${index + 1}`,
      ...(index > 0 ? { dependsOn: [`s${index}`] } : {}),
      gates: { humanGate: false },
    })),
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

/** A no-gate step passes as soon as it is submitted (and unlocks the next one). */
function passStep(ledger: JobLedger, jobId: string, stepId: string): void {
  ledger.transitionJobStep(ORIGIN, jobId, stepId, { type: 'submit', resultRevision: `rev-${stepId}`, resultDigest: `dig-${stepId}` });
}

function prepareContinue(ledger: JobLedger, jobId: string) {
  return ledger.prepare({
    originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'do another round' }, operation: 'continue',
  });
}

function gatewayFixture(t: { after: (fn: () => unknown) => void }): { gateway: RemoteAgentGateway; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-continue-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  });
  t.after(async () => { try { await gateway.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); });
  return { gateway, dir };
}

function sourceOf(ledger: JobLedger): WorkbenchSource {
  return { ledger: ledger.readonlyState(), runs: [], reviews: [], processRequests: [], actorId: 'local-owner' };
}

// ---------------------------------------------------------------------------------------------
// 1. Ledger status fold
// ---------------------------------------------------------------------------------------------

test('ledger: a continue on an all-passed step job follows the continue attempt instead of staying completed', () => {
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, 2);
  passStep(ledger, jobId, 's1');
  passStep(ledger, jobId, 's2');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');

  const continued = prepareContinue(ledger, jobId);
  assert.equal(continued.attempt.operation, 'continue');
  assert.equal(continued.job.currentAttemptId, continued.attempt.attemptId);
  assert.equal(continued.job.executionStatus, 'not_started', 'the old completed status must not lock the new round');
  assert.deepEqual(continued.job.steps?.map(step => step.status), ['passed', 'passed'], 'the passed steps stay frozen history');

  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue', contextId: 'ctx-continue' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'submitted', 'the continue attempt owns the job status while it is accepted');

  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working');

  ledger.observe(continued.attempt.attemptId, { executionStatus: 'completed', resultSummary: 'continued result' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed', 'the continue round can complete the job again');
});

test('ledger: unfinished step flows and rollback still fold from the steps, not from a continue attempt', () => {
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, 2);
  passStep(ledger, jobId, 's1');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working', 'step 2 is still running after step 1 passed');

  // A step_turn on an unfinished flow must not override the fold with the attempt's not_started status.
  ledger.prepare({
    originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:host' },
    input: {}, operation: 'step_turn', stepId: 's2', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working', 'unfinished step flow keeps folding from its steps');

  passStep(ledger, jobId, 's2');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');

  // Roll back a passed step while a completed continue attempt is current: the reopened step must
  // fold back to `working` instead of inheriting the attempt's `completed`.
  const continued = prepareContinue(ledger, jobId);
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue-2' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'completed' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');

  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'rollback_to_step', decidedBy: { kind: 'person' } });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working', 'rollback reopens the step flow and must not be stuck at completed');
});

test('ledger: a continue on a passed + canceled step flow follows the continue attempt', () => {
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, 2);
  passStep(ledger, jobId, 's1');
  ledger.transitionJobStep(ORIGIN, jobId, 's2', { type: 'cancel', note: '用户中止' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'canceled');
  assert.deepEqual(ledger.get(ORIGIN, jobId).steps?.map(step => step.status), ['passed', 'canceled']);

  const continued = prepareContinue(ledger, jobId);
  assert.equal(continued.job.executionStatus, 'not_started', 'a terminal canceled step flow also yields to the continue attempt');
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue-canceled' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'submitted');
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working');
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'completed' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');
});

// ---------------------------------------------------------------------------------------------
// 2. Gateway terminal notice for the continue round
// ---------------------------------------------------------------------------------------------

test('gateway: a completed continue round emits the single-round notice with latest text, artifact links and immediate owner delivery', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile(); // drain the constructor's initial pass
  const anyGw = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: { noticeId: string; state: string; result: string; artifactLinks?: Array<{ url: string }> }; sessionDeliveryId?: string }> };
    update: (job: unknown, task: Task) => void;
    stepJobIncomplete: (job: unknown) => boolean;
    emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  };
  const ledger = gateway.ledger;
  const { jobId, attemptId: initialAttemptId } = seedStepJob(ledger, 1);
  passStep(ledger, jobId, 's1');
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'the original step-flow completion notice exists');

  await gateway.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-session' });
  const sessions = (gateway as unknown as { sessions: { enqueue: (input: unknown) => unknown } }).sessions;
  const enqueued: Array<{ messageId?: string }> = [];
  const originalEnqueue = sessions.enqueue.bind(sessions);
  sessions.enqueue = (input: unknown) => { enqueued.push(input as { messageId?: string }); return originalEnqueue(input); };

  const continued = prepareContinue(ledger, jobId);
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'not_started', 'the ledger no longer locks the job at completed');
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue', contextId: 'ctx-continue' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });

  const task = Task.fromJSON({
    id: 'task-continue', contextId: 'ctx-continue',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-18T00:05:00.000Z' },
    artifacts: [{ name: '续跑产物', parts: [
      { text: '续跑完成正文' },
      { url: 'https://example.test/continued.md', filename: 'continued.md', mediaType: 'text/markdown' },
    ] }],
  });
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-continue', contextId: 'ctx-continue', cwd: '/tmp',
    task: Task.toJSON(Task.fromJSON({ id: 'task-continue', contextId: 'ctx-continue',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-18T00:00:00.000Z' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: continued.attempt.attemptId,
  };
  anyGw.state.jobs.push(wrapper);

  assert.equal(anyGw.stepJobIncomplete(wrapper), false, 'a continue wrapper on all-passed steps uses the single-round notice path');
  assert.equal(anyGw.stepJobIncomplete({ ...wrapper, attemptId: initialAttemptId }), true, 'the old step wrapper is still suppressed');

  anyGw.update(wrapper, task);
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');
  assert.equal(anyGw.state.notices.length, 2, 'exactly one fresh notice for the continue round');
  const record = anyGw.state.notices[1]!;
  assert.equal(record.notice.state, 'TASK_STATE_COMPLETED');
  assert.match(record.notice.result, /续跑完成正文/, 'the notice carries the latest reply text');
  assert.deepEqual(record.notice.artifactLinks?.map(link => link.url), ['https://example.test/continued.md'], 'the notice carries the fresh artifact link');
  assert.ok(record.sessionDeliveryId, 'a bound owner gets a session delivery id');
  assert.ok(enqueued.some(item => item.messageId === record.sessionDeliveryId), 'the owner is woken immediately, not left to reconcile');

  anyGw.update(wrapper, task);
  assert.equal(anyGw.state.notices.length, 2, 'the same terminal task is deduped by [remote, taskId, state, timestamp]');
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 2, 'the old step-job terminal notice key never duplicates the continue notice');
});

test('gateway: step terminal notice raw prefers the wrapper of the current attempt, then falls back by ledgerJobId', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: { taskId: string; remote: string; contextId: string } }> };
    emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  };
  const ledger = gateway.ledger;
  const { jobId, attemptId: initialAttemptId } = seedStepJob(ledger, 1);
  passStep(ledger, jobId, 's1');
  assert.equal(ledger.get(ORIGIN, jobId).currentAttemptId, initialAttemptId, 'the initial submit attempt is still current');

  const taskJson = (id: string, contextId: string) => ({ id, contextId, status: { state: 'TASK_STATE_COMPLETED' } });
  const oldWrapper = { remote: 'old-remote', originSessionId: ORIGIN, taskId: 'task-old', contextId: 'ctx-old', cwd: '/old',
    task: taskJson('task-old', 'ctx-old'), checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: 'stale-attempt' };
  const newWrapper = { remote: 'new-remote', originSessionId: ORIGIN, taskId: 'task-continue', contextId: 'ctx-continue', cwd: '/new',
    task: taskJson('task-continue', 'ctx-continue'), checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: initialAttemptId };
  // Deliberately insert the OLD wrapper first: a ledgerJobId-only find would pick the stale round.
  anyGw.state.jobs.push(oldWrapper, newWrapper);

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  assert.deepEqual([anyGw.state.notices[0]!.notice.taskId, anyGw.state.notices[0]!.notice.remote, anyGw.state.notices[0]!.notice.contextId],
    ['task-continue', 'new-remote', 'ctx-continue'], 'the current attempt wrapper wins over the older wrapper for the same ledger job');

  // No wrapper for the current attempt: fall back to the ledgerJobId match (legacy single-attempt records).
  anyGw.state.notices.length = 0;
  anyGw.state.jobs = anyGw.state.jobs.filter(item => item !== newWrapper);
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices[0]!.notice.taskId, 'task-old', 'fallback still finds a wrapper by ledgerJobId');
});

test('gateway: continue on a passed + canceled step flow notifies with the fresh reply and artifacts, never the all-passed text', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile(); // drain the constructor's initial pass
  const anyGw = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: { state: string; result: string; artifactLinks?: Array<{ url: string }> }; sessionDeliveryId?: string }> };
    update: (job: unknown, task: Task) => void;
    stepJobIncomplete: (job: unknown) => boolean;
    emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  };
  const ledger = gateway.ledger;
  const { jobId } = seedStepJob(ledger, 2);
  passStep(ledger, jobId, 's1');
  ledger.transitionJobStep(ORIGIN, jobId, 's2', { type: 'cancel', note: '用户中止' });
  assert.deepEqual(ledger.get(ORIGIN, jobId).steps?.map(step => step.status), ['passed', 'canceled']);

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  assert.equal(anyGw.state.notices[0]!.notice.state, 'TASK_STATE_CANCELED', 'the original canceled step-flow notice exists');

  await gateway.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-session' });
  const sessions = (gateway as unknown as { sessions: { enqueue: (input: unknown) => unknown } }).sessions;
  const enqueued: Array<{ messageId?: string }> = [];
  const originalEnqueue = sessions.enqueue.bind(sessions);
  sessions.enqueue = (input: unknown) => { enqueued.push(input as { messageId?: string }); return originalEnqueue(input); };

  const continued = prepareContinue(ledger, jobId);
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'not_started',
    'the ledger follows the continue attempt for a passed + canceled step flow');
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue-canceled', contextId: 'ctx-continue-canceled' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });

  const task = Task.fromJSON({
    id: 'task-continue-canceled', contextId: 'ctx-continue-canceled',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-18T01:05:00.000Z' },
    artifacts: [{ name: '续跑产物', parts: [
      { text: '取消后续跑的正文' },
      { url: 'https://example.test/canceled-continue.md', filename: 'canceled-continue.md' },
    ] }],
  });
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-continue-canceled', contextId: 'ctx-continue-canceled', cwd: '/tmp',
    task: Task.toJSON(Task.fromJSON({ id: 'task-continue-canceled', contextId: 'ctx-continue-canceled',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-18T01:00:00.000Z' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: continued.attempt.attemptId,
  };
  anyGw.state.jobs.push(wrapper);

  assert.equal(anyGw.stepJobIncomplete(wrapper), false, 'a canceled terminal step flow uses the single-round notice path too');
  anyGw.update(wrapper, task);
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');
  assert.equal(anyGw.state.notices.length, 2, 'one fresh notice for the continue round, no generic all-passed notice');
  const record = anyGw.state.notices[1]!;
  assert.equal(record.notice.state, 'TASK_STATE_COMPLETED');
  assert.match(record.notice.result, /取消后续跑的正文/, 'the owner receives the latest reply text');
  assert.doesNotMatch(record.notice.result, /全部步骤已通过/, 'the wrong hard-coded step-flow text is never emitted');
  assert.deepEqual(record.notice.artifactLinks?.map(link => link.url), ['https://example.test/canceled-continue.md'],
    'the owner receives the fresh artifact links');
  assert.ok(enqueued.some(item => item.messageId === record.sessionDeliveryId), 'the owner is woken immediately');

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 2, 'the generic step-job notice defers to the update() notice for a continue round');
});

// ---------------------------------------------------------------------------------------------
// 3. Workbench summary additive fields
// ---------------------------------------------------------------------------------------------

test('workbench: AcpTaskSummary exposes attemptCount, currentAttemptOperation and currentAttemptStartedAt across a continue', () => {
  const ledger = jsonLedger();
  const { jobId } = seedStepJob(ledger, 1);
  passStep(ledger, jobId, 's1');

  const initial = projectWorkbenchSummaries(sourceOf(ledger)).find(task => task.jobId === jobId)!;
  assert.equal(initial.attemptCount, 1);
  assert.equal(initial.currentAttemptOperation, 'submit');
  assert.equal(typeof initial.currentAttemptStartedAt, 'string');

  const continued = prepareContinue(ledger, jobId);
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-continue' }, { executionStatus: 'working' });

  const next = projectWorkbenchSummaries(sourceOf(ledger)).find(task => task.jobId === jobId)!;
  assert.equal(next.attemptCount, 2, 'submit + continue = two top-level rounds');
  assert.equal(next.currentAttemptOperation, 'continue');
  const attempt = ledger.get(ORIGIN, jobId).attempts.find(item => item.attemptId === continued.attempt.attemptId)!;
  assert.equal(next.currentAttemptStartedAt, attempt.createdAt, 'the timer anchor is the continue attempt start, not the old job createdAt');
  assert.equal(next.executionStatus, 'working', 'the summary reflects the live continue round');
  assert.ok(next.currentAttemptStartedAt! >= initial.currentAttemptStartedAt!, 'the timer anchor advances to the continue attempt start');
});
