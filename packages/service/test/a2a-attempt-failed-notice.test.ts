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
import { attemptFailureNoticeResult, formatNotice, formatNoticeSummary, noticeFailureSummaryRedundant } from '../src/a2a/notices.js';
import { readableErrorDigest, safeErrorSummary } from '../src/safe-error-summary.js';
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

function seedStepJob(ledger: JobLedger, steps = 1): { jobId: string; attemptId: string } {
  const wf: StepWorkflow = {
    schemaVersion: 2,
    steps: Array.from({ length: steps }, (_, i) => ({
      id: `s${i + 1}`, title: `S${i + 1}`, ...(i > 0 ? { dependsOn: [`s${i}`] } : {}),
      gates: { humanGate: false },
    })),
  };
  const plan = prepareStepWorkflow({ stepWorkflow: wf });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime,
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

function failedTask(errorMeta: unknown) {
  return Task.fromJSON({
    id: 'task-fast-fail', contextId: 'ctx-fast-fail',
    status: { state: 'TASK_STATE_FAILED', timestamp: '2026-03-23T07:27:00.716Z', message: { parts: [{ text: 'ACP execution failed.' }] } },
    metadata: { '1agents': { error: errorMeta } },
  });
}

function attemptFailedNoticeId(gateway: RemoteAgentGateway, jobId: string, attemptId: string): string {
  return createHash('sha256').update(JSON.stringify(['attempt-failed', gateway.ledger.sourceId, jobId, attemptId])).digest('hex');
}

type GwInternals = {
  state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: Record<string, unknown> & { result?: string } }> };
  update: (job: unknown, task: Task) => void;
  emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  emitAttemptFailedNoticeForLedgerJob: (origin: string, jobId: string) => void;
  emitAttemptFailedNoticeForAttempt: (origin: string, jobId: string, attemptId: string, task?: Task) => void;
};

test('readable error digest uses whitelisted code/detailCode/category only', () => {
  const digest = readableErrorDigest({
    category: 'unknown', message: 'ACP execution failed.', retryable: false,
    code: 'ACP_DISPATCH_FAILED', detailCode: 'SESSION_LOST',
  });
  assert.match(digest, /code=ACP_DISPATCH_FAILED/);
  assert.match(digest, /detailCode=SESSION_LOST/);
  assert.match(digest, /category=unknown/);
  assert.match(digest, /message=ACP execution failed\./);
  assert.ok(!digest.includes('stage='));
});

test('resultSummary for failures does not concatenate raw provider body text', async t => {
  const { gateway } = gatewayFixture(t);
  const task = Task.fromJSON({
    id: 't', contextId: 'c',
    status: { state: 'TASK_STATE_FAILED', message: { parts: [{ text: 'RAW_TASK_BODY_SHOULD_NOT_APPEAR' }] } },
    metadata: { '1agents': { error: FIXTURE.structuredError } },
  });
  const obs = (gateway as unknown as { resultObservation: (task: Task) => { resultSummary?: string } }).resultObservation(task);
  assert.match(obs.resultSummary ?? '', /ACP execution failed\./);
  assert.ok(!obs.resultSummary?.includes('RAW_TASK_BODY_SHOULD_NOT_APPEAR'));
});

test('wrapper update and reconcile emit identical attempt-failed bodies', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-fast-fail', contextId: 'ctx-fast-fail' });
  ledger.observe(attemptId, { executionStatus: 'failed', error: FIXTURE.structuredError });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  const wrapper: Record<string, unknown> = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-fast-fail', contextId: 'ctx-fast-fail', cwd: '/tmp/work',
    task: Task.toJSON(Task.fromJSON({ id: 'task-fast-fail', contextId: 'ctx-fast-fail', status: { state: 'TASK_STATE_WORKING' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, failedTask(FIXTURE.structuredError));
  const fromUpdate = anyGw.state.notices[0]!.notice.result as string;
  assert.equal(anyGw.state.notices.length, 1);
  anyGw.state.notices.length = 0;
  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  const fromReconcile = anyGw.state.notices[0]!.notice.result as string;
  assert.equal(fromUpdate, fromReconcile);
  assert.match(fromUpdate, /jobExecutionStatus=input_required/);
  assert.match(fromUpdate, /stepStatus=blocked/);
  assert.match(fromUpdate, /blockedReason=session_lost/);
});

test('knownNotSubmitted failed attempt without wrapper still emits attempt-failed on reconcile scan', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.knownNotSubmitted(attemptId, { executionStatus: 'failed', diagnostic: FIXTURE.dispatchDiagnostic });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: FIXTURE.dispatchDiagnostic });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'input_required');
  assert.equal(anyGw.state.jobs.length, 0, 'no companion wrapper row');

  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  const notice = anyGw.state.notices[0]!.notice;
  assert.equal(notice.noticeId, attemptFailedNoticeId(gateway, jobId, attemptId));
  assert.match(notice.result as string, /ECONNREFUSED companion dispatch/);
});

