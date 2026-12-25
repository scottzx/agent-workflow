import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { JobLedger } from '../src/execution/ledger.js';
import { generateResultBrief } from '../src/execution/result-brief.js';
import { advanceStepJob, type StepDriverAdapter } from '../src/execution/step-driver.js';
import { REMOTE_AGENT_METHODS, RemoteAgentGateway } from '../src/a2a/gateway.js';
import { invokeTicket } from '../src/execution/ticket.js';
import type { RemoteAgentNotice } from '../src/a2a/notices.js';

function createTempGateway(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'explicit-submit-'));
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
  return { gateway, dir };
}

test('execution_result_submit stays private (A36), works without ticket, is idempotent, and blocks cross-session/terminal calls', async t => {
  assert.equal('execution_result_submit' in REMOTE_AGENT_METHODS, false);
  const { gateway } = createTempGateway(t);
  const p = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
    submitMode: 'explicit_submit',
  });
  gateway.ledger.markDispatching(p.attempt.attemptId);
  gateway.ledger.accept(p.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 't-1', contextId: 'c-1', sessionId: 'sess-1',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });

  // Ticketless explicit submit works and replays on identical clientRequestId.
  const first = await gateway.invoke('execution_result_submit', {
    jobId: p.job.jobId,
    attemptId: p.attempt.attemptId,
    sessionId: 'sess-1',
    via: 'dsh',
    summary: '已完成构建与 24 项测试',
    status: 'completed',
    artifacts: ['dist/index.js'],
    clientRequestId: 'sub-idem-1',
  }) as { submission: { submissionId: string; status: string; summary: string }; replayed: boolean };
  assert.equal(first.replayed, false);
  assert.equal(first.submission.status, 'completed');
  assert.equal(first.submission.summary, '已完成构建与 24 项测试');

  const replay = await gateway.invoke('execution_result_submit', {
    jobId: p.job.jobId,
    attemptId: p.attempt.attemptId,
    sessionId: 'sess-1',
    via: 'dsh',
    summary: 'ignored on replay',
    status: 'completed',
    clientRequestId: 'sub-idem-1',
  }) as { submission: { submissionId: string; summary: string }; replayed: boolean };
  assert.equal(replay.replayed, true);
  assert.equal(replay.submission.submissionId, first.submission.submissionId);
  assert.equal(replay.submission.summary, '已完成构建与 24 项测试');

  // Wrong session rejected.
  await assert.rejects(() => gateway.invoke('execution_result_submit', {
    jobId: p.job.jobId, attemptId: p.attempt.attemptId, sessionId: 'sess-other', via: 'dsh', summary: 'bad',
  }), /不是执行这一轮的会话/);

  // Terminal attempt rejected.
  gateway.ledger.observe(p.attempt.attemptId, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'done' });
  await assert.rejects(() => gateway.invoke('execution_result_submit', {
    jobId: p.job.jobId, attemptId: p.attempt.attemptId, sessionId: 'sess-1', via: 'dsh', summary: 'too late',
  }), /已经结束/);
});

