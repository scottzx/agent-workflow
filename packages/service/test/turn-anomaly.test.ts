import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { detectStandaloneProviderErrorText } from '../src/execution/turn-anomaly.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';

test('detectStandaloneProviderErrorText classifies standalone error banners and ignores ordinary prose', () => {
  const quota = detectStandaloneProviderErrorText(
    '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase quota.',
  );
  assert.deepEqual(quota, {
    category: 'quota',
    code: 'QUOTA',
    retryable: false,
    message: 'Provider quota exhausted.',
  });

  assert.equal(detectStandaloneProviderErrorText('Error: 429 Too Many Requests')?.category, 'rate_limit');
  assert.equal(detectStandaloneProviderErrorText('Error: 429 Too Many Requests')?.code, 'RATE_LIMIT');
  assert.equal(detectStandaloneProviderErrorText('Error: 429 Too Many Requests')?.retryable, true);

  assert.equal(detectStandaloneProviderErrorText('API Error: Invalid API key')?.category, 'auth');
  assert.equal(detectStandaloneProviderErrorText('API Error: Invalid API key')?.code, 'AUTH');
  assert.equal(detectStandaloneProviderErrorText('API Error: Invalid API key')?.retryable, false);

  assert.equal(detectStandaloneProviderErrorText('Error: ETIMEDOUT')?.category, 'timeout');
  assert.equal(detectStandaloneProviderErrorText('Error: ETIMEDOUT')?.code, 'TIMEOUT');
  assert.equal(detectStandaloneProviderErrorText('Error: ETIMEDOUT')?.retryable, true);
  assert.equal(
    detectStandaloneProviderErrorText('Error: 429 Too Many Requests\nPlease retry in 30s.')?.category,
    'rate_limit',
  );
  assert.equal(detectStandaloneProviderErrorText('Authentication failed: token expired')?.category, 'auth');

  // Negatives: headings, ordinary prose (including short reports starting with error terms), >400 chars, >4 lines.
  assert.equal(detectStandaloneProviderErrorText('# 额度说明\nquota exceeded 已处理'), undefined);
  assert.equal(detectStandaloneProviderErrorText('已完成排查：此前出现的 Third-party quota reached 属于历史日志。'), undefined);
  assert.equal(detectStandaloneProviderErrorText('Quota exceeded was the root cause of yesterday\'s outage.'), undefined);
  assert.equal(detectStandaloneProviderErrorText('Unauthorized access attempts dropped by 80% after the patch.'), undefined);
  assert.equal(detectStandaloneProviderErrorText('Rate limit reached during load test; raised threshold to 500 rps.'), undefined);
  assert.equal(detectStandaloneProviderErrorText('Service unavailable error in staging was caused by DNS misconfiguration.'), undefined);
  assert.equal(detectStandaloneProviderErrorText('Quota exceeded\nwas the root cause of the outage.'), undefined);
  assert.equal(detectStandaloneProviderErrorText(`quota exceeded ${'a'.repeat(400)}`), undefined);
  assert.equal(
    detectStandaloneProviderErrorText('quota exceeded\nline 2\nline 3\nline 4\nline 5'),
    undefined,
  );
});

