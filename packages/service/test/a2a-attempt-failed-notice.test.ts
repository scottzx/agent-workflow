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
import { createServer, type Server } from 'node:http';
import { Task } from '@a2a-js/sdk';
import { JobLedger } from '../src/execution/ledger.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { attemptFailureNoticeResult, formatNotice, formatNoticeSummary, noticeFailureSummaryRedundant, type RemoteAgentNotice } from '../src/a2a/notices.js';
import { noticeErrorSummary, readableErrorDigest, safeErrorSummary } from '../src/safe-error-summary.js';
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
  state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: RemoteAgentNotice }> };
  update: (job: unknown, task: Task) => void;
  emitStepJobTerminalNoticeIfReady: (origin: string, jobId: string) => void;
  emitAttemptFailedNoticeForLedgerJob: (origin: string, jobId: string, options?: { allowHistoricalBackfill?: boolean }) => { emitted: boolean; historicalBackfill: boolean };
  emitAttemptFailedNoticeForAttempt: (origin: string, jobId: string, attemptId: string, task?: Task) => unknown;
};

async function listenServer(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return addr.port;
}

async function stopServer(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

test('readable error digest uses whitelisted code/detailCode/category only and S7 strips stage consistently', () => {
  const raw = {
    category: 'unknown', message: 'ACP execution failed.', retryable: false,
    code: 'ACP_DISPATCH_FAILED', detailCode: 'SESSION_LOST', stage: 'dispatch',
  };
  const summary = safeErrorSummary(raw);
  assert.ok(summary);
  assert.equal('stage' in summary, false);
  const noticeErr = noticeErrorSummary(raw);
  assert.ok(noticeErr);
  assert.equal('stage' in noticeErr, false);
  const digest = readableErrorDigest(summary);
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
  assert.equal(anyGw.state.notices.length, 0, 'S1: update must defer while step is still running');
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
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
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', remote: 'host', taskId: 'task-fast-fail', contextId: 'ctx-fast-fail' });
  ledger.observe(attemptId, { executionStatus: 'failed', error: FIXTURE.structuredError });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'ACP execution failed.' });
  const wrapper = {
    remote: 'host', originSessionId: ORIGIN, taskId: 'task-fast-fail', contextId: 'ctx-fast-fail', cwd: '/tmp',
    task: Task.toJSON(Task.fromJSON({ id: 'task-fast-fail', contextId: 'ctx-fast-fail', status: { state: 'TASK_STATE_WORKING' } })),
    checkedAt: new Date().toISOString(), ledgerJobId: jobId, attemptId,
  };
  anyGw.state.jobs.push(wrapper);
  anyGw.update(wrapper, failedTask(FIXTURE.structuredError));
  const notice = anyGw.state.notices[0]!.notice;
  assert.match(formatNoticeSummary(notice), /执行轮次失败/);
  const body = attemptFailureNoticeResult({
    jobId, attemptId, attemptStatus: 'failed', jobExecutionStatus: 'input_required', stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost',
    failure: safeErrorSummary(FIXTURE.structuredError),
  });
  assert.match(body, /attemptStatus=failed/);
  assert.match(body, /非整单终态失败/);
});