test('terminal ledger job emits terminal notice only, not attempt-failed', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.knownNotSubmitted(attemptId, { executionStatus: 'failed', diagnostic: 'failed before wrapper' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'cancel', note: '用户取消' });
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'canceled');
  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 0);
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  assert.equal(anyGw.state.notices[0]!.notice.state, 'TASK_STATE_CANCELED');
});

test('cancel after attempt-failed does not duplicate attempt-failed notice', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as GwInternals;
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
  anyGw.update(wrapper, failedTask(FIXTURE.structuredError));
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  assert.equal(anyGw.state.notices.length, 1);

  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'cancel', note: '用户取消' });
  anyGw.emitStepJobTerminalNoticeIfReady(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 2, 'one cancel terminal notice only');
  const ids = anyGw.state.notices.map(row => row.notice.noticeId as string);
  assert.equal(new Set(ids).size, 2);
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
  const anyGw = gateway as unknown as GwInternals & { update: (job: unknown, task: Task) => void };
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
  anyGw.update(wrapper, failedTask(FIXTURE.structuredError));
  const notice = anyGw.state.notices[0]!.notice as unknown as Parameters<typeof formatNoticeSummary>[0];
  assert.match(formatNoticeSummary(notice), /执行轮次失败/);
  const body = attemptFailureNoticeResult({
    jobId, attemptId, jobExecutionStatus: 'input_required', stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost',
    failure: safeErrorSummary(FIXTURE.structuredError),
  });
  assert.match(body, /非整单终态失败/);
});

test('reconcile scan does not backfill attempt-failed for a stale failed attempt after continue', async t => {
  const { gateway } = gatewayFixture(t);
  await gateway.reconcile();
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId: firstAttemptId } = seedStepJob(ledger);
  ledger.markDispatching(firstAttemptId);
  ledger.knownNotSubmitted(firstAttemptId, { executionStatus: 'failed', diagnostic: FIXTURE.dispatchDiagnostic });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  assert.equal(anyGw.state.notices[0]!.notice.noticeId, attemptFailedNoticeId(gateway, jobId, firstAttemptId));

  const continued = ledger.prepare({
    originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'retry step' }, operation: 'continue',
  });
  const secondAttemptId = continued.attempt.attemptId;
  ledger.markDispatching(secondAttemptId);
  ledger.accept(secondAttemptId, { provider: 'a2a', remote: 'host', taskId: 'task-retry', contextId: 'ctx-retry' });
  assert.equal(ledger.get(ORIGIN, jobId).currentAttemptId, secondAttemptId);
  anyGw.state.notices.length = 0;

  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 0);
  assert.equal(anyGw.emitAttemptFailedNoticeForAttempt(ORIGIN, jobId, firstAttemptId, undefined), undefined);
});

test('current failed attempt emits exactly one attempt-failed notice and reconcile is idempotent', async t => {
  const { gateway } = gatewayFixture(t);
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.knownNotSubmitted(attemptId, { executionStatus: 'failed', diagnostic: FIXTURE.dispatchDiagnostic });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });

  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
});

test('formatNotice renders attempt-failed failure digest only once', () => {
  const failure = safeErrorSummary(FIXTURE.structuredError);
  assert.ok(failure);
  const result = attemptFailureNoticeResult({
    jobId: 'job-1', attemptId: 'att-1', jobExecutionStatus: 'input_required',
    stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost', failure,
  });
  const notice = {
    noticeId: 'n1', originSessionId: ORIGIN, remote: 'host', taskId: 't', contextId: 'c', cwd: '/tmp',
    state: 'TASK_STATE_FAILED', result, error: failure,
    attemptFailure: { jobId: 'job-1', attemptId: 'att-1', jobExecutionStatus: 'input_required', stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost' },
    createdAt: new Date().toISOString(),
  } as Parameters<typeof formatNotice>[0];
  assert.equal(noticeFailureSummaryRedundant(notice, result), true);
  const formatted = formatNotice(notice);
  assert.equal((formatted.match(/失败摘要：/g) ?? []).length, 1);
  assert.equal((formatted.match(/失败原因：/g) ?? []).length, 0);
});
