/**
 * Regression coverage for the memory/写盘 slim-down PR:
 *  ① `ledger.observe()` writes nothing when the observed facts did not change.
 *  ② a failing / no-progress non-terminal job backs off exponentially in memory.
 *  ③ `findArchivedJob()` re-parses the archive only when its file identity (mtime+size) changes.
 *  ④ ledger cold archiving keeps `requests` replayable and serves archived records read-only.
 *  ⑤ `processRequests` / `executionNotices` with a finished lifecycle are archived.
 *  ⑥ an admitted session delivery drops its body but keeps `textSha256` for idempotency.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Task } from '@a2a-js/sdk';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { SessionDelivery } from '../src/a2a/session-delivery.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';

const iso = (ms: number) => new Date(ms).toISOString();
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const target = { targetId: 'target-1', provider: 'a2a', remote: 'local' };
const input = { originSessionId: 'root', targetSnapshot: target, input: { prompt: 'work' } };

// ① ---------------------------------------------------------------------------------------------------
test('observe(): an unchanged observation performs zero durable writes', () => {
  let saves = 0;
  const ledger = new JobLedger(undefined, () => { saves++; });
  const prepared = ledger.prepare(input);
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 'run-1' }, { executionStatus: 'working', phase: 'running' });
  const baseline = saves;
  // Same facts twice: no state transition, so neither clone nor atomic write should happen.
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'working', phase: 'running' });
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'working', phase: 'running' });
  assert.equal(saves, baseline, 'unchanged observations must not persist');
  // checkedAt is still advanced in memory for freshness.
  assert.ok(ledger.getAttempt(prepared.attempt.attemptId).checkedAt);
  // A real transition does persist.
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed' });
  assert.equal(saves, baseline + 1, 'a real status transition persists exactly once');
});

// ② ---------------------------------------------------------------------------------------------------
test('a failing non-terminal job backs off exponentially in memory and resets on progress', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-backoff-'));
  let clock = Date.now();
  const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 1000, refreshMaxBackoffMs: 8000 }, { now: () => clock });
  try {
    const internals = gateway as any;
    clearInterval(internals.timer);
    await new Promise(resolve => setTimeout(resolve, 20)); // let the constructor's initial empty reconcile settle
    let polls = 0;
    internals.refresh = async () => { polls++; return 'failed'; };
    internals.refreshBackoff.clear();
    const job = { remote: 'r', originSessionId: 'origin', taskId: 't-backoff', contextId: 'c', cwd: '/w',
      task: { id: 't-backoff', status: { state: 'TASK_STATE_WORKING' } }, checkedAt: iso(clock) };

    await internals.refreshWithBackoff(job);              // failures=1 → wait 1000ms
    assert.equal(polls, 1);
    await internals.refreshWithBackoff(job);              // not due yet
    assert.equal(polls, 1);
    clock += 1000; await internals.refreshWithBackoff(job); // failures=2 → wait 2000ms
    assert.equal(polls, 2);
    clock += 1000; await internals.refreshWithBackoff(job); // not due yet
    assert.equal(polls, 2);
    clock += 1000; await internals.refreshWithBackoff(job); // failures=3 → wait 4000ms
    assert.equal(polls, 3);
    clock += 3000; await internals.refreshWithBackoff(job); // not due yet
    assert.equal(polls, 3);
    clock += 1000; await internals.refreshWithBackoff(job); // failures=4 → capped wait 8000ms
    assert.equal(polls, 4);
    const waited = internals.refreshBackoff.get('r:t-backoff') as { nextAt: number };
    assert.equal(waited.nextAt, clock + 8000, 'backoff caps at refreshMaxBackoffMs');

    // Progress clears the backoff immediately (wait until the capped delay has elapsed).
    clock += 8000;
    internals.refresh = async () => { polls++; return 'progress'; };
    await internals.refreshWithBackoff(job);
    assert.equal(internals.refreshBackoff.has('r:t-backoff'), false);

    // An explicit read resets it too.
    internals.refresh = async () => { polls++; return 'failed'; };
    await internals.refreshWithBackoff(job);
    assert.ok(internals.refreshBackoff.has('r:t-backoff'));
    internals.resetRefreshBackoff(job);
    assert.equal(internals.refreshBackoff.has('r:t-backoff'), false);
  } finally {
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ③ ---------------------------------------------------------------------------------------------------
test('findArchivedJob(): archive parse is cached by mtime+size and refreshed on rewrite', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-archive-cache-'));
  try {
    const now = Date.now(), old = iso(now - 10 * 24 * 3600 * 1000), stateFile = path.join(dir, 'gateway.json');
    const archiveFile = path.join(dir, 'gateway-archive.json');
    writeFileSync(stateFile, JSON.stringify({
      version: 2, notices: [], jobs: [{ remote: 'test-remote', originSessionId: 'sess-old', taskId: 'task-old', contextId: 'ctx-old',
        cwd: '/workspace', task: { id: 'task-old', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: old, closedAt: old }],
    }), 'utf8');
    const params = { remote: 'test-remote', taskId: 'task-old', originSessionId: 'sess-old' };
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } }, coldRetentionDays: 7 }, { now: () => now });
    try {
      const internals = gateway as any;
      assert.ok(existsSync(archiveFile));
      const first = await gateway.invoke('remote_agent_get', params) as any;
      assert.equal(first.taskId, 'task-old');
      const cached = internals.archiveCache;
      assert.ok(cached, 'first read caches the parsed archive');

      // A second lookup reuses the cached object instead of re-parsing the file.
      const hit = await gateway.invoke('remote_agent_get', params) as any;
      assert.equal(hit.taskId, 'task-old');
      assert.equal(internals.archiveCache, cached, 'a hit reuses the cached object rather than re-parsing');

      // An external rewrite with a new file identity invalidates the cache: the stale job is gone once the
      // file no longer holds it.
      const stat = statSync(archiveFile);
      const replacement = { version: 1, jobs: [], notices: [], cancellations: {}, pptRuns: {}, reportRuns: {}, archivedAt: iso(now) };
      writeFileSync(archiveFile, JSON.stringify(replacement));
      utimesSync(archiveFile, new Date(stat.mtimeMs + 60_000), new Date(stat.mtimeMs + 60_000));
      await assert.rejects(gateway.invoke('remote_agent_get', params), /not found/i);
      assert.notEqual(internals.archiveCache, cached, 'a changed file identity invalidates the cache');

      // writeArchive keeps the cache coherent with what it just wrote.
      const newJob = { remote: 'test-remote', originSessionId: 'sess-new', taskId: 'task-new', contextId: 'ctx-new', cwd: '/w',
        task: { id: 'task-new', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: old, closedAt: old };
      internals.writeArchive({ jobs: [newJob], notices: [], cancellations: {}, pptRuns: {}, reportRuns: {} });
      assert.ok(internals.archiveCache.data.jobs.some((job: any) => job.taskId === 'task-new'));
      const latest = await gateway.invoke('remote_agent_get', { remote: 'test-remote', taskId: 'task-new', originSessionId: 'sess-new' }) as any;
      assert.equal(latest.taskId, 'task-new');
    } finally {
      await gateway.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ④ ---------------------------------------------------------------------------------------------------
test('ledger archiveCold(): a request key no longer pins its terminal job hot, and rides into the archive', async () => {
  // Pure ledger: a request-referenced terminal job is now eligible to go cold WITH its request key.
  const ledger = new JobLedger(undefined, () => {});
  const withRequest = ledger.prepare({ ...input, clientRequestId: 'keep-ref' });
  ledger.markDispatching(withRequest.attempt.attemptId);
  ledger.accept(withRequest.attempt.attemptId, { taskId: 'run-a' }, { executionStatus: 'completed', resultSummary: 'kept' });
  const withoutRequest = ledger.prepare({ ...input });
  ledger.markDispatching(withoutRequest.attempt.attemptId);
  ledger.accept(withoutRequest.attempt.attemptId, { taskId: 'run-b' }, { executionStatus: 'completed', resultSummary: 'cold' });
  const future = iso(Date.now() + 10 * 365 * 24 * 3600 * 1000);
  // Two-phase archiving: plan then commit. The plan is pure (no mutation), so the caller can write the
  // archive first and only then drop the hot copies.
  const plan = ledger.planColdArchive(future, {});
  assert.ok(plan.jobIds.includes(withoutRequest.job.jobId), 'an unreferenced terminal job is planned cold');
  assert.ok(plan.jobIds.includes(withRequest.job.jobId), 'a request-referenced terminal job is no longer pinned hot');
  assert.ok(Object.keys(plan.requests).length >= 1, 'the cold job carries its request record into the archive payload');
  ledger.commitColdArchive(plan.jobIds);
  assert.deepEqual(ledger.snapshot().requests, {}, 'request keys move cold with their job');
  assert.throws(() => ledger.get('root', withRequest.job.jobId), /not found/, 'archived job is gone from hot state');
  // Replay is still idempotent from cold storage (request + job + attempt served by the archive).
  const cold = new JobLedger(ledger.snapshot(), () => {});
  cold.setArchivedLedgerSource(() => ({ jobs: plan.jobs, attempts: plan.attempts, events: plan.events, requests: plan.requests }));
  const replay = cold.replay({ ...input, clientRequestId: 'keep-ref' });
  assert.equal(replay?.idempotent, true);
  assert.equal(replay?.job.jobId, withRequest.job.jobId);
  assert.equal(replay?.attempt.attemptId, withRequest.attempt.attemptId);
  // Querying an archived job by id still works (served read-only from the archive).
  assert.equal(cold.get('root', withoutRequest.job.jobId).jobId, withoutRequest.job.jobId);

  // Gateway: a cold terminal ledger job is served back by execution_get through the archive.
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-ledger-archive-'));
  try {
    const now = Date.now(), old = iso(now - 10 * 24 * 3600 * 1000), stateFile = path.join(dir, 'gateway.json');
    const ledgerState: LedgerState = {
      version: 1, sourceId: 'src-x',
      jobs: { 'job-old': { sourceId: 'src-x', jobId: 'job-old', originSessionId: 'sess-old', accessScopeRef: 'sess-old', originKind: 'session',
        originRef: 'sess-old', targetId: 'target-1', currentAttemptId: 'att-old', executionStatus: 'completed', inFlightAttemptIds: [],
        unresolvedAttemptIds: [], jobVersion: 1, createdAt: old, updatedAt: old, provenance: 'native' } },
      attempts: { 'att-old': { attemptId: 'att-old', jobId: 'job-old', operation: 'submit', requestDigest: '', targetId: 'target-1',
        provider: 'a2a', targetSnapshot: { targetId: 'target-1' }, input: {}, submissionStatus: 'accepted', executionStatus: 'completed',
        stale: false, createdAt: old, updatedAt: old,
        result: { attemptId: 'att-old', resultSummary: 'archived-done', artifactLinks: [], resultAvailable: true, observedAt: old,
          resultDigest: 'd'.repeat(64), resultRevision: 'result-1' } } },
      requests: {}, events: [{ eventId: 'ev-old', sourceId: 'src-x', sequence: 1, jobId: 'job-old', jobVersion: 1, type: 'job.created', observedAt: old }],
      nextSequence: 2, acceptances: {}, tickets: {}, handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [],
    };
    writeFileSync(stateFile, JSON.stringify({ version: 2, jobs: [], notices: [], ledger: ledgerState }), 'utf8');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, coldRetentionDays: 7 }, { now: () => now });
    try {
      const archive = JSON.parse(readFileSync(path.join(dir, 'gateway-archive.json'), 'utf8'));
      assert.ok(archive.ledgerJobs && archive.ledgerJobs['job-old'], 'cold ledger job written to the archive file');
      assert.ok(archive.ledgerAttempts && archive.ledgerAttempts['att-old'], 'cold attempt written to the archive file');
      assert.ok(archive.ledgerEvents.some((event: any) => event.eventId === 'ev-old'));
      assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).ledger.jobs['job-old'], undefined, 'hot gateway.json no longer carries the cold job');
      const view = await gateway.invoke('execution_get', { originSessionId: 'sess-old', jobId: 'job-old' }) as any;
      assert.equal(view.jobId, 'job-old');
      assert.equal(view.resultSummary, 'archived-done', 'execution_get reads the archived result through');
      assert.equal(view.executionStatus, 'completed');
    } finally {
      await gateway.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ⑤ ---------------------------------------------------------------------------------------------------
test('archiveColdState(): finished process requests and processed execution notices are archived', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-cold-req-'));
  try {
    const now = Date.now(), old = iso(now - 10 * 24 * 3600 * 1000), recent = iso(now - 60 * 1000);
    const stateFile = path.join(dir, 'gateway.json');
    const oldRequest = { requestId: 'prc-old', jobId: 'job-old', attemptId: 'att-old', sessionId: 'sess-old', kind: 'question',
      questions: [{ id: 'q1', question: 'Proceed?' }], status: 'answered', createdAt: old, deadlineAt: old, updatedAt: old,
      answer: { clientRequestId: 'ans-1', outcome: 'accepted', answers: { q1: 'yes' }, at: old } };
    const pendingRequest = { requestId: 'prc-new', jobId: 'job-new', attemptId: 'att-new', sessionId: 'sess-new', kind: 'permission',
      toolTitle: 'Bash', status: 'pending', createdAt: recent, deadlineAt: iso(now + 3600 * 1000), updatedAt: recent };
    const oldNotice = { noticeId: 'en-old', messageId: 'execution-notice:en-old', originSessionId: 'sess-old', jobId: 'job-old', attemptId: 'att-old',
      executionStatus: 'completed', resultSummary: 'done', artifactLinks: [], createdAt: old, processedAt: old, text: 'old' };
    const liveNotice = { noticeId: 'en-new', messageId: 'execution-notice:en-new', originSessionId: 'sess-new', jobId: 'job-new', attemptId: 'att-new',
      executionStatus: 'completed', resultSummary: 'new', artifactLinks: [], createdAt: recent, text: 'new' };
    writeFileSync(stateFile, JSON.stringify({ version: 2, jobs: [], notices: [],
      processRequests: [oldRequest, pendingRequest], executionNotices: [oldNotice, liveNotice] }), 'utf8');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, coldRetentionDays: 7 }, { now: () => now });
    try {
      const archive = JSON.parse(readFileSync(path.join(dir, 'gateway-archive.json'), 'utf8'));
      assert.ok(archive.processRequests.some((item: any) => item.requestId === 'prc-old'), 'finished request archived');
      assert.ok(!archive.processRequests.some((item: any) => item.requestId === 'prc-new'), 'pending request never archived');
      assert.ok(archive.executionNotices.some((item: any) => item.noticeId === 'en-old'), 'processed notice archived');
      assert.ok(!archive.executionNotices.some((item: any) => item.noticeId === 'en-new'), 'unprocessed notice never archived');
      const active = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.ok(active.processRequests.some((item: any) => item.requestId === 'prc-new'));
      assert.ok(!active.processRequests.some((item: any) => item.requestId === 'prc-old'));
      assert.ok(active.executionNotices.some((item: any) => item.noticeId === 'en-new'));
      assert.ok(!active.executionNotices.some((item: any) => item.noticeId === 'en-old'));
    } finally {
      await gateway.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ⑥ ---------------------------------------------------------------------------------------------------
test('session delivery: an admitted delivery drops its body but keeps textSha256 for idempotency', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'a2a-slim-delivery-'));
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }) };
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());

  const body = 'a large body that is no longer needed once the host has it '.repeat(20);
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess-parent' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'msg-body', text: body });
  for (let i = 0; i < 200 && sessions.get({ originSessionId: 'parent', messageId: 'msg-body' }).status !== 'accepted'; i++) {
    await sessions.reconcile();
    if (sessions.get({ originSessionId: 'parent', messageId: 'msg-body' }).status === 'accepted') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const receipt = sessions.get({ originSessionId: 'parent', messageId: 'msg-body' });
  assert.equal(receipt.status, 'accepted');
  // The public receipt never carried the body or its digest; keep it that way.
  assert.equal('text' in receipt, false);
  assert.equal('textSha256' in receipt, false);
  const stored = JSON.parse(readFileSync(path.join(root, 'session-delivery.json'), 'utf8'));
  const owner = stored.deliveries.find((item: any) => item.messageId === 'msg-body');
  assert.equal(owner.text, '', 'admitted delivery body is cleared to empty');
  assert.equal(owner.textSha256, sha256(body), 'the 64-byte digest stands in for the body');

  // Same messageId + same body is still idempotent (compared via the digest).
  const repeated = sessions.enqueue({ originSessionId: 'parent', messageId: 'msg-body', text: body });
  assert.equal(repeated.status, 'accepted');
  // Same messageId + different body is still refused.
  assert.throws(() => sessions.enqueue({ originSessionId: 'parent', messageId: 'msg-body', text: 'different body' }), /different content/);

  // Subscriber/target deliveries follow the same rule.
  sessions.enqueueTarget({ targetKey: 'sub:1', host: 'dsh', sessionId: 'sess-target', messageId: 'msg-target', text: body });
  for (let i = 0; i < 200 && sessions.getTarget({ targetKey: 'sub:1', messageId: 'msg-target' }).status !== 'accepted'; i++) {
    await sessions.reconcile();
    if (sessions.getTarget({ targetKey: 'sub:1', messageId: 'msg-target' }).status === 'accepted') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const targetStored = JSON.parse(readFileSync(path.join(root, 'session-delivery.json'), 'utf8'));
  const target = targetStored.targetDeliveries.find((item: any) => item.messageId === 'msg-target');
  assert.equal(target.text, '');
  assert.equal(target.textSha256, sha256(body));
  assert.throws(() => sessions.enqueueTarget({ targetKey: 'sub:1', host: 'dsh', sessionId: 'sess-target', messageId: 'msg-target', text: 'other body' }), /different content/);
});

// A minimal, old, terminal ledger job/attempt pair reused by the M1/M2 gateway tests.
function terminalLedgerState(sourceId: string): LedgerState {
  const old = iso(Date.now() - 10 * 24 * 3600 * 1000);
  return {
    version: 1, sourceId,
    jobs: { 'job-old': { sourceId, jobId: 'job-old', originSessionId: 'sess-old', accessScopeRef: 'sess-old', originKind: 'session',
      originRef: 'sess-old', targetId: 'target-1', currentAttemptId: 'att-old', executionStatus: 'completed', inFlightAttemptIds: [],
      unresolvedAttemptIds: [], jobVersion: 1, createdAt: old, updatedAt: old, provenance: 'native' } },
    attempts: { 'att-old': { attemptId: 'att-old', jobId: 'job-old', operation: 'submit', requestDigest: '', targetId: 'target-1',
      provider: 'a2a', targetSnapshot: { targetId: 'target-1' }, input: {}, submissionStatus: 'accepted', executionStatus: 'completed',
      stale: false, createdAt: old, updatedAt: old,
      result: { attemptId: 'att-old', resultSummary: 'archived-done', artifactLinks: [], resultAvailable: true, observedAt: old,
        resultDigest: 'e'.repeat(64), resultRevision: 'result-1' } } },
    requests: {}, events: [{ eventId: 'ev-old', sourceId, sequence: 1, jobId: 'job-old', jobVersion: 1, type: 'job.created', observedAt: old }],
    nextSequence: 2, acceptances: {}, tickets: {}, handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [],
  };
}
function terminalGatewayJob() {
  const old = iso(Date.now() - 10 * 24 * 3600 * 1000);
  return { remote: 'test-remote', originSessionId: 'sess-old', taskId: 'task-old', contextId: 'ctx-old', cwd: '/workspace',
    ledgerJobId: 'job-old', attemptId: 'att-old',
    task: { id: 'task-old', contextId: 'ctx-old', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: old, closedAt: old };
}

// ⑦ (M1) ---------------------------------------------------------------------------------------------------
test('M1: a corrupt archive fails cold archiving closed, keeping every hot ledger and gateway.json record', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-archive-fail-'));
  try {
    const now = Date.now(), stateFile = path.join(dir, 'gateway.json'), archiveFile = path.join(dir, 'gateway-archive.json');
    writeFileSync(stateFile, JSON.stringify({ version: 2, jobs: [terminalGatewayJob()], notices: [], ledger: terminalLedgerState('src-m1') }), 'utf8');
    // A pre-existing but corrupt archive: parsing it must fail closed, never be overwritten with `{}`.
    writeFileSync(archiveFile, '{ this is not valid json', 'utf8');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } }, coldRetentionDays: 7 }, { now: () => now });
    try {
      const onDisk = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.ok(onDisk.jobs.some((job: any) => job.taskId === 'task-old'), 'the hot gateway job survives a failed archive write');
      assert.ok(onDisk.ledger.jobs['job-old'], 'the hot ledger job survives a failed archive write');
      assert.equal(onDisk.ledger.attempts['att-old']?.result?.resultSummary, 'archived-done', 'the hot attempt result survives');
      assert.deepEqual(onDisk.ledger.events.map((event: any) => event.eventId), ['ev-old'], 'the hot ledger event survives');
      assert.equal(readFileSync(archiveFile, 'utf8'), '{ this is not valid json', 'the corrupt archive is never overwritten');
      // Nothing is lost in-process either: the records are still hot and readable.
      assert.equal(gateway.ledger.getAttempt('att-old').result?.resultSummary, 'archived-done');
      assert.equal(gateway.ledger.get('sess-old', 'job-old').jobId, 'job-old');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑧ (M2) ---------------------------------------------------------------------------------------------------
test('M2: an archived terminal job/attempt is served read-only by get/cancel/events without throwing Attempt not found', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-arch-read-'));
  try {
    const now = Date.now(), stateFile = path.join(dir, 'gateway.json'), archiveFile = path.join(dir, 'gateway-archive.json');
    writeFileSync(stateFile, JSON.stringify({ version: 2, jobs: [terminalGatewayJob()], notices: [], ledger: terminalLedgerState('src-m2') }), 'utf8');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } }, coldRetentionDays: 7 }, { now: () => now });
    try {
      // Both the gateway wrapper job and the real ledger job/attempt moved cold.
      const archive = JSON.parse(readFileSync(archiveFile, 'utf8'));
      assert.ok(archive.jobs.some((job: any) => job.taskId === 'task-old'), 'gateway job archived');
      assert.ok(archive.ledgerJobs['job-old'] && archive.ledgerAttempts['att-old'], 'ledger job/attempt archived with their real ids');
      const params = { remote: 'test-remote', taskId: 'task-old', originSessionId: 'sess-old' };
      const got = await gateway.invoke('remote_agent_get', params) as any;
      assert.equal(got.taskId, 'task-old');
      assert.equal(got.state, 'TASK_STATE_COMPLETED');
      assert.equal(got.resultRevision, 'result-1');
      // Cancel on a finished archived task must be a graceful no-op view, not a 500.
      const canceled = await gateway.invoke('remote_agent_cancel', params) as any;
      assert.equal(canceled.taskId, 'task-old');
      const exec = await gateway.invoke('execution_get', { originSessionId: 'sess-old', jobId: 'job-old' }) as any;
      assert.equal(exec.jobId, 'job-old');
      assert.equal(exec.resultSummary, 'archived-done');
      const events = await gateway.invoke('execution_events', { originSessionId: 'sess-old', jobId: 'job-old' }) as any;
      assert.ok(events.events.some((event: any) => event.eventId === 'ev-old'), 'archived events are read through');
      // Direct ledger read-throughs that previously threw `Attempt not found`.
      assert.equal(gateway.ledger.getAttempt('att-old').attemptId, 'att-old');
      assert.equal(gateway.ledger.observe('att-old', { executionStatus: 'completed' }).attempt.attemptId, 'att-old');
      assert.equal(gateway.ledger.requestCancellation('att-old').attemptId, 'att-old');
      assert.deepEqual(gateway.ledger.handoffsFor('sess-old', 'job-old'), []);
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑨ (M2 replay) ---------------------------------------------------------------------------------------------
test('M2: replay idempotently resolves a cold request whose job/attempt only live in the archive', () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({ ...input, clientRequestId: 'cold-replay' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 'run-cold' }, { executionStatus: 'completed', resultSummary: 'done' });
  const snap = ledger.snapshot();
  const job = snap.jobs[prepared.job.jobId]!, attempt = snap.attempts[prepared.attempt.attemptId]!;
  // Keep the durable request key, but drop the job/attempt from hot state and expose them only via the archive.
  const cold = new JobLedger({ ...snap, jobs: {}, attempts: {} }, () => {});
  cold.setArchivedLedgerSource(() => ({ jobs: { [job.jobId]: job }, attempts: { [attempt.attemptId]: attempt }, events: [] }));
  const replay = cold.replay({ ...input, clientRequestId: 'cold-replay' });
  assert.equal(replay?.idempotent, true);
  assert.equal(replay?.job.jobId, job.jobId);
  assert.equal(replay?.attempt.attemptId, attempt.attemptId);
});

// ⑩ (S2) ----------------------------------------------------------------------------------------------------
test('S2: fixed-point parent protection keeps a whole ancestor chain hot regardless of insertion order', () => {
  const old = iso(Date.now() - 10 * 24 * 3600 * 1000), cutoff = iso(Date.now() + 24 * 3600 * 1000), src = 'src-s2';
  const mk = (jobId: string, parentJobId?: string): any => ({ sourceId: src, jobId, originSessionId: 'o', accessScopeRef: 'o', originKind: 'session',
    originRef: 'o', targetId: 't', currentAttemptId: 'x', executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [],
    jobVersion: 0, createdAt: old, updatedAt: old, provenance: 'native', ...(parentJobId ? { parentJobRef: { sourceId: src, jobId: parentJobId } } : {}) });
  // Parent-first insertion order ({ A, B, C }, matching normal prepare() creation order): a naive single pass
  // inspects B before C removes B from coldIds, so it fails to protect A and wrongly archives ['A'].
  // Also assert child-first order ({ C, B, A }) so both orders are pinned to return [].
  for (const [label, jobs] of [
    ['parent-first (A, B, C)', { A: mk('A'), B: mk('B', 'A'), C: mk('C', 'B') }],
    ['child-first (C, B, A)', { C: mk('C', 'B'), B: mk('B', 'A'), A: mk('A') }],
  ] as const) {
    const state: LedgerState = { version: 1, sourceId: src, jobs, attempts: {}, requests: {}, events: [], nextSequence: 1,
      acceptances: {}, tickets: {}, handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [] };
    const ledger = new JobLedger(state, () => {});
    const plan = ledger.planColdArchive(cutoff, { protectedJobIds: ['C'] });
    assert.deepEqual(plan.jobIds, [], `${label}: A and B stay hot because hot C transitively references them through B`);
    // Sanity: without the protection the whole chain is eligible to go cold.
    const allCold = ledger.planColdArchive(cutoff, {});
    assert.deepEqual([...allCold.jobIds].sort(), ['A', 'B', 'C']);
  }
});

// ⑪ (S8) ----------------------------------------------------------------------------------------------------
test('S8: prototype names never masquerade as attempts (getAttempt("constructor") throws Attempt not found)', () => {
  const ledger = new JobLedger(undefined, () => {});
  assert.throws(() => ledger.getAttempt('constructor'), /Attempt not found/);
  assert.equal(ledger.findAttemptReadonly('constructor'), undefined, 'prototype names do not resolve to a hot attempt');
  assert.equal(ledger.findAttemptReadonly('__proto__'), undefined);
  const cold = new JobLedger(undefined, () => {});
  cold.setArchivedLedgerSource(() => ({ jobs: {}, attempts: {}, events: [] }));
  assert.throws(() => cold.getAttempt('constructor'), /Attempt not found/);
  assert.throws(() => cold.getAttempt('__proto__'), /Attempt not found/);
});

// ⑫ (S1/S5) -------------------------------------------------------------------------------------------------
test('S1/S5: a dirty task snapshot is persisted even when observe() is a no-op, and terminal jobs leave the backoff map', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-dirty-save-'));
  const stateFile = path.join(dir, 'gateway.json');
  try {
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 60_000 }, { now: () => Date.now() });
    const internals = gateway as any;
    clearInterval(internals.timer);
    try {
      const prepared = gateway.ledger.prepare({ originSessionId: 'sess', targetSnapshot: { targetId: 'target-1', provider: 'a2a' }, input: { prompt: 'work' } });
      gateway.ledger.markDispatching(prepared.attempt.attemptId);
      const job = { remote: 'r', originSessionId: 'sess', taskId: 'task-1', contextId: 'ctx-1', cwd: '/w',
        ledgerJobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId,
        task: { id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:00.000Z' } }, checkedAt: iso(Date.now()) };
      internals.state.jobs.push(job);
      // First poll establishes acceptance and baseline attempt facts.
      internals.update(job, Task.fromJSON({ id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:00.000Z' } }));
      // Second poll: same core facts (observe() is a no-op), but the task bytes changed (new status timestamp).
      internals.update(job, Task.fromJSON({ id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:05:00.000Z' } }));
      // A poll-path save is coalesced; force the pending write to disk before asserting what was persisted.
      gateway.flush();
      const persisted = JSON.parse(readFileSync(stateFile, 'utf8')).jobs.find((value: any) => value.taskId === 'task-1');
      assert.equal(persisted?.task?.status?.timestamp, '2026-01-01T00:05:00.000Z', 'a dirty task snapshot is written even when observe() skipped its ledger write');
      // Entering the terminal state drops the in-memory backoff entry immediately.
      internals.refreshBackoff.set('r:task-1', { failures: 3, nextAt: 0 });
      internals.update(job, Task.fromJSON({ id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_COMPLETED', timestamp: '2026-01-01T00:06:00.000Z' } }));
      assert.equal(internals.refreshBackoff.has('r:task-1'), false, 'a terminal job is removed from refreshBackoff immediately');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