test('PR #184: reconcile scan does not backfill attempt-failed for a stale failed attempt after continue', async t => {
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

test('PR #184: current failed attempt emits exactly one attempt-failed notice and reconcile is idempotent', async t => {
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

test('PR #184 + S4: formatNotice dedupes digest, includes attemptStatus, and routes no-wrapper footer to execution_get', () => {
  const failure = safeErrorSummary(FIXTURE.structuredError);
  assert.ok(failure);
  const result = attemptFailureNoticeResult({
    jobId: 'job-1', attemptId: 'att-1', attemptStatus: 'rejected', jobExecutionStatus: 'input_required',
    stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost', failure,
  });
  assert.match(result, /attemptStatus=rejected/);

  const noWrapperNotice: RemoteAgentNotice = {
    noticeId: 'n1', originSessionId: ORIGIN, remote: 'host', taskId: '', contextId: '', cwd: '/tmp',
    state: 'TASK_STATE_REJECTED', result, error: failure,
    attemptFailure: {
      jobId: 'job-1', attemptId: 'att-1', attemptStatus: 'rejected',
      jobExecutionStatus: 'input_required', stepId: 's1', stepStatus: 'blocked', blockedReason: 'session_lost',
    },
    createdAt: new Date().toISOString(),
  };
  assert.equal(noticeFailureSummaryRedundant(noWrapperNotice, result), true);
  const formattedNoWrapper = formatNotice(noWrapperNotice);
  assert.equal((formattedNoWrapper.match(/失败摘要：/g) ?? []).length, 1);
  assert.equal((formattedNoWrapper.match(/失败原因：/g) ?? []).length, 0);
  assert.ok(formattedNoWrapper.split('\n').includes('jobId=job-1'));
  assert.ok(formattedNoWrapper.split('\n').includes('attemptId=att-1'));
  assert.ok(formattedNoWrapper.split('\n').includes('attemptStatus=rejected'));
  assert.ok(!formattedNoWrapper.includes('remote_agent_get'));
  assert.ok(!formattedNoWrapper.includes('execution_get'));

  const withWrapperNotice: RemoteAgentNotice = { ...noWrapperNotice, noticeId: 'n2', taskId: 'task-1', contextId: 'ctx-1' };
  const formattedWithWrapper = formatNotice(withWrapperNotice);
  assert.ok(formattedWithWrapper.split('\n').includes('jobId=job-1'));
  assert.ok(!formattedWithWrapper.includes('remote_agent_get'));
});

test('S2: diagnostic fallback sanitizes tokens, credentials, local paths, and control characters', async t => {
  const { gateway } = gatewayFixture(t);
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  const dirtyDiagnostic = 'dispatch failed: Bearer topSecretToken12345 sk-secretkey987654 api_key=my_api_secret_99 https://alice:pw123@remote.local/v1?token=urltok123 /Users/scott/private/.env C:\\Users\\scott\\key.pem\u0007\nline2';
  ledger.knownNotSubmitted(attemptId, { executionStatus: 'failed', diagnostic: dirtyDiagnostic });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'dispatch failed' });

  anyGw.emitAttemptFailedNoticeForLedgerJob(ORIGIN, jobId);
  assert.equal(anyGw.state.notices.length, 1);
  const notice = anyGw.state.notices[0]!.notice;
  const rendered = formatNotice(notice);
  for (const secret of ['topSecretToken12345', 'sk-secretkey987654', 'my_api_secret_99', 'alice:pw123', 'urltok123', '/Users/scott/private/.env', 'C:\\Users\\scott\\key.pem', '\u0007']) {
    assert.ok(!notice.result.includes(secret), `result leaked ${secret}`);
    assert.ok(!rendered.includes(secret), `formatted notice leaked ${secret}`);
    assert.ok(!(notice.error?.message ?? '').includes(secret), `error.message leaked ${secret}`);
  }
  assert.match(notice.result, /<redacted>/);
  assert.match(notice.result, /<path>/);
});

test('S1 + S3: real reconcile() over HTTP settles failed companion task and emits settled attempt-failed notice', async t => {
  let runFinished!: () => void;
  const finished = new Promise<void>(resolve => { runFinished = resolve; });
  class FailingBackend implements A2ABackend {
    async prepare(input: A2APrepareInput): Promise<A2ATarget> {
      return { sessionId: input.sessionId ?? 'sess-fail', cwd: input.cwd ?? '/tmp', agentPreset: input.agentPreset };
    }
    async run(): Promise<A2ARunResult> {
      try {
        return {
          outcome: 'failed',
          text: 'RAW_INTERNAL_TRACE_SHOULD_NOT_APPEAR',
          error: {
            category: 'unknown', message: 'ACP execution failed.', origin: 'a2a', retryable: false, outcomeUnknown: false,
            code: 'ACP_DISPATCH_FAILED', detailCode: 'SESSION_LOST',
          },
        };
      } finally {
        setTimeout(() => runFinished(), 10);
      }
    }
    async close() { return { processReleased: true as const, acp: false }; }
    async status() { return { attached: true, activeTurn: false }; }
  }
  const storeDir = mkdtempSync(join(tmpdir(), 'a2a-s3-server-'));
  let srv!: Awaited<ReturnType<typeof createA2AServer>>;
  const httpServer = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') srv.cardHandler(req, res);
    else void srv.handler(req, res);
  });
  const port = await listenServer(httpServer);
  srv = await createA2AServer({
    backend: new FailingBackend(), token: 'tok-s3', stateDirectory: storeDir, publicUrl: `http://127.0.0.1:${port}`,
  });
  t.after(async () => { await stopServer(httpServer); await srv.close(); rmSync(storeDir, { recursive: true, force: true }); });

  const gwDir = mkdtempSync(join(tmpdir(), 'a2a-s3-gw-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: gwDir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: `http://127.0.0.1:${port}`, token: 'tok-s3' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  });
  t.after(async () => { try { await gateway.close(); } catch { /* closed */ } rmSync(gwDir, { recursive: true, force: true }); });

  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const wf: StepWorkflow = { schemaVersion: 2, steps: [{ id: 's1', title: 'S1', gates: { humanGate: false } }] };
  const plan = prepareStepWorkflow({ stepWorkflow: wf });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host', remote: 'host', cwd: gwDir },
    input: { cwd: gwDir, prompt: 'run s1' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: { ...plan.runtime, cwd: gwDir },
  });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.knownNotSubmitted(prepared.attempt.attemptId, { executionStatus: 'canceled', diagnostic: 'superseded' });
  // First reconcile dispatches the companion task over real HTTP; wait for FailingBackend to finish, then reconcile again
  // so refreshJobs -> update() (deferred by S1 while step=running) -> advanceStepJobs (settles step=blocked & emits).
  await gateway.reconcile();
  await finished;
  await gateway.reconcile();

  const view = ledger.get(ORIGIN, prepared.job.jobId);
  assert.equal(view.executionStatus, 'input_required');
  assert.equal(view.steps?.[0]?.status, 'blocked');
  assert.equal(view.steps?.[0]?.blockedReason, 'session_lost');
  const attemptNotices = anyGw.state.notices.filter(row => row.notice.attemptFailure?.jobId === prepared.job.jobId);
  assert.equal(attemptNotices.length, 1);
  const body = attemptNotices[0]!.notice.result;
  assert.match(body, /jobExecutionStatus=input_required/);
  assert.match(body, /stepStatus=blocked/);
  assert.match(body, /blockedReason=session_lost/);
  assert.match(body, /attemptStatus=failed/);
  assert.match(body, /message=ACP execution failed\./);
  assert.ok(!body.includes('RAW_INTERNAL_TRACE_SHOULD_NOT_APPEAR'));
  assert.ok(!body.includes('jobExecutionStatus=working'));
  assert.ok(!body.includes('stepStatus=running'));
});

test('S3: real reconcile() + convergeZombieUnknownAttempts() emits settled attempt-failed notice with execution_get footer', async t => {
  const { gateway } = gatewayFixture(t);
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const { jobId, attemptId } = seedStepJob(ledger);
  ledger.markDispatching(attemptId);
  ledger.markUnknown(attemptId, 'Routing candidates exhausted (NO_ELIGIBLE_FALLBACK): Bearer secretTok12345678 /Users/scott/cfg.json');

  await gateway.reconcile();

  const view = ledger.get(ORIGIN, jobId);
  assert.equal(view.attempts.find(a => a.attemptId === attemptId)?.executionStatus, 'failed');
  assert.equal(view.executionStatus, 'input_required');
  assert.equal(view.steps?.[0]?.status, 'blocked');
  assert.equal(view.steps?.[0]?.blockedReason, 'session_lost');
  const notices = anyGw.state.notices.filter(row => row.notice.attemptFailure?.jobId === jobId);
  assert.equal(notices.length, 1);
  const rendered = formatNotice(notices[0]!.notice);
  assert.match(rendered, /attemptStatus=failed/);
  assert.match(rendered, /blockedReason=session_lost/);
  assert.ok(rendered.split('\n').includes(`jobId=${jobId}`));
  assert.ok(!rendered.includes('remote_agent_get'));
  assert.ok(!rendered.includes('secretTok12345678'));
  assert.ok(!rendered.includes('/Users/scott/cfg.json'));
});

test('S3 + S5: sendMessage throw during step_recover, step_decide, and rollbackWorkbenchStep emits attempt-failed immediately', async t => {
  const { gateway, dir } = gatewayFixture(t);
  const anyGw = gateway as unknown as GwInternals;
  const ledger = gateway.ledger;
  const wf: StepWorkflow = {
    schemaVersion: 2,
    steps: [
      { id: 's1', title: 'S1', gates: { humanGate: true } },
      { id: 's2', title: 'S2', dependsOn: ['s1'], gates: { humanGate: false } },
    ],
  };
  const plan = prepareStepWorkflow({ stepWorkflow: wf });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host', remote: 'host', cwd: dir },
    input: { cwd: dir, prompt: 'run workflow' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: { ...plan.runtime, cwd: dir },
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  const jobId = prepared.job.jobId;
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.knownNotSubmitted(prepared.attempt.attemptId, { executionStatus: 'failed', diagnostic: 'initial fail' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: 'initial fail' });
  anyGw.state.notices.length = 0;

  // 1) step_recover(retry): remote port 9 refuses connection -> sendMessage throws -> immediate attempt-failed notice without reconcile()
  await gateway.invoke('step_recover', {
    originSessionId: ORIGIN, jobId, stepId: 's1', action: 'retry',
    decidedBy: { kind: 'coach', id: 'coach-1' }, note: 'retry s1',
  });
  assert.equal(anyGw.state.notices.length, 1, 'step_recover immediately emits attempt-failed');
  assert.ok(formatNotice(anyGw.state.notices[0]!.notice).split('\n').includes(`jobId=${jobId}`));

  // 2) Move s1 to awaiting_approval, then step_decide(request_changes) -> sendMessage throws -> immediate notice
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'recover_retry', note: 'reset to running' });
  ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' });
  anyGw.state.notices.length = 0;
  await gateway.invoke('step_decide', {
    originSessionId: ORIGIN, jobId, stepId: 's1', decision: 'request_changes',
    decidedBy: { kind: 'coach', id: 'coach-1' }, note: 'needs rework',
  });
  assert.equal(anyGw.state.notices.length, 1, 'step_decide immediately emits attempt-failed');
  assert.equal(anyGw.state.notices[0]!.notice.attemptFailure?.stepStatus, 'blocked');

  // 3) Approve s1 via takeover_pass, then rollbackWorkbenchStep('s1') -> sendMessage throws -> immediate notice
  ledger.transitionJobStep(ORIGIN, jobId, 's1', {
    type: 'recover_takeover_pass', decidedBy: { kind: 'person', id: 'local-owner', via: 'page' },
    resultRevision: 'r2', resultDigest: 'd2', frozenArtifacts: [{ path: 'a.txt', digest: 'a'.repeat(64) }],
  });
  anyGw.state.notices.length = 0;
  await gateway.rollbackWorkbenchStep(jobId, 's1', { note: 'rollback to s1' }, 'page');
  assert.equal(anyGw.state.notices.length, 1, 'rollbackWorkbenchStep immediately emits attempt-failed');
  assert.equal(anyGw.state.notices[0]!.notice.attemptFailure?.attemptStatus, 'failed');
});