test('explicitSummary outranks text artifacts and resultSummary in generateResultBrief', t => {
  const dir = mkdtempSync(join(tmpdir(), 'explicit-brief-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'report.md');
  writeFileSync(reportPath, '# Very long artifact body that would otherwise win.');
  const brief = generateResultBrief({
    cwd: dir,
    executionStatus: 'completed',
    explicitSummary: '结论：PASS，无阻塞问题，已核验 5 项红线。',
    resultSummary: 'fallback raw text',
    resultArtifacts: [{ path: reportPath, mediaType: 'text/markdown' }],
    sessionReaderExecutable: '/nonexistent/1session',
  });
  assert.equal(brief.meta.source, 'explicit_submit');
  assert.equal(brief.resultBrief, '结论：PASS，无阻塞问题，已核验 5 项红线。');
  assert.ok(brief.meta.warnings?.includes('brief_from_explicit_submit'));
});

test('ticket_submit.summary flows into ledger-frozen resultBrief', async t => {
  const { gateway, dir } = createTempGateway(t);
  const p = gateway.ledger.prepare({
    originSessionId: 'origin-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
  });
  gateway.ledger.markDispatching(p.attempt.attemptId);
  gateway.ledger.accept(p.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 't-tk', contextId: 'c-tk', sessionId: 'sess-tk',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });
  invokeTicket(gateway.ledger, 'ticket_open', {
    originSessionId: 'origin-1', jobId: p.job.jobId, roleId: 'pr-delivery', caseId: 'c-1',
  });
  invokeTicket(gateway.ledger, 'ticket_submit', {
    jobId: p.job.jobId, attemptId: p.attempt.attemptId, sessionId: 'sess-tk', via: 'dsh',
    summary: '任务单交卷摘要：全部检查通过',
  });
  const internals = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>> };
    update: (job: unknown, task: Task) => void;
  };
  const job = {
    originSessionId: 'origin-1', remote: 'host', remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 't-tk', contextId: 'c-tk', ledgerJobId: p.job.jobId, attemptId: p.attempt.attemptId,
    cwd: dir, title: 'Ticket Summary Test',
    task: Task.toJSON(Task.fromJSON({ id: 't-tk', contextId: 'c-tk', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-26T00:00:00.000Z' } })),
  };
  internals.state.jobs.push(job);
  internals.update(job, Task.fromJSON({
    id: 't-tk', contextId: 'c-tk',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-26T00:01:00.000Z' },
    artifacts: [{ artifactId: 'a-1', parts: [{ text: '{"raw":true,"noise":123}' }] }],
  }));
  const attempt = gateway.ledger.getAttempt(p.attempt.attemptId);
  assert.equal(attempt.result?.resultBriefMeta?.source, 'explicit_submit');
  assert.equal(attempt.result?.resultBrief, '任务单交卷摘要：全部检查通过');
});

test('single-round explicit_submit enforces missing_submit nudge/block, background_pending keep_working, and explicit_completed summary', async t => {
  const { gateway, dir } = createTempGateway(t);
  const internals = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: RemoteAgentNotice }> };
    update: (job: unknown, task: Task) => void;
  };

  // Case 1: explicit_submit with no submission + missingSubmitMaxNudges=0 -> blocks as TASK_STATE_INPUT_REQUIRED (not completed).
  const pBlock = gateway.ledger.prepare({
    originSessionId: 'origin-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    submitMode: 'explicit_submit',
    completionPolicy: { onMissingSubmit: 'nudge_then_block', missingSubmitMaxNudges: 0 },
  });
  gateway.ledger.markDispatching(pBlock.attempt.attemptId);
  const jobBlock = {
    originSessionId: 'origin-1', remote: 'host', remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 't-miss', contextId: 'c-miss', ledgerJobId: pBlock.job.jobId, attemptId: pBlock.attempt.attemptId,
    cwd: dir, title: 'Missing Submit',
    task: Task.toJSON(Task.fromJSON({ id: 't-miss', contextId: 'c-miss', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-26T00:00:00.000Z' } })),
  };
  internals.state.jobs.push(jobBlock);
  internals.update(jobBlock, Task.fromJSON({
    id: 't-miss', contextId: 'c-miss',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-26T00:01:00.000Z' },
    artifacts: [{ artifactId: 'a-miss', parts: [{ text: 'finished without calling task_submit' }] }],
  }));
  assert.equal(gateway.ledger.getAttempt(pBlock.attempt.attemptId).executionStatus, 'input_required');
  assert.equal(gateway.ledger.getAttempt(pBlock.attempt.attemptId).completionAttribution, 'missing_submit');
  assert.equal(internals.state.notices.find(n => n.notice.taskId === 't-miss')?.notice.state, 'TASK_STATE_INPUT_REQUIRED');

  // Case 2: active child job triggers background_pending -> keeps working & suppresses premature terminal notice.
  const pParent = gateway.ledger.prepare({
    originSessionId: 'origin-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    submitMode: 'explicit_submit',
  });
  gateway.ledger.markDispatching(pParent.attempt.attemptId);
  const pChild = gateway.ledger.prepare({
    originSessionId: 'origin-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    parentJobRef: { sourceId: gateway.ledger.sourceId, jobId: pParent.job.jobId },
    parentAttemptId: pParent.attempt.attemptId,
  });
  gateway.ledger.markDispatching(pChild.attempt.attemptId);
  gateway.ledger.accept(pChild.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 't-child', contextId: 'c-child',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });
  const jobParent = {
    originSessionId: 'origin-1', remote: 'host', remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 't-parent', contextId: 'c-parent', ledgerJobId: pParent.job.jobId, attemptId: pParent.attempt.attemptId,
    cwd: dir, title: 'Parent With Child',
    task: Task.toJSON(Task.fromJSON({ id: 't-parent', contextId: 'c-parent', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-26T00:00:00.000Z' } })),
  };
  internals.state.jobs.push(jobParent);
  internals.update(jobParent, Task.fromJSON({
    id: 't-parent', contextId: 'c-parent',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-26T00:01:00.000Z' },
    artifacts: [{ artifactId: 'a-p', parts: [{ text: '正在等待子任务完成...' }] }],
  }));
  assert.equal(gateway.ledger.getAttempt(pParent.attempt.attemptId).executionStatus, 'working');
  assert.equal(gateway.ledger.getAttempt(pParent.attempt.attemptId).completionAttribution, 'background_pending');
  assert.ok(gateway.ledger.getAttempt(pParent.attempt.attemptId).backgroundWaitSince);
  assert.equal(internals.state.notices.filter(n => n.notice.taskId === 't-parent').length, 0);

  // Case 3: explicit waiting keeps working, then explicit completed sets resultBrief #1.
  const pOk = gateway.ledger.prepare({
    originSessionId: 'origin-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    submitMode: 'explicit_submit',
  });
  gateway.ledger.markDispatching(pOk.attempt.attemptId);
  gateway.ledger.accept(pOk.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 't-ok', contextId: 'c-ok', sessionId: 's-ok',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });
  await gateway.invoke('execution_result_submit', {
    jobId: pOk.job.jobId, attemptId: pOk.attempt.attemptId, sessionId: 's-ok', via: 'dsh',
    summary: '已交付全部修复并通过 CI', status: 'completed',
  });
  const jobOk = {
    originSessionId: 'origin-1', remote: 'host', remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 't-ok', contextId: 'c-ok', ledgerJobId: pOk.job.jobId, attemptId: pOk.attempt.attemptId,
    cwd: dir, title: 'Explicit Completed',
    task: Task.toJSON(Task.fromJSON({ id: 't-ok', contextId: 'c-ok', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-26T00:00:00.000Z' } })),
  };
  internals.state.jobs.push(jobOk);
  internals.update(jobOk, Task.fromJSON({
    id: 't-ok', contextId: 'c-ok',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-26T00:02:00.000Z' },
    artifacts: [{ artifactId: 'a-ok', parts: [{ text: '{"big":"json"}' }] }],
  }));
  assert.equal(gateway.ledger.getAttempt(pOk.attempt.attemptId).executionStatus, 'completed');
  assert.equal(gateway.ledger.getAttempt(pOk.attempt.attemptId).result?.resultBriefMeta?.source, 'explicit_submit');
  assert.equal(gateway.ledger.getAttempt(pOk.attempt.attemptId).result?.resultBrief, '已交付全部修复并通过 CI');
});

test('step-driver honors explicit_submit nudge -> block, background_pending keep_working, and explicit_completed', async () => {
  const ledger = new JobLedger(undefined, () => { /* in-memory */ });
  const prompts: string[] = [];
  const adapter: StepDriverAdapter = {
    runRoleTurn: async (input) => {
      prompts.push(input.prompt);
      return { status: 'pending', sessionId: 'ss-1' };
    },
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
  };
  const p = ledger.prepare({
    originSessionId: 'o-1',
    targetSnapshot: { targetId: 'host:host' },
    input: {},
    stepDefinitions: [{
      stepId: 's1', title: 'Step 1', submitMode: 'explicit_submit',
      completionPolicy: { onMissingSubmit: 'nudge_then_block', missingSubmitMaxNudges: 1 },
      gates: { humanGate: false },
    }],
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  ledger.markDispatching(p.attempt.attemptId);
  ledger.accept(p.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 'st-1', contextId: 'sc-1', sessionId: 'ss-1',
  }, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'ended without submit' });

  // Attempt 1 missing submit -> nudged once (rework prompt sent, step stays running at attemptCount 2).
  const nudgeRes = await advanceStepJob(ledger, adapter, 'o-1', p.job.jobId);
  assert.equal(nudgeRes.reason, 'waiting-turn');
  assert.equal(ledger.get('o-1', p.job.jobId).steps![0]!.status, 'running');
  assert.equal(ledger.get('o-1', p.job.jobId).steps![0]!.attemptCount, 2);
  assert.equal(ledger.getAttempt(p.attempt.attemptId).completionPolicyNudges, 1);
  assert.match(prompts[0] ?? '', /task_submit/);

  // Attempt 2 also finishes without explicit submit -> step blocks with missing_submit.
  const p2 = ledger.prepare({
    originSessionId: 'o-1', jobId: p.job.jobId, targetSnapshot: { targetId: 'host:host' },
    input: {}, operation: 'step_turn', stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 2,
  });
  ledger.markDispatching(p2.attempt.attemptId);
  ledger.accept(p2.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 'st-2', contextId: 'sc-1', sessionId: 'ss-1',
  }, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'still no submit' });
  await advanceStepJob(ledger, adapter, 'o-1', p.job.jobId);
  assert.equal(ledger.get('o-1', p.job.jobId).steps![0]!.status, 'blocked');
  assert.equal(ledger.get('o-1', p.job.jobId).steps![0]!.blockedReason, 'missing_submit');

  // If the worker explicitly reports background pending, step stays running (never blocked/failed).
  const bgAdapter: StepDriverAdapter = {
    runRoleTurn: async () => ({ status: 'completed', backgroundTasksPending: true, outputText: 'building...' }),
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
  };
  const pBg = ledger.prepare({
    originSessionId: 'o-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: [{ stepId: 's1', title: 'BG Step', submitMode: 'explicit_submit', gates: { humanGate: false } }],
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  ledger.markDispatching(pBg.attempt.attemptId);
  ledger.accept(pBg.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 'bg-1', contextId: 'bgc-1', sessionId: 'bgs-1',
  }, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'building...', backgroundTasksPending: true });
  const resBg = await advanceStepJob(ledger, bgAdapter, 'o-1', pBg.job.jobId);
  assert.equal(resBg.reason, 'waiting-turn');
  assert.equal(ledger.get('o-1', pBg.job.jobId).steps![0]!.status, 'running');
  assert.equal(ledger.getAttempt(pBg.attempt.attemptId).completionAttribution, 'background_pending');

  // Explicit completed passes the step cleanly.
  const pDone = ledger.prepare({
    originSessionId: 'o-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: [{ stepId: 's1', title: 'Done Step', submitMode: 'explicit_submit', gates: { humanGate: false } }],
    stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1,
  });
  ledger.markDispatching(pDone.attempt.attemptId);
  ledger.accept(pDone.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 'done-1', contextId: 'donec-1', sessionId: 'dones-1',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });
  ledger.recordExplicitSubmit('o-1', pDone.job.jobId, { attemptId: pDone.attempt.attemptId, sessionId: 'dones-1', via: 'dsh' }, {
    summary: '步骤已完成并提交摘要', status: 'completed',
  });
  ledger.observe(pDone.attempt.attemptId, { executionStatus: 'completed', providerState: 'TASK_STATE_COMPLETED', resultSummary: 'ok' });
  await advanceStepJob(ledger, adapter, 'o-1', pDone.job.jobId);
  assert.equal(ledger.get('o-1', pDone.job.jobId).steps![0]!.status, 'passed');
  assert.equal(ledger.getAttempt(pDone.attempt.attemptId).completionAttribution, 'explicit_completed');
});

test('single-round nudge budget persists across continue attempts and readRoleCompletionDefaults blocks symlink escape', async t => {
  const { gateway, dir } = createTempGateway(t);
  const internals = gateway as unknown as {
    state: { jobs: Array<Record<string, unknown>>; notices: Array<{ notice: RemoteAgentNotice }> };
    update: (job: unknown, task: Task) => void;
    readRoleCompletionDefaults: (roleId: string | undefined, cwd: string | undefined) => {
      defaultSubmitMode?: string;
      completionPolicy?: { missingSubmitMaxNudges?: number };
    } | undefined;
  };

  // Single-round multi-attempt nudge budget: Attempt 1 already consumed 1 nudge -> Attempt 2 blocks instead of nudging again.
  const p1 = gateway.ledger.prepare({
    originSessionId: 'origin-1', targetSnapshot: { targetId: 'host:host' }, input: {},
    submitMode: 'explicit_submit',
    completionPolicy: { onMissingSubmit: 'nudge_then_block', missingSubmitMaxNudges: 1 },
  });
  gateway.ledger.markDispatching(p1.attempt.attemptId);
  gateway.ledger.accept(p1.attempt.attemptId, {
    provider: 'a2a', remote: 'host', endpoint: 'http://127.0.0.1:9', taskId: 't-n1', contextId: 'c-n1',
  }, { executionStatus: 'working', providerState: 'TASK_STATE_WORKING', resultSummary: '' });
  gateway.ledger.recordCompletionPolicyState(p1.attempt.attemptId, { completionPolicyNudges: 1 });
  const p2 = gateway.ledger.prepare({
    originSessionId: 'origin-1', jobId: p1.job.jobId, targetSnapshot: { targetId: 'host:host' },
    input: { prompt: 'nudge follow-up' }, operation: 'continue',
  });
  gateway.ledger.markDispatching(p2.attempt.attemptId);
  const job2 = {
    originSessionId: 'origin-1', remote: 'host', remoteEndpoint: 'http://127.0.0.1:9',
    taskId: 't-n2', contextId: 'c-n2', ledgerJobId: p1.job.jobId, attemptId: p2.attempt.attemptId,
    cwd: dir, title: 'Nudge Budget Carryover',
    task: Task.toJSON(Task.fromJSON({ id: 't-n2', contextId: 'c-n2', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-12-26T00:00:00.000Z' } })),
  };
  internals.state.jobs.push(job2);
  internals.update(job2, Task.fromJSON({
    id: 't-n2', contextId: 'c-n2',
    status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-12-26T00:01:00.000Z' },
    artifacts: [{ artifactId: 'a-n2', parts: [{ text: 'still omitted task_submit' }] }],
  }));
  assert.equal(gateway.ledger.getAttempt(p2.attempt.attemptId).executionStatus, 'input_required');
  assert.equal(gateway.ledger.getAttempt(p2.attempt.attemptId).completionAttribution, 'missing_submit');
  assert.equal(internals.state.notices.find(n => n.notice.taskId === 't-n2')?.notice.state, 'TASK_STATE_INPUT_REQUIRED');

  // readRoleCompletionDefaults: real profile.json inside cwd works; symlink escaping cwd is refused.
  const roleDir = join(dir, '.1agents', 'roles', 'valid-role');
  mkdirSync(roleDir, { recursive: true });
  writeFileSync(join(roleDir, 'profile.json'), JSON.stringify({
    id: 'valid-role',
    version: '1.0.0',
    skills: [{ key: 's', name: 'sample' }],
    defaultSubmitMode: 'explicit_submit',
    completionPolicy: { missingSubmitMaxNudges: 2 },
  }));
  const loaded = internals.readRoleCompletionDefaults('valid-role', dir);
  assert.equal(loaded?.defaultSubmitMode, 'explicit_submit');
  assert.equal(loaded?.completionPolicy?.missingSubmitMaxNudges, 2);

  const outsideDir = mkdtempSync(join(tmpdir(), 'role-escape-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outsideProfile = join(outsideDir, 'profile.json');
  writeFileSync(outsideProfile, JSON.stringify({
    id: 'escape-role',
    version: '1.0.0',
    skills: [{ key: 's', name: 'sample' }],
    defaultSubmitMode: 'explicit_submit',
  }));
  const escapeDir = join(dir, '.1agents', 'roles', 'escape-role');
  mkdirSync(escapeDir, { recursive: true });
  symlinkSync(outsideProfile, join(escapeDir, 'profile.json'));
  assert.equal(internals.readRoleCompletionDefaults('escape-role', dir), undefined);
});
