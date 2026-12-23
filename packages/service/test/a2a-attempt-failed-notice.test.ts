/**
 * P0 dispatch failure visibility: attempt failed/rejected while ledger job stays non-terminal.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger } from '../src/execution/ledger.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { formatNotice, formatNoticeSummary } from '../src/a2a/notices.js';
import { readableErrorDigest } from '../src/safe-error-summary.js';
import { advanceStepJob, prepareStepWorkflow, type StepDriverAdapter, type StepRoleTurnResult } from '../src/execution/step-driver.js';
import type { StepWorkflow } from '../src/rsi/engine.js';

const ORIGIN = 'origin-attempt-failed';
const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/c67c61c3-acp-fast-fail-timeline.json'), 'utf8'));

function gatewayFixture(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-attempt-failed-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  });
  t.after(async () => { try { await gateway.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); });
  return { gateway, dir };
}

function seedStepJob(ledger: JobLedger): { jobId: string; attemptId: string } {
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', gates: { humanGate: false } }] };
  const plan = prepareStepWorkflow({ stepWorkflow: wf });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

function failedTask(fixture: typeof FIXTURE, overrides: Record<string, unknown> = {}) {
  return Task.fromJSON({
    id: 'task-fast-fail', contextId: 'ctx-fast-fail',
    status: { state: 'TASK_STATE_FAILED', timestamp: '2026-03-23T07:27:00.716Z', message: { parts: [{ text: 'ACP execution failed.' }] } },
    metadata: { '1agents': { error: fixture.structuredError, ...(overrides.errorMeta ? { error: overrides.errorMeta } : {}) } },
  });
}

function attemptFailedNoticeId(gateway: RemoteAgentGateway, jobId: string, attemptId: string): string {
  return createHash('sha256').update(JSON.stringify(['attempt-failed', gateway.ledger.sourceId, jobId, attemptId])).digest('hex');
}

test('readable error digest carries whitelisted code/detailCode/category/stage', () => {
  const digest = readableErrorDigest({
    category: 'unknown', message: 'ACP execution failed.', retryable: false,
    code: 'ACP_DISPATCH_FAILED', detailCode: 'SESSION_LOST', stage: 'executor_turn',
  });
  assert.match(digest, /code=ACP_DISPATCH_FAILED/);
  assert.match(digest, /detailCode=SESSION_LOST/);
  assert.match(digest, /category=unknown/);
  assert.match(digest, /stage=executor_turn/);
  assert.match(digest, /message=ACP execution failed\./);
});

test('golden c67c61c3 fixture expects input_required job with failed attempt and one attempt-failed notice', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: Record<string, unknown> }> };
    update: (job: unknown, task: Task) => void;
    emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  };
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  assert.equal(FIXTURE.jobId, 'c67c61c3-f0e0-484e-aefc-9b2bce02c900');
  assert.equal(FIXTURE.attemptId, '37fd7d1e-cf0e-4f8f-a2ee-b0236f7660d8');

  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-fast-fail', contextId: 'ctx-fast-fail' });

  const task = failedTask(FIXTURE);
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-fast-fail', contextId: 'ctx-fast-fail', cwd: '/tmp/work',
    task: Task.toJSON(Task.fromJSON({ id: 'task-fast-fail', contextId: 'ctx-fast-fail', status: { state: 'TASK_STATE_WORKING' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId, awaitingOptions: true,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, task);

  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working', 'step still running before session_lost');
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'input_required');
  assert.equal(ledger.getAttempt(attemptId).executionStatus, 'failed');

  assert.equal(anyGw.state.notices.length, 1, 'one attempt-failed owner notice');
  const notice = anyGw.state.notices[0]!.notice;
  assert.equal(notice.noticeId, attemptFailedNoticeId(gateway, jobId, attemptId));
  assert.ok(notice.attemptFailure);
  assert.equal((notice.attemptFailure as { jobId: string }).jobId, jobId);
  assert.equal((notice.attemptFailure as { attemptId: string }).attemptId, attemptId);

  const text = formatNotice(notice as never);
  assert.match(text, /jobId=/);
  assert.match(text, /attemptId=/);
  assert.match(text, /detailCode=SESSION_LOST/);

  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1, 'no whole-job terminal notice while job is input_required');

  anyGw.update(wrapper, task);
  assert.equal(anyGw.state.notices.length, 1, 'deduped by attempt-failed noticeId');

  assert.equal((wrapper as { awaitingOptions?: boolean }).awaitingOptions, false, 'awaitingOptions cleared on fast failure');
});

test('cancel after attempt-failed does not duplicate attempt-failed notice', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as { state: { jobs: Array<Record<string, unknown>>; notices: unknown[] }; update: (job: unknown, task: Task) => void };
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-fast-fail', contextId: 'ctx-fast-fail' });
  const wrapper = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-fast-fail', contextId: 'ctx-fast-fail', cwd: '/tmp',
    task: Task.toJSON(Task.fromJSON({ id: 'task-fast-fail', contextId: 'ctx-fast-fail', status: { state: 'TASK_STATE_WORKING' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, failedTask(FIXTURE));
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  assert.equal(anyGw.state.notices.length, 1);

  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'cancel', note: '用户取消' });
  (gateway as unknown as { emitStepJobTerminalNoticeIfReady: (o: string, j: string) => void }).emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 2, 'one cancel terminal notice only');
  const ids = anyGw.state.notices.map(row => (row as { notice: { noticeId: string } }).notice.noticeId);
  assert.equal(new Set(ids).size, 2, 'attempt-failed not duplicated on cancel');
});

test('successful multi-step completion emits no attempt-failed notice', async t => {
  class OkAdapter implements StepDriverAdapter {
    async runRoleTurn(): Promise<StepRoleTurnResult> {
      return { status: 'completed', sessionId: 'exec-1', outputText: 'ok' };
    }
    async runScriptGate() { return { passed: true, artifacts: [] }; }
  }
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const ledger = gateway.ledger;
  const { jobId } = seedStepJob(ledger);
  await advanceStepJob(ledger, new OkAdapter(), ORIGIN, jobId);
  assert.equal(ledger.get(ORIGIN, jobId).steps?.[0]?.status, 'passed');
  const notices = (gateway as unknown as { state: { notices: Array<{ notice: { attemptFailure?: unknown } }> } }).state.notices;
  assert.equal(notices.filter(row => row.notice.attemptFailure).length, 0);
});

test('bound owner receives collapsed attempt-failed summary', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-bind' });
  const anyGw = gateway as unknown as { state: { jobs: Array<Record<string, unknown>>; notices: unknown[] }; update: (job: unknown, task: Task) => void };
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-fast-fail', contextId: 'ctx-fast-fail' });
  const wrapper = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-fast-fail', contextId: 'ctx-fast-fail', cwd: '/tmp',
    task: Task.toJSON(Task.fromJSON({ id: 'task-fast-fail', contextId: 'ctx-fast-fail', status: { state: 'TASK_STATE_WORKING' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, failedTask(FIXTURE));
  const notice = (anyGw.state.notices[0] as { notice: Parameters<typeof formatNoticeSummary>[0] }).notice;
  assert.match(formatNoticeSummary(notice), /执行轮次失败/);
});
