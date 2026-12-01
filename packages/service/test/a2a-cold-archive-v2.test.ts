/**
 * Retention / persistence follow-up for the A2A gateway ledger perf fix:
 *  ① timestamp-only observations never persist; several poll-path saves coalesce into one atomic write;
 *  ② mutate() rolls back on a throw and never hands back a reference into live state;
 *  ③ cold archiving carries a job's request keys into the archive;
 *  ④ a repeat submit replays idempotently from cold storage; a different digest still conflicts;
 *  ⑤ continue / query / parent+replace against an archived job work (rehydrate or read-through);
 *  ⑥ coldRetentionDays defaults to 1 day and the gateway/ledger "time since last activity" rule agrees.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    const gateway = new RemoteAgentGateway({ stateDirectory: dir, remotes: {}, pollIntervalMs: 60000 }, { now: () => Date.now() });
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
    const gateway = new RemoteAgentGateway({ stateDirectory: dir, remotes: { 'test-remote': { url: 'http://127.0.0.1:3000', token: 'x' } } }, { now: () => now });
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