test('S6: first reconcile after upgrade rate-limits historical failed-attempt backfill and labels notices', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-s6-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Phase 1: pre-upgrade gateway persists 4 blocked step jobs with failed current attempts (and no attempt-failed notices).
  const before = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  });
  const seededJobIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { jobId, attemptId } = seedStepJob(before.ledger);
    before.ledger.markDispatching(attemptId);
    before.ledger.knownNotSubmitted(attemptId, { executionStatus: 'failed', diagnostic: `pre-upgrade failure #${i}` });
    before.ledger.transitionJobStep(ORIGIN, jobId, 's1', { type: 'session_lost', role: 'executor', detail: `pre-upgrade failure #${i}` });
    seededJobIds.push(jobId);
  }
  await before.close();

  // Phase 2: upgraded gateway boots from persisted state with backfill rate limit = 2 per reconcile.
  const after = new RemoteAgentGateway({
    stateDirectory: dir, storageBackend: 'json', port: 0, pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-1' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  }, { attemptFailedBackfillLimit: 2 });
  t.after(async () => { try { await after.close(); } catch { /* closed */ } });
  const anyAfter = after as unknown as GwInternals;

  await after.reconcile();
  assert.equal(anyAfter.state.notices.length, 2, 'first reconcile caps historical backfill to 2');
  for (const row of anyAfter.state.notices) {
    assert.equal(row.notice.attemptFailure?.historicalBackfill, true);
    assert.match(row.notice.result, /\[历史未提醒轮次补发\]/);
    assert.match(formatNotice(row.notice), /\[A2A历史执行轮次失败补发\]/);
    assert.match(formatNoticeSummary(row.notice), /历史执行轮次失败（补发）/);
  }

  // Second reconcile drains remaining 2.
  await after.reconcile();
  assert.equal(anyAfter.state.notices.length, 4, 'second reconcile drains remaining 2');
  // Third reconcile is idempotent.
  await after.reconcile();
  assert.equal(anyAfter.state.notices.length, 4, 'third reconcile emits nothing more');
  assert.deepEqual(
    new Set(anyAfter.state.notices.map(row => row.notice.attemptFailure?.jobId)),
    new Set(seededJobIds),
  );
});

