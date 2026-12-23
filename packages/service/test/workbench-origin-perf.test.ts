/**
 * P0 regression tests for origin-scoped workbench queries:
 *   - `workbenchOriginJobIds` builds `sessionRunsBySession` once (O(attempts + jobs * depth));
 *   - `workbenchList({ originSessionId })` and `workbenchEventSnapshot(originSessionId)` project
 *     summaries in one pass without indexing `ledger.events` or repeating lineage walks.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { LedgerAttempt, LedgerEvent, LedgerJob, LedgerState } from '../src/execution/ledger.js';

function seedJob(
  state: LedgerState,
  input: {
    jobId: string;
    originSessionId: string;
    executionStatus?: LedgerJob['executionStatus'];
    createdAt: string;
    backendSessionId?: string;
    parentJobId?: string;
  },
): void {
  const attemptId = `att-${input.jobId}`;
  const status = input.executionStatus ?? 'completed';
  const job: LedgerJob = {
    sourceId: state.sourceId,
    jobId: input.jobId,
    originSessionId: input.originSessionId,
    accessScopeRef: input.originSessionId,
    originKind: 'session',
    originRef: input.originSessionId,
    targetId: 'host:local',
    currentAttemptId: attemptId,
    executionStatus: status,
    inFlightAttemptIds: status === 'working' ? [attemptId] : [],
    unresolvedAttemptIds: [],
    jobVersion: 1,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    provenance: 'native',
    ...(input.parentJobId ? { parentJobRef: { sourceId: state.sourceId, jobId: input.parentJobId } } : {}),
    ...(input.backendSessionId ? { sessions: { executor: { status: 'active', sessionId: input.backendSessionId, resetCount: 0 } } } : {}),
  };
  const attempt: LedgerAttempt = {
    attemptId,
    jobId: input.jobId,
    operation: 'submit',
    requestDigest: `digest-${input.jobId}`,
    targetId: 'host:local',
    provider: 'a2a',
    targetSnapshot: { targetId: 'host:local', targetKind: 'agent_host', targetName: 'local', configVersion: 1, connectionId: 'c1', connectionVersion: 1, provider: 'a2a', remote: 'local' },
    input: {},
    submissionStatus: 'accepted',
    executionStatus: status,
    stale: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    ...(input.backendSessionId ? { backendRunRef: { remote: 'local', taskId: `task-${input.jobId}`, contextId: `ctx-${input.jobId}`, sessionId: input.backendSessionId } } : {}),
  };
  state.jobs[input.jobId] = job;
  state.attempts[attemptId] = attempt;
}

test('origin-scoped workbenchList, workbenchApprovals, and workbenchEventSnapshot preserve delegation lineage and stay fast at scale', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-workbench-origin-perf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    remotes: { local: { url: 'http://127.0.0.1:1/a2a', token: 'fixture-unused' } },
    workbench: { reviewerId: 'reviewer-1' },
    pollIntervalMs: 60_000,
  });
  t.after(() => gateway.close());

  const state = gateway.ledger.readonlyState();
  // Seed a 3-hop session-derived delegation chain under originA:
  //   originA -> job-root (runs as sess-mid) -> job-mid (origin=sess-mid, runs as sess-leaf) -> job-leaf (origin=sess-leaf)
  seedJob(state, { jobId: 'job-root', originSessionId: 'originA', executionStatus: 'working', createdAt: '2026-12-23T01:00:00.000Z', backendSessionId: 'sess-mid' });
  seedJob(state, { jobId: 'job-mid', originSessionId: 'sess-mid', executionStatus: 'failed', createdAt: '2026-12-23T01:01:00.000Z', backendSessionId: 'sess-leaf' });
  seedJob(state, { jobId: 'job-leaf', originSessionId: 'sess-leaf', executionStatus: 'working', createdAt: '2026-12-23T01:02:00.000Z' });
  seedJob(state, { jobId: 'job-direct-done', originSessionId: 'originA', executionStatus: 'completed', createdAt: '2026-12-23T01:03:00.000Z' });

  // Seed 400 unrelated background jobs and 4,000 ledger events to exercise hot-ledger scale.
  for (let i = 0; i < 400; i++) {
    const ts = new Date(Date.parse('2026-12-23T00:00:00.000Z') + i * 1000).toISOString();
    seedJob(state, {
      jobId: `bg-job-${i}`,
      originSessionId: `origin-bg-${i % 25}`,
      executionStatus: i % 10 === 0 ? 'failed' : 'completed',
      createdAt: ts,
      backendSessionId: `bg-sess-${i}`,
    });
  }
  for (let i = 0; i < 4_000; i++) {
    const ev: LedgerEvent = {
      eventId: `ev-${i}`,
      sourceId: state.sourceId,
      sequence: i + 1,
      jobId: `bg-job-${i % 400}`,
      attemptId: `att-bg-job-${i % 400}`,
      jobVersion: 1,
      type: 'status.observed',
      observedAt: '2026-12-23T00:10:00.000Z',
    };
    state.events.push(ev);
  }

  // 1. Direct origin scope: only originA's own 2 jobs.
  const direct = gateway.workbenchList({ originSessionId: 'originA', filter: 'all', limit: 50, offset: 0 });
  assert.deepEqual(direct.items.map(item => item.jobId).sort(), ['job-direct-done', 'job-root']);
  assert.equal(direct.total, 2);
  assert.deepEqual(direct.counts, { all: 2, pending: 0, working: 1, failed: 0 });

  // 2. Descendant lineage scope: includes job-root, job-mid, job-leaf, and job-direct-done.
  const lineageAll = gateway.workbenchList({ originSessionId: 'originA', includeDescendants: true, filter: 'all', limit: 50, offset: 0 });
  assert.deepEqual(lineageAll.items.map(item => item.jobId).sort(), ['job-direct-done', 'job-leaf', 'job-mid', 'job-root']);
  assert.equal(lineageAll.total, 4);
  assert.deepEqual(lineageAll.counts, { all: 4, pending: 0, working: 2, failed: 1 });

  const lineageFailed = gateway.workbenchList({ originSessionId: 'originA', includeDescendants: true, filter: 'failed', limit: 50, offset: 0 });
  assert.deepEqual(lineageFailed.items.map(item => item.jobId), ['job-mid']);
  assert.equal(lineageFailed.total, 1);
  assert.deepEqual(lineageFailed.counts, { all: 4, pending: 0, working: 2, failed: 1 });

  // 3. Event snapshot matches lineage scope (activeTaskCount=2: job-root + job-leaf).
  const snapshot = gateway.workbenchEventSnapshot('originA');
  assert.equal(snapshot.activeTaskCount, 2);
  assert.deepEqual(snapshot.tasks.map(item => item.jobId).sort(), ['job-direct-done', 'job-leaf', 'job-mid', 'job-root']);

  // 4. Performance regression bound: 5 consecutive calls to each hot path must finish well under 500ms total.
  const t0 = performance.now();
  for (let i = 0; i < 5; i++) {
    gateway.workbenchApprovals('originA');
    gateway.workbenchList({ originSessionId: 'originA', includeDescendants: true, filter: 'all', limit: 50, offset: 0 });
    gateway.workbenchEventSnapshot('originA');
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected 5x (approvals + lineage tasks + event snapshot) < 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('P2-1: enqueueNotices syncs acknowledged notices once on cold start, skips steady-state ticks, and retries after failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-enqueue-notices-dedupe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    remotes: { local: { url: 'http://127.0.0.1:1/a2a', token: 'fixture-unused' } },
    workbench: { reviewerId: 'reviewer-1' },
    pollIntervalMs: 60_000,
  });
  t.after(() => gateway.close());

  // Inject one already-acknowledged notice (simulating crash recovery or ackChild before reconcile).
  const rawState = (gateway as unknown as { state: { notices: Array<Record<string, unknown>> } }).state;
  rawState.notices.push({
    notice: {
      noticeId: 'n-ack-1',
      originSessionId: 'origin-ack',
      remote: 'local',
      taskId: 'task-ack-1',
      contextId: 'ctx-ack-1',
      state: 'TASK_STATE_COMPLETED',
      createdAt: '2026-12-23T01:00:00.000Z',
    },
    sessionDeliveryId: 'a2a-notice:n-ack-1',
    acknowledged: true,
    delivered: false,
  });

  // Spy on sessions.acknowledgeNotice; fail the first attempt to prove failures are not cached.
  let calls = 0;
  let shouldFail = true;
  const origAck = gateway.sessions.acknowledgeNotice.bind(gateway.sessions);
  gateway.sessions.acknowledgeNotice = (originSessionId: string, noticeId: string) => {
    calls += 1;
    if (shouldFail) throw new Error('transient-session-store-error');
    origAck(originSessionId, noticeId);
  };

  await gateway.reconcile();
  assert.equal(calls, 1, 'first reconcile attempts to sync acknowledged notice');

  // Recover and reconcile twice: second round syncs once and caches; third round skips completely.
  shouldFail = false;
  await gateway.reconcile();
  assert.equal(calls, 2, 'retries after transient failure and succeeds');

  await gateway.reconcile();
  assert.equal(calls, 2, 'steady-state reconcile skips already-synced acknowledged notice');
});
