/**
 * Attempt-level regression for the notification emission gate (P1-1).
 *
 * A `continue` + step-bound round whose wrapper task goes terminal BEFORE the step is marked passed
 * used to lose its notice entirely: `update()` suppressed it (step flow not terminal yet), and
 * `emitStepJobTerminalNoticeIfReady()` deferred it back to `update()` while `refreshJobs` never
 * revisits a terminal wrapper. Real incidents waited 9h44m for an explicit query. These tests pin
 * the exact ordering and the "exactly once" invariant, plus submit / non-bound-continue no-regression.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger } from '../src/execution/ledger.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';

const ORIGIN = 'origin-emission-gate';

type NoticeRecord = {
  notice: { noticeId: string; state: string; result: string; artifactLinks?: Array<{ url: string }> };
  sessionDeliveryId?: string;
};

type AnyGateway = {
  state: { jobs: Array<Record<string, unknown>>; notices: NoticeRecord[] };
  update: (job: unknown, task: Task) => void;
  stepJobIncomplete: (job: unknown) => boolean;
  emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  reconcileStepNoticeMissing: () => void;
  sessions: { enqueue: (input: unknown) => unknown };
};

function gatewayFixture(t: { after: (fn: () => unknown) => void }, config: Record<string, unknown> = {}): { gateway: RemoteAgentGateway; anyGw: AnyGateway } {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-emission-gate-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
    ...config,
  });
  t.after(async () => { try { await gateway.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); });
  return { gateway, anyGw: gateway as unknown as AnyGateway };
}

function seedStepJob(ledger: JobLedger, steps = 1): { jobId: string; attemptId: string } {
  const prepared = ledger.prepare({
    originSessionId: ORIGIN,
    targetSnapshot: { targetId: 'host:host' },
    input: {},
    stepDefinitions: Array.from({ length: steps }, (_, index) => ({
      stepId: `s${index + 1}`, title: `S${index + 1}`,
      ...(index > 0 ? { dependsOn: [`s${index}`] } : {}),
      gates: { humanGate: false },
    })),
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

function prepareContinue(ledger: JobLedger, jobId: string) {
  return ledger.prepare({
    originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'do another round' }, operation: 'continue',
  });
}

function terminalTask(taskId: string, contextId: string, timestamp: string, text: string): Task {
  return Task.fromJSON({
    id: taskId, contextId,
    status: { state: 'TASK_STATE_COMPLETED', timestamp },
    artifacts: [{ name: 'result', parts: [{ text }] }],
  });
}

function workingTask(taskId: string, contextId: string, timestamp: string): Record<string, unknown> {
  // @a2a-js/sdk's Task.toJSON is typed as returning `unknown`.
  return Task.toJSON(Task.fromJSON({ id: taskId, contextId, status: { state: 'TASK_STATE_WORKING', timestamp } })) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// 1. The regression: wrapper terminal BEFORE step passed.
// ---------------------------------------------------------------------------------------------

test('attempt gate: continue + step-bound wrapper terminal before step passed emits exactly one notice after the step passes', async t => {
  const { gateway, anyGw } = gatewayFixture(t);
  await gateway.reconcile();
  const ledger = gateway.ledger;

  // A step job whose step is still running (NOT passed) at the moment the continue wrapper finishes.
  const { jobId } = seedStepJob(ledger, 1);
  const continued = prepareContinue(ledger, jobId);
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-late', contextId: 'ctx-late' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });

  const task = terminalTask('task-late', 'ctx-late', '2026-12-20T17:32:36.000Z', 'late step result');
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-late', contextId: 'ctx-late', cwd: '/tmp',
    task: workingTask('task-late', 'ctx-late', '2026-12-20T17:00:00.000Z'),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: continued.attempt.attemptId,
  };
  anyGw.state.jobs.push(wrapper);

  // The step flow is still running: update() MUST suppress the notice (old and new implementations agree).
  assert.equal(anyGw.stepJobIncomplete(wrapper), true, 'step flow not terminal yet suppresses the single-round notice');
  anyGw.update(wrapper, task);
  assert.equal(anyGw.state.notices.length, 0, 'no notice while the step flow is still running');

  // The step passes 3 seconds later; the continue attempt is already completed from update().
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed', 'the finished continue attempt owns the folded status');

  // This is the exact call reconcile() makes; on the OLD implementation it returned early and stranded
  // the notice until an explicit query (9h44m in the incident).
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'exactly one notice is emitted once the step passes');
  const record = anyGw.state.notices[0]!;
  assert.equal(record.notice.state, 'TASK_STATE_COMPLETED');
  assert.match(record.notice.result, /late step result/, 'the single-round notice carries the fresh reply text, not the all-passed text');
  assert.doesNotMatch(record.notice.result, /全部步骤已通过/);
});

test('attempt gate: repeated gate calls and a later explicit-query-style update never duplicate the notice', async t => {
  const { gateway, anyGw } = gatewayFixture(t);
  await gateway.reconcile();
  const ledger = gateway.ledger;
  const { jobId } = seedStepJob(ledger, 1);
  const continued = prepareContinue(ledger, jobId);
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-dedupe', contextId: 'ctx-dedupe' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });

  const task = terminalTask('task-dedupe', 'ctx-dedupe', '2026-12-20T17:32:36.000Z', 'dedupe result');
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-dedupe', contextId: 'ctx-dedupe', cwd: '/tmp',
    task: workingTask('task-dedupe', 'ctx-dedupe', '2026-12-20T17:00:00.000Z'),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: continued.attempt.attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, task); // suppressed: step flow not terminal
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId); // reconcile tick again
  anyGw.update(wrapper, task); // explicit query -> refresh(raw) -> update() with the same terminal task
  assert.equal(anyGw.state.notices.length, 1, 'the shared noticeId dedupes every replay path');
});

// ---------------------------------------------------------------------------------------------
// 2. No regressions: submit round and an unbound/normal continue round.
// ---------------------------------------------------------------------------------------------

test('attempt gate: a plain submit step job still emits the single step-job-terminal notice once', async t => {
  const { gateway, anyGw } = gatewayFixture(t);
  await gateway.reconcile();
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger, 1);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-submit' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'submit round still gets its generic terminal notice');
  assert.match(anyGw.state.notices[0]!.notice.result, /全部步骤已通过/);
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'submit round notice is deduped');
});

test('attempt gate: a continue round whose wrapper was already terminal when update() ran is not duplicated', async t => {
  const { gateway, anyGw } = gatewayFixture(t);
  await gateway.reconcile();
  const ledger = gateway.ledger;

  // Step flow terminal BEFORE the continue wrapper finishes: the normal update() path owns the notice.
  const { jobId } = seedStepJob(ledger, 1);
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });
  const continued = prepareContinue(ledger, jobId);
  ledger.markDispatching(continued.attempt.attemptId);
  ledger.accept(continued.attempt.attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-normal', contextId: 'ctx-normal' });
  ledger.observe(continued.attempt.attemptId, { executionStatus: 'working' });

  const task = terminalTask('task-normal', 'ctx-normal', '2026-12-18T00:05:00.000Z', 'normal continue result');
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-normal', contextId: 'ctx-normal', cwd: '/tmp',
    task: workingTask('task-normal', 'ctx-normal', '2026-12-18T00:00:00.000Z'),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId: continued.attempt.attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  assert.equal(anyGw.stepJobIncomplete(wrapper), false, 'a terminal step flow uses the single-round update path');
  anyGw.update(wrapper, task);
  assert.equal(anyGw.state.notices.length, 1, 'update() emits the single-round notice');
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'the step-job terminal gate does not duplicate it');
  assert.match(anyGw.state.notices[0]!.notice.result, /normal continue result/);
});

// ---------------------------------------------------------------------------------------------
// 3. Minimal observability: step passed + no notice past the threshold warns once.
// ---------------------------------------------------------------------------------------------

test('observability: a passed step flow with no notice past the threshold warns once, then stays silent', async t => {
  const { gateway, anyGw } = gatewayFixture(t, { stepNoticeMissingAlertMs: 1 });
  await gateway.reconcile();
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger, 1);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-no-notice' });
  // Force the passedAt timestamp into the past without touching the current clock.
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });
  // `ledger.get()` returns a clone; mutate the live hot state via readonlyState().
  ledger.readonlyState().jobs[jobId]!.steps![0]!.passedAt = new Date(Date.now() - 60_000).toISOString();
  assert.equal(anyGw.state.notices.length, 0);

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  t.after(() => { console.warn = originalWarn; });
  anyGw.reconcileStepNoticeMissing();
  anyGw.reconcileStepNoticeMissing(); // second tick must be suppressed by the in-memory set
  console.warn = originalWarn;

  const relevant = warnings.filter(line => line.includes('step notice missing') && line.includes(jobId));
  assert.equal(relevant.length, 1, 'warns exactly once per (job, attempt, status)');
  assert.match(relevant[0]!, /elapsedMs=/);
});

test('observability: no warning when a notice already exists for the passed step flow', async t => {
  const { gateway, anyGw } = gatewayFixture(t, { stepNoticeMissingAlertMs: 1 });
  await gateway.reconcile();
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger, 1);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-with-notice' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'rev-s1', resultDigest: 'dig-s1' });
  ledger.readonlyState().jobs[jobId]!.steps![0]!.passedAt = new Date(Date.now() - 60_000).toISOString();
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try { anyGw.reconcileStepNoticeMissing(); } finally { console.warn = originalWarn; }
  assert.equal(warnings.filter(line => line.includes('step notice missing') && line.includes(jobId)).length, 0,
    'an existing terminal notice silences the warning');
});
