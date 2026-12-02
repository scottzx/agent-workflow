/**
 * Retention / persistence follow-up for the A2A gateway ledger perf fix:
 *  ① timestamp-only observations never persist; several poll-path saves coalesce into one atomic write;
 *  ② mutate() rolls back on a throw and never hands back a reference into live state;
 *  ③ cold archiving carries a job's request keys into the archive;
 *  ④ a repeat submit replays idempotently from cold storage; a different digest still conflicts;
 *  ⑤ continue / query / parent+replace against an archived job work (rehydrate or read-through);
 *  ⑥ coldRetentionDays defaults to 1 day and the gateway/ledger "time since last activity" rule agrees;
 *  ⑦ (M1) a brand-new clientRequestId submit never re-parses the cold archive (O(1) index), a real
 *     archived id still replays idempotently / conflicts;
 *  ⑧ (M2) cancelExecution durably writes its cancellation record before contacting a backend;
 *  ⑨ (M3) attachSubscriptions rolls memory back and rethrows when the write fails;
 *  ⑩ (S5) a coalesced save auto-flushes to disk within the save window with no manual flush.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Task } from '@a2a-js/sdk';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';

const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 24 * 3600 * 1000;
const target = { targetId: 'target-1', provider: 'a2a' };
const submit = { originSessionId: 'root', targetSnapshot: target, input: { prompt: 'work' } };

function acceptedWorking(ledger: JobLedger) {
  const prepared = ledger.prepare(submit);
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 'run-1' }, { executionStatus: 'working', phase: 'running' });
  return prepared;
}

// ① ---------------------------------------------------------------------------------------------------
test('timestamp-only observations never persist and coalesced poll saves collapse into one write', async () => {
  // Ledger level: an unchanged observation (only checkedAt moves) performs zero durable writes.
  let persists = 0;
  const ledger = new JobLedger(undefined, () => { persists++; });
  const prepared = acceptedWorking(ledger);
  const baseline = persists;
  for (let i = 0; i < 100; i++) ledger.observe(prepared.attempt.attemptId, { executionStatus: 'working', phase: 'running' });
  assert.equal(persists, baseline, 'a hundred heartbeat observations must not persist');
  assert.ok(ledger.getAttempt(prepared.attempt.attemptId).checkedAt, 'checkedAt still advances in memory');

  // Gateway level: many dirty saves inside one tick collapse into a single atomic write at flush time.
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-coalesce-'));
  try {
    const stateFile = path.join(dir, 'gateway.json');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 60000 }, { now: () => Date.now() });
    const internals = gateway as any;
    clearInterval(internals.timer);
    try {
      gateway.flush(); // materialize the constructor's write so we can count later writes
      const gprepared = gateway.ledger.prepare(submit);
      gateway.ledger.markDispatching(gprepared.attempt.attemptId);
      gateway.ledger.accept(gprepared.attempt.attemptId, { taskId: 'run-c' }, { executionStatus: 'working', phase: 'running' });
      const job = { remote: 'r', originSessionId: 's', taskId: 'task-c', contextId: 'ctx-c', cwd: '/w',
        ledgerJobId: gprepared.job.jobId, attemptId: gprepared.attempt.attemptId,
        task: { id: 'task-c', contextId: 'ctx-c', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:00.000Z' } }, checkedAt: iso(Date.now()) };
      internals.state.jobs.push(job);
      internals.update(job, Task.fromJSON({ id: 'task-c', contextId: 'ctx-c', status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:00.000Z' } }));
      gateway.flush();
      let ino = statSync(stateFile).ino, writes = 0;
      const tick = () => { const next = statSync(stateFile).ino; if (next !== ino) { writes++; ino = next; } };
      for (let k = 0; k < 20; k++) {
        const ts = new Date(Date.parse('2026-01-01T00:00:00.000Z') + (k + 1) * 1000).toISOString();
        internals.update(job, Task.fromJSON({ id: 'task-c', contextId: 'ctx-c', status: { state: 'TASK_STATE_WORKING', timestamp: ts } }));
      }
      tick();
      assert.equal(writes, 0, 'no synchronous full write while the batch is open');
      gateway.flush();
      tick();
      assert.equal(writes, 1, 'twenty dirty polls coalesce into exactly one atomic write');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ② ---------------------------------------------------------------------------------------------------
test('mutate() rolls back on a throw and never returns a reference into live state', () => {
  let persists = 0;
  const ledger = new JobLedger(undefined, () => { persists++; });
  const prepared = acceptedWorking(ledger);
  // A returned value is a deep copy: mutating it cannot reach the ledger.
  const got = ledger.getAttempt(prepared.attempt.attemptId);
  got.providerState = 'TAMPERED'; got.stale = !got.stale;
  assert.notEqual(ledger.getAttempt(prepared.attempt.attemptId).providerState, 'TAMPERED');
  // An operation that mutates the working clone and then throws must leave the live state byte-identical and
  // must not persist anything (the first legacy record is applied, the second throws on its bogus status).
  const before = JSON.stringify(ledger.snapshot()); const persistsBefore = persists;
  assert.throws(() => ledger.migrateLegacy([
    { originSessionId: 'root', remote: 'r', taskId: 'legacy-ok', executionStatus: 'completed' },
    { originSessionId: 'root', remote: 'r', taskId: 'legacy-bad', executionStatus: 'BOGUS' as any },
  ]));
  assert.equal(JSON.stringify(ledger.snapshot()), before, 'a throwing operation leaves memory unchanged');
  assert.equal(persists, persistsBefore, 'a throwing operation never persists');
});

// ③ ---------------------------------------------------------------------------------------------------
test('cold archiving carries a job request keys into the archive and drops them from hot state', () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({ ...submit, clientRequestId: 'client-42' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 'run-1' }, { executionStatus: 'completed', resultSummary: 'done' });
  const hotRequestsBefore = Object.keys(ledger.snapshot().requests);
  assert.equal(hotRequestsBefore.length, 1, 'the request key is hot before archiving');
  const plan = ledger.planColdArchive(iso(Date.now() + 365 * DAY), {});
  assert.ok(plan.jobIds.includes(prepared.job.jobId), 'the terminal job is eligible to go cold');
  assert.equal(Object.keys(plan.requests).length, 1, 'the cold job carries its request key in the archive payload');
  ledger.commitColdArchive(plan.jobIds);
  assert.deepEqual(ledger.snapshot().requests, {}, 'the request key is gone from hot state');
});

// ④ ---------------------------------------------------------------------------------------------------
test('a repeat submit replays idempotently from cold storage; a different digest still conflicts', () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({ ...submit, clientRequestId: 'idem-1' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 'run-1' }, { executionStatus: 'completed', resultSummary: 'done' });
  const plan = ledger.planColdArchive(iso(Date.now() + 365 * DAY), {});
  ledger.commitColdArchive(plan.jobIds);
  // Cold view: only the archive holds the job/attempt/request.
  const cold = new JobLedger(ledger.snapshot(), () => {});
  cold.setArchivedLedgerSource(() => ({ jobs: plan.jobs, attempts: plan.attempts, events: plan.events, requests: plan.requests }));
  // Same clientRequestId + identical request digest -> idempotent, original job/attempt, no duplicate.
  const replay = cold.replay({ ...submit, clientRequestId: 'idem-1' });
  assert.equal(replay?.idempotent, true);
  assert.equal(replay?.job.jobId, prepared.job.jobId);
  assert.equal(replay?.attempt.attemptId, prepared.attempt.attemptId);
  assert.equal(cold.snapshot().jobs ? Object.keys(cold.snapshot().jobs).length : 0, 0, 'replay does not clone a duplicate job hot');
  // Same clientRequestId, different digest -> the existing conflict semantics still apply.
  assert.throws(() => cold.replay({ ...submit, input: { prompt: 'DIFFERENT' }, clientRequestId: 'idem-1' }), /conflicts/);
});

// ⑤ ---------------------------------------------------------------------------------------------------
test('continue / query / parent+replace on an archived job work once rehydrated', () => {
  const ledger = new JobLedger(undefined, () => {});
  const parent = ledger.prepare(submit);
  ledger.markDispatching(parent.attempt.attemptId);
  ledger.accept(parent.attempt.attemptId, { taskId: 'run-parent' }, { executionStatus: 'completed', resultSummary: 'parent-done' });
  const plan = ledger.planColdArchive(iso(Date.now() + 365 * DAY), {});
  ledger.commitColdArchive(plan.jobIds);
  const cold = new JobLedger(ledger.snapshot(), () => {});
  cold.setArchivedLedgerSource(() => ({ jobs: plan.jobs, attempts: plan.attempts, events: plan.events, requests: plan.requests }));

  // Query the archived job's status/result.
  const view = cold.get('root', parent.job.jobId);
  assert.equal(view.executionStatus, 'completed');
  assert.equal(view.result?.resultSummary, 'parent-done');

  // Continue it: a new attempt on the (rehydrated) same job.
  const cont = cold.prepare({ originSessionId: 'root', jobId: parent.job.jobId, targetSnapshot: target, input: { prompt: 'more' } });
  assert.equal(cont.idempotent, false);
  assert.equal(cont.job.jobId, parent.job.jobId);
  assert.notEqual(cont.attempt.attemptId, parent.attempt.attemptId);
  assert.equal(cold.get('root', parent.job.jobId).attempts.length, 2, 'the rehydrated job now carries both attempts');

  // Replace it: a new job whose replacesJobRef points at the archived job.
  const repl = cold.prepare({ originSessionId: 'root', targetSnapshot: target, input: { prompt: 'replacement' },
    replacesJobRef: { sourceId: cold.sourceId, jobId: parent.job.jobId } });
  assert.equal(repl.job.replacesJobRef?.jobId, parent.job.jobId);

  // Parent it: a new child whose parentJobRef/parentAttemptId point at the archived job.
  const child = cold.prepare({ originSessionId: 'root', targetSnapshot: target, input: { prompt: 'child' },
    parentJobRef: { sourceId: cold.sourceId, jobId: parent.job.jobId }, parentAttemptId: parent.attempt.attemptId });
  assert.equal(child.job.parentJobRef?.jobId, parent.job.jobId);
  assert.equal(child.job.parentAttemptId, parent.attempt.attemptId);
});

// ⑥ ---------------------------------------------------------------------------------------------------
test('coldRetentionDays defaults to 1 day and the gateway and ledger agree on "time since last activity"', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-retention-'));
  const now = Date.now(), old = iso(now - 2 * DAY), recent = iso(now - 12 * 3600 * 1000);
  try {
    const stateFile = path.join(dir, 'gateway.json'), archiveFile = path.join(dir, 'gateway-archive.json');
    const ledgerJob = (jobId: string, attemptId: string, when: string): [any, any] => ([
      { sourceId: 'src', jobId, originSessionId: 's', accessScopeRef: 's', originKind: 'session', originRef: 's', targetId: 't',
        currentAttemptId: attemptId, executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 1,
        createdAt: when, updatedAt: when, provenance: 'native' },
      { attemptId, jobId, operation: 'submit', requestDigest: '', targetId: 't', provider: 'a2a', targetSnapshot: { targetId: 't' }, input: {},
        submissionStatus: 'accepted', executionStatus: 'completed', stale: false, createdAt: when, updatedAt: when, checkedAt: when },
    ]);
    const [lOld, laOld] = ledgerJob('l-old', 'la-old', old);
    const [lNew, laNew] = ledgerJob('l-new', 'la-new', recent);
    const ledger: LedgerState = {
      version: 1, sourceId: 'src', jobs: { 'l-old': lOld, 'l-new': lNew }, attempts: { 'la-old': laOld, 'la-new': laNew },
      requests: {}, events: [], nextSequence: 1, acceptances: {}, tickets: {}, handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [],
    };
    const gatewayJob = (taskId: string, when: string) => ({ remote: 'test-remote', originSessionId: 's', taskId, contextId: 'c', cwd: '/w',
      ledgerJobId: undefined, task: { id: taskId, status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: when, closedAt: when });
    writeFileSync(stateFile, JSON.stringify({ version: 2, jobs: [gatewayJob('g-old', old), gatewayJob('g-new', recent)], notices: [], ledger }), 'utf8');
    // No coldRetentionDays given: the default must be one day.
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } } }, { now: () => now });
    try {
      assert.equal(gateway.config.coldRetentionDays, 1, 'default retention is one day');
      const archive = JSON.parse(readFileSync(archiveFile, 'utf8'));
      assert.ok(archive.jobs.some((j: any) => j.taskId === 'g-old'), 'gateway job silent > 1 day is archived');
      assert.ok(!archive.jobs.some((j: any) => j.taskId === 'g-new'), 'gateway job active within 1 day stays hot');
      assert.ok(archive.ledgerJobs['l-old'], 'ledger job silent > 1 day is archived');
      assert.ok(!archive.ledgerJobs['l-new'], 'ledger job active within 1 day stays hot');
      const hot = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.ok(!hot.jobs.some((j: any) => j.taskId === 'g-old') && hot.jobs.some((j: any) => j.taskId === 'g-new'));
      assert.ok(!hot.ledger.jobs['l-old'] && hot.ledger.jobs['l-new']);
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑦ (M1) ------------------------------------------------------------------------------------------------
test('M1: a brand-new clientRequestId submit never re-parses the cold archive; an archived id replays idempotently', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-archive-index-'));
  try {
    const now = Date.now();
    // Build a terminal job with an idempotency key, then plan it cold.
    const ledger = new JobLedger(undefined, () => {});
    const prepared = ledger.prepare({ ...submit, clientRequestId: 'archived-client' });
    ledger.markDispatching(prepared.attempt.attemptId);
    ledger.accept(prepared.attempt.attemptId, { taskId: 'run-archived' }, { executionStatus: 'completed', resultSummary: 'archived done' });
    const plan = ledger.planColdArchive(iso(now + 365 * DAY), {});
    assert.ok(plan.jobIds.includes(prepared.job.jobId));
    assert.equal(Object.keys(plan.requests).length, 1, 'the archived payload carries the request key');

    // A hot ledger with the job already cold and its request keys removed (only the archive holds them).
    const hotLedger: LedgerState = { ...ledger.snapshot(), jobs: {}, attempts: {}, requests: {}, events: [] };
    writeFileSync(path.join(dir, 'gateway.json'), JSON.stringify({ version: 2, jobs: [], notices: [], ledger: hotLedger }), 'utf8');
    // A > ARCHIVE_CACHE_MAX_BYTES (8 MB) archive: readArchive() never caches it, so every read re-parses and is observable.
    const filler = 'x'.repeat(9 * 1024 * 1024);
    writeFileSync(path.join(dir, 'gateway-archive.json'), JSON.stringify({
      version: 1, jobs: [], notices: [], cancellations: {}, pptRuns: {}, reportRuns: {}, archivedAt: iso(now),
      ledgerJobs: plan.jobs, ledgerAttempts: plan.attempts, ledgerEvents: plan.events, ledgerRequests: plan.requests, filler,
    }), 'utf8');

    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, coldRetentionDays: 365 }, { now: () => now });
    try {
      // The upgrade path rebuilt the small index from the big archive and persisted it.
      assert.ok(existsSync(path.join(dir, 'gateway-archived-requests.json')), 'the small archived-request index is written');
      // Count reads only from the submit path, after construction.
      const internals = gateway as any;
      let reads = 0; const realRead = internals.readArchive.bind(internals);
      internals.readArchive = (...args: any[]) => { reads++; return realRead(...args); };

      // A brand-new clientRequestId: replay() is called twice per fresh submit and must never read the archive.
      assert.equal(gateway.ledger.replay({ ...submit, clientRequestId: 'brand-new-1' }), undefined);
      assert.equal(gateway.ledger.replay({ ...submit, clientRequestId: 'brand-new-1' }), undefined);
      assert.equal(reads, 0, 'a fresh submit path triggers 0 gateway-archive.json reads/parses');

      // A real archived clientRequestId: idempotent original job/attempt, reading the archive on demand only then.
      const replay = gateway.ledger.replay({ ...submit, clientRequestId: 'archived-client' });
      assert.equal(replay?.idempotent, true);
      assert.equal(replay?.job.jobId, prepared.job.jobId);
      assert.equal(replay?.attempt.attemptId, prepared.attempt.attemptId);
      assert.ok(reads >= 1, 'a real archived-key hit reads the archive on demand');
      // Same clientRequestId with a different digest still conflicts (detected from the O(1) index alone).
      assert.throws(() => gateway.ledger.replay({ ...submit, input: { prompt: 'DIFFERENT' }, clientRequestId: 'archived-client' }), /conflicts/);
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑧ (M2) ------------------------------------------------------------------------------------------------
test('M2: cancelExecution persists the cancellation record to disk before contacting a backend', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-cancel-flush-'));
  const stateFile = path.join(dir, 'gateway.json');
  try {
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 60_000 }, { now: () => Date.now() });
    const internals = gateway as any;
    clearInterval(internals.timer);
    try {
      gateway.flush();
      const prepared = gateway.ledger.prepare({ originSessionId: 'sess', targetSnapshot: { targetId: 't', provider: 'a2a' }, input: { prompt: 'work' } });
      gateway.ledger.markDispatching(prepared.attempt.attemptId);
      gateway.ledger.accept(prepared.attempt.attemptId, { taskId: 'run-1' }, { executionStatus: 'working' });
      internals.state.jobs.push({ remote: 'r', originSessionId: 'sess', taskId: 'task-1', contextId: 'c', cwd: '/w',
        ledgerJobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId,
        task: { id: 'task-1', contextId: 'c', status: { state: 'TASK_STATE_WORKING' } }, checkedAt: iso(Date.now()) });
      gateway.flush();

      // Replace the remote-contacting reconcile step with an inspector: it captures what was already on disk
      // at the exact moment cancelExecution would begin contacting the backend.
      let diskAtBackendContact: any; let reachedBackend = false;
      internals.reconcileCancellation = async () => { reachedBackend = true; diskAtBackendContact = JSON.parse(readFileSync(stateFile, 'utf8')); };

      await gateway.invoke('execution_cancel', { originSessionId: 'sess', jobId: prepared.job.jobId });
      assert.equal(reachedBackend, true, 'cancelExecution reached the reconcile/backend step');
      assert.ok(diskAtBackendContact.executionCancellations[prepared.attempt.attemptId], 'the cancellation record is durable before backend contact');
      assert.ok(diskAtBackendContact.ledger.attempts[prepared.attempt.attemptId]?.cancellationRequestedAt, 'the ledger cancellation intent is durable before backend contact');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑨ (M3) ------------------------------------------------------------------------------------------------
test('M3: attachSubscriptions rolls memory back and rethrows when the write fails', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-sub-rollback-'));
  try {
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 60_000 }, { now: () => Date.now() });
    const internals = gateway as any;
    clearInterval(internals.timer);
    try {
      const prepared = gateway.ledger.prepare({ originSessionId: 'sess', targetSnapshot: { targetId: 't', provider: 'a2a' }, input: { prompt: 'work' } });
      const before = JSON.parse(JSON.stringify(internals.state.subscriptions ?? []));
      const realFlush = gateway.flush.bind(gateway);
      // Simulate a storage failure: the synchronous flush throws, so the delayed-save dead code becomes live.
      internals.flush = () => { throw new Error('disk full'); };
      await assert.rejects(
        gateway.invoke('notification_subscribe', { originSessionId: 'sess', scope: 'job', jobId: prepared.job.jobId,
          target: { originSessionId: 'subscriber-origin' }, role: 'observer' }),
        /disk full/,
      );
      internals.flush = realFlush;
      assert.deepEqual(internals.state.subscriptions ?? [], before, 'subscriptions roll back to the previous value after a failed write');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑩ (S5) ------------------------------------------------------------------------------------------------
test('S5: a coalesced save auto-flushes to disk within the save window with no manual flush', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-autosave-'));
  const stateFile = path.join(dir, 'gateway.json');
  try {
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: {}, pollIntervalMs: 60_000 }, { now: () => Date.now() });
    const internals = gateway as any;
    clearInterval(internals.timer);
    try {
      await new Promise(resolve => setTimeout(resolve, 20)); // let the constructor's initial reconcile settle
      gateway.flush();
      const before = statSync(stateFile).ino;
      const prepared = gateway.ledger.prepare({ originSessionId: 'sess', targetSnapshot: { targetId: 't', provider: 'a2a' }, input: { prompt: 'work' } });
      // No manual flush: the coalescing timer (SAVE_COALESCE_MS = 200) must persist the dirty state on its own.
      await new Promise(resolve => setTimeout(resolve, 320));
      assert.notEqual(statSync(stateFile).ino, before, 'the coalescing timer rewrote gateway.json (new inode)');
      const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.ok(persisted.ledger.jobs[prepared.job.jobId], 'the prepared job is durably persisted without a manual flush');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ⑪ (S4) ------------------------------------------------------------------------------------------------
test('S4: an active cancellation protects the wrapper job through its ledgerJobId, even before targets are populated', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-cancel-protect-'));
  try {
    const now = Date.now(), old = iso(now - 10 * DAY), stateFile = path.join(dir, 'gateway.json');
    writeFileSync(stateFile, JSON.stringify({
      version: 2, notices: [],
      jobs: [{ remote: 'test-remote', originSessionId: 'sess-old', taskId: 'task-old', contextId: 'ctx-old', cwd: '/w',
        ledgerJobId: 'job-old',
        task: { id: 'task-old', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: old, closedAt: old }],
      // A pending cancellation that has not yet populated `targets` (the window cancelExecution's flush closes).
      executionCancellations: { 'att-old': { jobId: 'job-old', attemptId: 'att-old', originSessionId: 'sess-old', cascade: false,
        requestedAt: iso(now - 1000), status: 'pending', targets: [], diagnostics: [] } },
      ledger: { version: 1, sourceId: 'src-s4', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1,
        acceptances: {}, tickets: {}, handoffs: [], conventions: [], artifactSpaces: [], cases: {}, receipts: [], facts: [] },
    }), 'utf8');
    const gateway = new RemoteAgentGateway({ storageBackend: 'json', stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } }, coldRetentionDays: 7 }, { now: () => now });
    try {
      const hot = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.ok(hot.jobs.some((j: any) => j.taskId === 'task-old'), 'the wrapper job of an active cancellation stays hot');
      const archiveFile = path.join(dir, 'gateway-archive.json');
      assert.ok(!existsSync(archiveFile) || !JSON.parse(readFileSync(archiveFile, 'utf8')).jobs.some((j: any) => j.taskId === 'task-old'),
        'the wrapper job is not archived while its cancellation is active');
    } finally { await gateway.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