test('UNKNOWN_MODEL_OR_GROUP renders readable failure digest, upgrades generic message via validation.code fallback, and preserves Chinese model names', async t => {
  // 1. Direct safeErrorSummary + readableErrorDigest upgrade when code is UNKNOWN_MODEL_OR_GROUP
  const upgraded = safeErrorSummary({
    category: 'unknown',
    code: 'UNKNOWN_MODEL_OR_GROUP',
    message: 'ACP execution failed.',
    retryable: false,
  });
  assert.ok(upgraded);
  assert.equal(upgraded.code, 'UNKNOWN_MODEL_OR_GROUP');
  assert.equal(upgraded.message, 'Unknown model or routing group.');
  assert.equal(
    readableErrorDigest(upgraded),
    '失败摘要：code=UNKNOWN_MODEL_OR_GROUP category=unknown message=Unknown model or routing group.',
  );

  // 2. Gateway resultObservation fallback to result.validation.code for pre-fix remote hosts
  //    (never copies raw status text, still surfaces code + readable static fallback).
  const { gateway } = gatewayFixture(t);
  const legacyRemoteTask = Task.fromJSON({
    id: 'task-legacy-unknown-model',
    contextId: 'ctx-legacy-unknown-model',
    status: {
      state: 'TASK_STATE_FAILED',
      message: { parts: [{ text: 'RAW_LEGACY_STATUS_SHOULD_NOT_LEAK token=secret' }] },
    },
    metadata: {
      '1agents': {
        error: { category: 'unknown', message: 'ACP execution failed.', retryable: false },
        result: { validation: { status: 'failed', code: 'UNKNOWN_MODEL_OR_GROUP' } },
      },
    },
  });
  const legacyObs = (gateway as unknown as {
    resultObservation: (task: Task) => { resultSummary?: string; error?: { code?: string; message?: string } };
  }).resultObservation(legacyRemoteTask);
  assert.equal(legacyObs.error?.code, 'UNKNOWN_MODEL_OR_GROUP');
  assert.equal(legacyObs.error?.message, 'Unknown model or routing group.');
  assert.equal(
    legacyObs.resultSummary,
    '失败摘要：code=UNKNOWN_MODEL_OR_GROUP category=unknown message=Unknown model or routing group.',
  );
  assert.ok(!legacyObs.resultSummary?.includes('RAW_LEGACY_STATUS_SHOULD_NOT_LEAK'));

  // 3. End-to-end A2A server + gateway notice with Chinese model name `免费低能`.
  const dir = mkdtempSync(join(tmpdir(), 'a2a-unicode-model-notice-'));
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const httpServer = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const port = await listenServer(httpServer);
  const url = `http://127.0.0.1:${port}`;
  const backend: A2ABackend = {
    async prepare(input: A2APrepareInput): Promise<A2ATarget> {
      throw Object.assign(
        new Error(`Unknown model or routing group: ${input.provider}/${input.model}. Available: deepseek/deepseek-v4`),
        { code: 'UNKNOWN_MODEL_OR_GROUP' },
      );
    },
    async run(): Promise<A2ARunResult> {
      throw new Error('should not run');
    },
  };
  host = await createA2AServer({
    backend,
    publicUrl: url,
    stateDirectory: join(dir, 'host'),
    token: 'tok-unicode-model',
    defaultAgentPreset: 'standard',
  });
  const e2eGateway = new RemoteAgentGateway({
    stateDirectory: join(dir, 'gw'),
    storageBackend: 'json',
    port: 0,
    pollIntervalMs: 50,
    remotes: { host: { url, token: 'tok-unicode-model' } },
  });
  t.after(async () => {
    try { await e2eGateway.close(); } catch { /* closed */ }
    try { await host.close(); } catch { /* closed */ }
    await stopServer(httpServer);
    rmSync(dir, { recursive: true, force: true });
  });

  const spawned = await e2eGateway.invoke('remote_agent_spawn', {
    remote: 'host',
    originSessionId: ORIGIN,
    cwd: dir,
    prompt: 'hello',
    agentPreset: 'standard',
    provider: 'magpie',
    model: '免费低能',
  }) as { jobId: string; taskId: string };

  const deadline = Date.now() + 5000;
  let execView: {
    executionStatus: string;
    resultSummary?: string;
    error?: { code?: string; message?: string };
    attempts: Array<{ result?: { resultSummary?: string }; error?: { code?: string; message?: string } }>;
  };
  for (;;) {
    execView = await e2eGateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: spawned.jobId }) as typeof execView;
    if (execView.executionStatus === 'failed') break;
    if (Date.now() > deadline) throw new Error('Timed out waiting for UNKNOWN_MODEL_OR_GROUP failure');
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.equal(execView.error?.code, 'UNKNOWN_MODEL_OR_GROUP');
  assert.match(execView.error?.message ?? '', /Unknown model or routing group: magpie\/免费低能/);
  const summary = execView.attempts.at(-1)?.result?.resultSummary ?? execView.resultSummary ?? '';
  assert.match(summary, /^失败摘要：code=UNKNOWN_MODEL_OR_GROUP category=unknown message=Unknown model or routing group: magpie\/免费低能/);
  assert.ok(!summary.includes('ACP execution failed.'));

  const inbox = await e2eGateway.invoke('remote_agent_inbox', { originSessionId: ORIGIN }) as { notices: RemoteAgentNotice[] };
  assert.equal(inbox.notices.length, 1);
  const noticeText = formatNotice(inbox.notices[0]!);
  assert.match(noticeText, /code=UNKNOWN_MODEL_OR_GROUP/);
  assert.match(noticeText, /Unknown model or routing group: magpie\/免费低能/);
  assert.ok(!noticeText.includes('ACP execution failed.'));
});