test('gateway turns a completed standalone quota banner into failed notice while legitimate reports stay completed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-anomaly-gw-'));
  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    storageBackend: 'json',
    port: 0,
    pollIntervalMs: 60000,
    remotes: { host: { url: 'http://127.0.0.1:9', token: 'tok-synthetic' } },
    sessionHosts: { dsh: { kind: 'dsh', url: 'http://127.0.0.1:9' } },
    workbench: { reviewerId: 'local-owner' },
  });
  t.after(async () => {
    try { await gateway.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const internals = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: RemoteAgentNotice }> };
    update: (job: unknown, task: Task) => void;
    resultObservation: (task: Task) => { executionStatus: string; error?: { category: string; code?: string } };
    fanoutSubscribers: (input: Record<string, unknown>) => void;
    emitStepJobTerminalNoticeIfReady: (originSessionId: string, jobId: string) => void;
  };
  const fanouts: Array<Record<string, unknown>> = [];
  const origFanout = internals.fanoutSubscribers.bind(gateway);
  internals.fanoutSubscribers = (input: Record<string, unknown>) => {
    fanouts.push(input);
    return origFanout(input);
  };

  // Case 1: standalone quota banner returned as TASK_STATE_COMPLETED with no artifacts.
  const p1 = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
  });
  gateway.ledger.markDispatching(p1.attempt.attemptId);
  const quotaTask = Task.fromJSON({
    id: 'task-quota',
    contextId: 'ctx-quota',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-25T15:00:00.000Z' },
    artifacts: [{
      artifactId: 'art-1',
      parts: [{ text: '⚠ Third-party quota reached. Please switch to Gemini models or upgrade.' }],
    }],
  });
  const obs1 = internals.resultObservation(quotaTask);
  assert.equal(obs1.executionStatus, 'failed');
  assert.equal(obs1.error?.category, 'quota');
  assert.equal(obs1.error?.code, 'QUOTA');

  const job1 = {
    originSessionId: 'origin-1',
    remote: 'host',
    remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 'task-quota',
    contextId: 'ctx-quota',
    ledgerJobId: p1.job.jobId,
    attemptId: p1.attempt.attemptId,
    cwd: '/synthetic',
    title: 'Quota Banner Task',
    task: Task.toJSON(Task.fromJSON({
      id: 'task-quota',
      contextId: 'ctx-quota',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-25T14:59:59.000Z' },
    })),
  };
  internals.state.jobs.push(job1);
  internals.update(job1, quotaTask);

  assert.equal(gateway.ledger.getAttempt(p1.attempt.attemptId).executionStatus, 'failed');
  const quotaNoticeRecord = internals.state.notices.find(r => r.notice.taskId === 'task-quota');
  assert.ok(quotaNoticeRecord);
  assert.equal(quotaNoticeRecord.notice.state, 'TASK_STATE_FAILED');
  assert.equal(quotaNoticeRecord.notice.error?.category, 'quota');
  const quotaText = formatNotice(quotaNoticeRecord.notice);
  assert.ok(quotaText.startsWith('[A2A任务通知] 任务失败\n'));
  assert.ok(!quotaText.includes('任务已完成'));
  assert.match(quotaText, /errorCategory=quota/);

  // Case 2: legitimate CR report mentioning quota stays completed.
  const p2 = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
  });
  gateway.ledger.markDispatching(p2.attempt.attemptId);
  const reportTask = Task.fromJSON({
    id: 'task-report',
    contextId: 'ctx-report',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-25T15:01:00.000Z' },
    artifacts: [{
      artifactId: 'art-2',
      parts: [{ text: '## VERDICT\nPASS\n已核验 quota 逻辑' }],
    }],
  });
  const obs2 = internals.resultObservation(reportTask);
  assert.equal(obs2.executionStatus, 'completed');
  assert.equal(obs2.error, undefined);

  const job2 = {
    originSessionId: 'origin-1',
    remote: 'host',
    remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 'task-report',
    contextId: 'ctx-report',
    ledgerJobId: p2.job.jobId,
    attemptId: p2.attempt.attemptId,
    cwd: '/synthetic',
    title: 'Legit Report Task',
    task: Task.toJSON(Task.fromJSON({
      id: 'task-report',
      contextId: 'ctx-report',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-25T15:00:59.000Z' },
    })),
  };
  internals.state.jobs.push(job2);
  internals.update(job2, reportTask);

  assert.equal(gateway.ledger.getAttempt(p2.attempt.attemptId).executionStatus, 'completed');
  const reportNoticeRecord = internals.state.notices.find(r => r.notice.taskId === 'task-report');
  assert.ok(reportNoticeRecord);
  assert.equal(reportNoticeRecord.notice.state, 'TASK_STATE_COMPLETED');

  // Subscriber fanout (M2): Case 1 must fan out terminal failed with canonical error & safe summary.
  const quotaFanout = fanouts.find(item => item.jobId === p1.job.jobId && item.event === 'terminal');
  assert.ok(quotaFanout);
  assert.equal(quotaFanout.status, 'failed');
  assert.equal((quotaFanout.error as { category?: string } | undefined)?.category, 'quota');
  assert.ok(!String(quotaFanout.summary ?? '').includes('Third-party'));

  // Case 3: task carrying safe URL artifactLinks stays completed even if its text looks like a banner.
  const p3 = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
  });
  gateway.ledger.markDispatching(p3.attempt.attemptId);
  const linkedTask = Task.fromJSON({
    id: 'task-linked',
    contextId: 'ctx-linked',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-25T15:02:00.000Z' },
    artifacts: [{
      artifactId: 'art-3',
      parts: [
        { text: 'Quota exceeded.' },
        { url: 'https://example.com/report.json', name: 'report.json' },
      ],
    }],
  });
  const obs3 = internals.resultObservation(linkedTask);
  assert.equal(obs3.executionStatus, 'completed');
  assert.equal(obs3.error, undefined);

  // Case 4 (M3): continue round on a terminal step flow with a standalone quota banner emits only
  // a single TASK_STATE_FAILED notice — never a duplicate TASK_STATE_COMPLETED notice — regardless
  // of whether `update()` or `emitStepJobTerminalNoticeIfReady()` runs first.
  const p4 = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
    stepDefinitions: [{ stepId: 's1', title: 'Step 1', gates: { humanGate: false } }],
    stepId: 's1',
    sessionRole: 'executor',
    stepAttemptIndex: 1,
  });
  gateway.ledger.markDispatching(p4.attempt.attemptId);
  gateway.ledger.accept(p4.attempt.attemptId, {
    provider: 'a2a',
    remote: 'host',
    endpoint: 'http://127.0.0.1:9',
    taskId: 'task-s1',
    contextId: 'ctx-s1',
  }, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'ok' });
  gateway.ledger.transitionJobStep('origin-1', p4.job.jobId, 's1', {
    type: 'submit',
    resultRevision: 'rev-s1',
    resultDigest: 'dig-s1',
  });
  const p4Cont = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    jobId: p4.job.jobId,
    targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'follow up' },
    operation: 'continue',
  });
  gateway.ledger.markDispatching(p4Cont.attempt.attemptId);
  const contQuotaTask = Task.fromJSON({
    id: 'task-cont-quota',
    contextId: 'ctx-cont-quota',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-25T15:03:00.000Z' },
    artifacts: [{
      artifactId: 'art-4',
      parts: [{ text: '⚠ Third-party quota reached. Please upgrade.' }],
    }],
  });
  const job4 = {
    originSessionId: 'origin-1',
    remote: 'host',
    remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 'task-cont-quota',
    contextId: 'ctx-cont-quota',
    ledgerJobId: p4.job.jobId,
    attemptId: p4Cont.attempt.attemptId,
    cwd: '/synthetic',
    title: 'Continue Quota Banner Task',
    task: Task.toJSON(Task.fromJSON({
      id: 'task-cont-quota',
      contextId: 'ctx-cont-quota',
      status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-25T15:02:59.000Z' },
    })),
  };
  internals.state.jobs.push(job4);
  internals.update(job4, contQuotaTask);
  internals.emitStepJobTerminalNoticeIfReady('origin-1', p4.job.jobId);
  const contNotices = internals.state.notices.filter(r => r.notice.taskId === 'task-cont-quota');
  assert.equal(contNotices.length, 1);
  assert.equal(contNotices[0].notice.state, 'TASK_STATE_FAILED');
  assert.equal(contNotices[0].notice.error?.category, 'quota');

  // Calling `emitStepJobTerminalNoticeIfReady` first on a terminal raw continue task also yields TASK_STATE_FAILED.
  const p4Cont2 = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    jobId: p4.job.jobId,
    targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'follow up 2' },
    operation: 'continue',
  });
  gateway.ledger.markDispatching(p4Cont2.attempt.attemptId);
  gateway.ledger.accept(p4Cont2.attempt.attemptId, {
    provider: 'a2a',
    remote: 'host',
    endpoint: 'http://127.0.0.1:9',
    taskId: 'task-cont-quota-2',
    contextId: 'ctx-cont-quota-2',
  }, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: '⚠ Third-party quota reached.' });
  const contQuotaTask2 = Task.fromJSON({
    id: 'task-cont-quota-2',
    contextId: 'ctx-cont-quota-2',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-25T15:04:00.000Z' },
    artifacts: [{
      artifactId: 'art-5',
      parts: [{ text: '⚠ Third-party quota reached. Please upgrade.' }],
    }],
  });
  const job5 = {
    originSessionId: 'origin-1',
    remote: 'host',
    remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 'task-cont-quota-2',
    contextId: 'ctx-cont-quota-2',
    ledgerJobId: p4.job.jobId,
    attemptId: p4Cont2.attempt.attemptId,
    cwd: '/synthetic',
    title: 'Continue Quota Banner Task 2',
    task: Task.toJSON(contQuotaTask2),
  };
  internals.state.jobs.push(job5);
  internals.emitStepJobTerminalNoticeIfReady('origin-1', p4.job.jobId);
  const contNotices2 = internals.state.notices.filter(r => r.notice.taskId === 'task-cont-quota-2');
  assert.equal(contNotices2.length, 1);
  assert.equal(contNotices2[0].notice.state, 'TASK_STATE_FAILED');
  assert.equal(contNotices2[0].notice.error?.category, 'quota');
});
