/**
 * Physical DSH session-archive scan (SQLite gateway mode) — regression tests.
 *
 * These tests run against a REAL `gateway.sqlite` and a REAL temporary filesystem tree; nothing is
 * mocked. They cover the nine required scenarios end-to-end:
 *   1. SQLite reconcile no longer archives by wall-clock age (48 h); a live session's task stays hot.
 *   2. JSON reconcile still archives by the 24 h `coldRetentionDays` rule (compatibility).
 *   3. A local child session moved into `sessionsArchiveDir` hides its terminal task (cold), invisible to
 *      the workbench but still readable by `execution_get`, and stays hidden after a restart.
 *   4. A parent origin moved into the archive hides its terminal children while running / pending-request
 *      / open-ticket tasks stay protected.
 *   5. A remote-node backend session that is not in the local sessions tree is never hidden while its
 *      local origin is live; it hides once that origin moves to the archive.
 *   6. Non-DSH origins (`rsi-cli`, `superagent-*`) are never hidden or resurrected from a cold archive.
 *   7. Reversible restore: an old cold-archived task whose DSH session reappears is restored to hot and
 *      stays visible after a restart, with a complete `attemptsByJob` index.
 *   8. Fail-safe: a missing `sessionsDir` returns `scanned: false` and hides nothing (no data loss).
 *   9. 24 h cadence: the first reconcile scans immediately, not again within the interval, then again after.
 *
 * Tests 10–16 close CR Round 1 (M1 + S1–S8): disabled scan is a hard no-op; the hide fixed-point keeps a
 * live child's parent hot; the restore closure drags a still-cold parent back with its child; `isLocalDshOrigin`
 * fails closed for a bound host with no `url`; an empty live+archive layout fails safe; and restoring a cold
 * wrapper row de-dupes against an already-hot row with the same natural key.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { JobLedger } from '../src/execution/ledger.js';
import {
  computeHideSessionJobIds, computeRestoreSessionJobIds, isDshSessionId, isLocalDshOrigin, isLoopbackEndpointUrl,
  scanDshSessionDirs, shouldHideSessionJob, shouldRestoreSessionJob, type SessionArchiveContext,
} from '../src/a2a/session-archive-scanner.js';
type GatewayConfig = ConstructorParameters<typeof RemoteAgentGateway>[0];
type GatewayOptions = ConstructorParameters<typeof RemoteAgentGateway>[1];

const DAY = 24 * 3600 * 1000;
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 80));

/** Create `<root>/<workspace>/<sessionId>/` so the scanner sees a live session directory. */
function liveSession(root: string, sessionId: string, workspace = 'encoded-workspace'): void {
  mkdirSync(join(root, workspace, sessionId), { recursive: true });
}

interface CompletedJobOptions { origin: string; remote?: string; sessionId?: string; taskId?: string; clientRequestId?: string; }

/** Drive a real ledger job to `completed` (with a backend run ref) without any network. */
function completedJob(ledger: JobLedger, options: CompletedJobOptions) {
  const prepared = ledger.prepare({
    originSessionId: options.origin,
    targetSnapshot: { targetId: 'target-x', provider: 'a2a' },
    input: { prompt: `task ${options.clientRequestId ?? options.origin}` },
    ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
  });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, {
    provider: 'a2a',
    ...(options.remote ? { remote: options.remote } : {}),
    taskId: options.taskId ?? `run-${prepared.attempt.attemptId}`,
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  }, { executionStatus: 'working' });
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed', resultSummary: 'done' });
  return prepared;
}

/** A working (non-terminal) job that must never be hidden. */
function workingJob(ledger: JobLedger, options: { origin: string; remote?: string; sessionId?: string }) {
  const prepared = ledger.prepare({ originSessionId: options.origin, targetSnapshot: { targetId: 'target-x', provider: 'a2a' }, input: { prompt: 'live' } });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', ...(options.remote ? { remote: options.remote } : {}), taskId: `run-${prepared.attempt.attemptId}`, ...(options.sessionId ? { sessionId: options.sessionId } : {}) }, { executionStatus: 'working' });
  return prepared;
}

function partitionOf(gateway: RemoteAgentGateway, jobId: string): string | undefined {
  const db = (gateway as unknown as { storage: { db: { get: (sql: string, ...args: unknown[]) => any } } }).storage.db;
  const row = db.get("SELECT partition FROM ledger_jobs WHERE job_id = ?", jobId);
  return row ? String(row.partition) : undefined;
}

const hot = (gateway: RemoteAgentGateway, jobId: string): boolean => Boolean(gateway.ledger.readonlyState().jobs[jobId]);
const workbenchHas = (gateway: RemoteAgentGateway, jobId: string): boolean =>
  (gateway.workbenchList({ limit: 200 }).items as Array<{ jobId: string }>).some(item => item.jobId === jobId);

function sqliteGateway(t: TestContext, config: Partial<GatewayConfig>, options: GatewayOptions = {}): RemoteAgentGateway {
  const gateway = new RemoteAgentGateway({
    stateDirectory: mkdtempSync(join(tmpdir(), 'sess-scan-state-')),
    storageBackend: 'sqlite', workbench: {}, remotes: {}, pollIntervalMs: 60_000, ...config,
  }, options);
  t.after(() => gateway.close());
  return gateway;
}

function newRoot(t: TestContext, label: string): string {
  const root = mkdtempSync(join(tmpdir(), `sess-scan-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// =================================================================================================
// Pure-function guards (protect the two false-positive classes directly).
// =================================================================================================
test('pure: isDshSessionId / loopback / isLocalDshOrigin classify ids and hosts correctly', () => {
  assert.equal(isDshSessionId('session-abc-123'), true);
  assert.equal(isDshSessionId('rsi-cli'), false);
  assert.equal(isDshSessionId('superagent-pm'), false);
  assert.equal(isDshSessionId('123e4567-e89b-12d3-a456-426614174000'), false);
  assert.equal(isLoopbackEndpointUrl('http://127.0.0.1:3466'), true);
  assert.equal(isLoopbackEndpointUrl('http://localhost:3466'), true);
  assert.equal(isLoopbackEndpointUrl('http://10.0.0.5:3466'), false);
  assert.equal(isLocalDshOrigin('session-x', undefined, {}), true);
  assert.equal(isLocalDshOrigin('rsi-cli', undefined, {}), false);
  assert.equal(isLocalDshOrigin('session-x', 'wsl-dsh', { 'wsl-dsh': { url: 'http://10.0.0.9:1' } }), false);
  assert.equal(isLocalDshOrigin('session-x', 'dsh', { dsh: { url: 'http://127.0.0.1:1' } }), true);
});

test('pure: a remote backend session never triggers the "missing locally" hide', () => {
  const ctx: SessionArchiveContext = {
    activeSessions: new Set(['session-origin']),
    archivedSessions: new Set(),
    isLocalRemote: remote => remote === 'wsl-local',
    isLocalOrigin: () => true,
  };
  // Remote backend session not on this machine + live local origin -> keep.
  assert.equal(shouldHideSessionJob({ jobId: 'j', originSessionId: 'session-origin', backendSessionId: 'session-remote', remote: 'wsl-remote', terminal: true, protectedByActivity: false }, ctx), false);
  // A local backend session that vanished does hide.
  assert.equal(shouldHideSessionJob({ jobId: 'j', originSessionId: 'session-origin', backendSessionId: 'session-gone', remote: 'wsl-local', terminal: true, protectedByActivity: false }, ctx), true);
});

// =================================================================================================
// 1. SQLite reconcile does NOT archive by age after 48 h; the live task stays hot.
// =================================================================================================
test('1: SQLite reconcile after 48h keeps a live session task hot and never runs the old coldRetentionDays archive', async t => {
  const root = newRoot(t, 'no-age');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-origin-1');
  liveSession(sessionsDir, 'session-child-1');
  let clock = Date.now();
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir, intervalMs: DAY },
  }, { now: () => clock });
  await settle();

  let archiveCalls = 0;
  const realArchive = gateway.archiveColdState.bind(gateway);
  (gateway as any).archiveColdState = (...args: unknown[]) => { archiveCalls += 1; return (realArchive as any)(...args); };

  const job = completedJob(gateway.ledger, { origin: 'session-origin-1', sessionId: 'session-child-1' });
  clock += 48 * 3600 * 1000;
  await gateway.reconcile();

  assert.equal(archiveCalls, 0, 'the SQLite reconcile must not call the wall-clock archiveColdState');
  assert.ok(hot(gateway, job.job.jobId), 'the task is still hot in the ledger');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot', 'the ledger row stays in the hot partition');
  assert.ok(workbenchHas(gateway, job.job.jobId), 'the task remains visible in the workbench');
});

// =================================================================================================
// 2. JSON reconcile still archives by the 24h coldRetentionDays rule (compatibility).
// =================================================================================================
test('2: JSON reconcile still performs the 24h archiveColdState and moves an old terminal task cold', async t => {
  const root = newRoot(t, 'json-compat');
  let clock = Date.now();
  const gateway = new RemoteAgentGateway({
    stateDirectory: join(root, 'state'), storageBackend: 'json', workbench: {}, remotes: {}, pollIntervalMs: 60_000,
  }, { now: () => clock });
  t.after(() => gateway.close());
  await settle();

  let archiveCalls = 0;
  const realArchive = gateway.archiveColdState.bind(gateway);
  (gateway as any).archiveColdState = (...args: unknown[]) => { archiveCalls += 1; return (realArchive as any)(...args); };

  const job = completedJob(gateway.ledger, { origin: 'sess-json', clientRequestId: 'json-old' });
  clock += 25 * 3600 * 1000;
  await gateway.reconcile();

  assert.ok(archiveCalls >= 1, 'JSON reconcile runs archiveColdState');
  assert.ok(!hot(gateway, job.job.jobId), 'the old terminal task left the hot ledger');
  assert.ok(existsSync(join(root, 'state', 'gateway-archive.json')), 'the cold archive file was written');
  const view = await gateway.invoke('execution_get', { originSessionId: 'sess-json', jobId: job.job.jobId }) as any;
  assert.equal(view.executionStatus, 'completed', 'the archived task is still readable through execution_get');
});

// =================================================================================================
// 3. A local child session moved into the archive hides its terminal task; survives a restart.
// =================================================================================================
test('3: a local child session moved to sessions-archive hides its terminal task (cold, workbench-hidden, execution_get readable) and stays hidden after restart', async t => {
  const root = newRoot(t, 'child-archive');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-parent-3');            // parent origin stays live
  liveSession(archiveDir, 'session-child-3');              // child session physically archived
  const stateDir = join(root, 'state');
  const scan = { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir, intervalMs: DAY };

  const gateway = sqliteGateway(t, { stateDirectory: stateDir, sessionArchiveScan: scan });
  await settle();
  const job = completedJob(gateway.ledger, { origin: 'session-parent-3', sessionId: 'session-child-3', taskId: 'task-child-3' });
  // A wrapper row so the A2A task list / wrapper hiding path is exercised too.
  (gateway as any).state.jobs.push({
    remote: 'wsl', originSessionId: 'session-parent-3', taskId: 'task-child-3', contextId: 'ctx-3', cwd: '/w',
    ledgerJobId: job.job.jobId, attemptId: job.attempt.attemptId,
    task: { id: 'task-child-3', contextId: 'ctx-3', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: new Date().toISOString(),
  });
  (gateway as any).save(); gateway.flush();

  const stats = await gateway.scanArchivedSessions();
  assert.equal(stats.scanned, true);
  assert.ok(stats.hiddenLedgerJobs >= 1, 'the terminal job was hidden');
  assert.ok(stats.hiddenWrapperJobs >= 1, 'the wrapper row was hidden');
  assert.ok(!hot(gateway, job.job.jobId), 'job dropped from hot ledger memory');
  assert.equal(partitionOf(gateway, job.job.jobId), 'cold', 'job moved to the cold partition');
  assert.ok(!workbenchHas(gateway, job.job.jobId), 'workbenchList no longer returns the hidden task');
  assert.equal((gateway as any).state.jobs.length, 0, 'wrapper removed from hot memory');
  const view = await gateway.invoke('execution_get', { originSessionId: 'session-parent-3', jobId: job.job.jobId }) as any;
  assert.equal(view.executionStatus, 'completed', 'execution_get still reads the cold task');

  await gateway.close();
  const restarted = sqliteGateway(t, { stateDirectory: stateDir, sessionArchiveScan: scan });
  await settle();
  assert.equal((restarted as any).ledger.readonlyState().jobs[job.job.jobId], undefined, 'cold task not loaded into hot memory after restart');
  assert.ok(!workbenchHas(restarted, job.job.jobId), 'the restarted gateway still hides the task');
  const view2 = await restarted.invoke('execution_get', { originSessionId: 'session-parent-3', jobId: job.job.jobId }) as any;
  assert.equal(view2.executionStatus, 'completed', 'execution_get still reads the cold task after restart');
});

// =================================================================================================
// 4. Parent origin archived: terminal children hidden, running / pending request / open ticket kept.
// =================================================================================================
test('4: archiving the parent origin hides terminal children but protects running, pending-process-request and open-ticket tasks', async t => {
  const root = newRoot(t, 'parent-archive');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  mkdirSync(sessionsDir, { recursive: true });             // the live tree exists but is empty
  liveSession(archiveDir, 'session-parent-4');             // parent origin physically archived
  const gateway = sqliteGateway(t, { stateDirectory: join(root, 'state'), sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir } });
  await settle();

  const plain = completedJob(gateway.ledger, { origin: 'session-parent-4', taskId: 'plain' });
  const running = workingJob(gateway.ledger, { origin: 'session-parent-4' });
  const withRequest = completedJob(gateway.ledger, { origin: 'session-parent-4', taskId: 'with-request' });
  const withTicket = completedJob(gateway.ledger, { origin: 'session-parent-4', taskId: 'with-ticket' });

  // A pending process request keeps `withRequest` hot.
  const nowIso = new Date().toISOString();
  (gateway as any).state.processRequests.push({
    requestId: 'pr-4', jobId: withRequest.job.jobId, attemptId: withRequest.attempt.attemptId, sessionId: 'sess',
    kind: 'plan', planContent: 'do the thing', status: 'pending', createdAt: nowIso,
    deadlineAt: new Date(Date.now() + 3600_000).toISOString(), updatedAt: nowIso,
  });
  // An open (not closed) ticket keeps `withTicket` hot.
  await gateway.invoke('ticket_open', { originSessionId: 'session-parent-4', jobId: withTicket.job.jobId, roleId: 'role', caseId: 'case-4' });

  await gateway.scanArchivedSessions();

  assert.ok(!hot(gateway, plain.job.jobId), 'the plain terminal child is hidden');
  assert.equal(partitionOf(gateway, plain.job.jobId), 'cold');
  assert.ok(!workbenchHas(gateway, plain.job.jobId), 'workbench hides the plain terminal child');

  assert.ok(hot(gateway, running.job.jobId), 'a running task is protected');
  assert.ok(hot(gateway, withRequest.job.jobId), 'a task with a pending process request is protected');
  assert.ok(hot(gateway, withTicket.job.jobId), 'a task with an open ticket is protected');
  for (const kept of [running, withRequest, withTicket]) {
    assert.equal(partitionOf(gateway, kept.job.jobId), 'hot', 'protected task stays in the hot partition');
    assert.ok(workbenchHas(gateway, kept.job.jobId), 'protected task stays visible');
  }
});

// =================================================================================================
// 5. Remote-node backend session is never treated as "missing locally" while the origin is live.
// =================================================================================================
test('5: a remote-node backend session is never hidden while its local origin is live, and hides once the origin is archived', async t => {
  const root = newRoot(t, 'remote-node');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-local-origin-5');
  const gateway = sqliteGateway(t, { stateDirectory: join(root, 'state'), sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir } });
  await settle();
  // A configured non-loopback remote (mutated in place so the initial reconcile does not probe the network).
  ((gateway as any).config.remotes as Record<string, unknown>)['wsl-remote'] = { url: 'http://10.0.0.5:3466', token: 'x' };

  const job = completedJob(gateway.ledger, { origin: 'session-local-origin-5', remote: 'wsl-remote', sessionId: 'session-remote-child-5' });
  const first = await gateway.scanArchivedSessions();
  assert.equal(first.scanned, true);
  assert.equal(first.hiddenLedgerJobs, 0, 'remote backend session is not hidden while the local origin is live');
  assert.ok(hot(gateway, job.job.jobId), 'the remote-node task stays hot');
  assert.ok(workbenchHas(gateway, job.job.jobId), 'the remote-node task stays visible');

  // Now the local origin itself is moved into the archive.
  liveSession(archiveDir, 'session-local-origin-5');
  await gateway.scanArchivedSessions();
  assert.ok(!hot(gateway, job.job.jobId), 'once the local origin is archived the task hides');
  assert.equal(partitionOf(gateway, job.job.jobId), 'cold');
});

// =================================================================================================
// 6. Non-DSH origins are never hidden and never resurrected from a cold archive.
// =================================================================================================
test('6: non-DSH origins (rsi-cli, superagent-*) are never hidden or resurrected from the cold archive', async t => {
  const root = newRoot(t, 'non-dsh');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-unrelated');
  let clock = Date.now() + 3600_000;
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'), sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir },
  }, { now: () => clock });
  await settle();

  const rsiOld = completedJob(gateway.ledger, { origin: 'rsi-cli', taskId: 'rsi-old' });
  // A terminal rsi-cli task that the OLD archiveColdState already moved cold — must NOT be resurrected.
  gateway.archiveColdState(0);
  assert.equal(partitionOf(gateway, rsiOld.job.jobId), 'cold', 'the old rsi-cli task is cold before the scan');
  // Live-session-less non-DSH tasks created after the old archive must stay hot.
  const rsiHot = completedJob(gateway.ledger, { origin: 'rsi-cli', taskId: 'rsi-hot' });
  const superagentHot = completedJob(gateway.ledger, { origin: 'superagent-pm', taskId: 'super-hot' });

  await gateway.scanArchivedSessions();

  assert.ok(hot(gateway, rsiHot.job.jobId), 'a live-session-less rsi-cli task stays hot');
  assert.ok(hot(gateway, superagentHot.job.jobId), 'a superagent task stays hot');
  assert.equal(partitionOf(gateway, rsiOld.job.jobId), 'cold', 'the old cold rsi-cli task is NOT resurrected');
  assert.ok(!hot(gateway, rsiOld.job.jobId), 'the old cold rsi-cli task stays out of hot memory');
});

// =================================================================================================
// 7. Reversible restore: a cold task whose DSH session reappears is restored and persists across restart.
// =================================================================================================
test('7: an old cold-archived task is restored to hot when its DSH session reappears, and stays visible after restart with a complete attemptsByJob index', async t => {
  const root = newRoot(t, 'restore');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  const stateDir = join(root, 'state');
  const scan = { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir };
  let clock = Date.now() + 3600_000;
  const gateway = sqliteGateway(t, { stateDirectory: stateDir, sessionArchiveScan: scan }, { now: () => clock });
  await settle();

  const job = completedJob(gateway.ledger, { origin: 'session-restore-7', taskId: 'restore-7' });
  // Simulate a legacy cold archive with no session-archive marker.
  gateway.archiveColdState(0);
  assert.equal(partitionOf(gateway, job.job.jobId), 'cold', 'the task is cold before the session returns');
  assert.ok(!workbenchHas(gateway, job.job.jobId));

  // The DSH session reappears in the live tree (and is not in the archive).
  liveSession(sessionsDir, 'session-restore-7');
  const stats = await gateway.scanArchivedSessions();
  assert.ok(stats.restoredLedgerJobs >= 1, 'the cold task was restored');
  assert.ok(hot(gateway, job.job.jobId), 'the restored task is hot in memory');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot', 'the restored task is in the hot partition');
  assert.ok(workbenchHas(gateway, job.job.jobId), 'the restored task is visible again');
  const restoredRecord = gateway.ledger.readonlyState().jobs[job.job.jobId]!;
  assert.equal((restoredRecord as any).sessionArchivedAt, undefined, 'the session-archive marker is cleared');
  assert.equal((restoredRecord as any).archiveReason, undefined, 'the archive reason is cleared');
  const index = (gateway.ledger as any).attemptsByJob.get(job.job.jobId) as Set<string>;
  assert.ok(index && index.has(job.attempt.attemptId), 'attemptsByJob contains the restored attempt');

  await gateway.close();
  const restarted = sqliteGateway(t, { stateDirectory: stateDir, sessionArchiveScan: scan }, { now: () => clock });
  await settle();
  assert.ok(hot(restarted, job.job.jobId), 'the restored task survives a restart as hot');
  assert.ok(workbenchHas(restarted, job.job.jobId), 'the restored task is still visible after restart');
  const index2 = (restarted.ledger as any).attemptsByJob.get(job.job.jobId) as Set<string>;
  assert.ok(index2 && index2.has(job.attempt.attemptId), 'attemptsByJob is rebuilt after restart');
  const view = await restarted.invoke('execution_get', { originSessionId: 'session-restore-7', jobId: job.job.jobId }) as any;
  assert.equal(view.executionStatus, 'completed');
});

// =================================================================================================
// 8. Fail-safe: a missing sessionsDir skips the round and hides nothing.
// =================================================================================================
test('8: a missing sessionsDir makes the scanner fail safe (scanned: false, zero hides, no data loss)', async t => {
  const root = newRoot(t, 'failsafe');
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionArchiveScan: { enabled: true, sessionsDir: join(root, 'does-not-exist'), sessionsArchiveDir: join(root, 'sessions-archive') },
  });
  await settle();

  const job = completedJob(gateway.ledger, { origin: 'session-missing-dir', taskId: 'keep-me' });
  const stats = await gateway.scanArchivedSessions();
  assert.equal(stats.scanned, false, 'the round is skipped');
  assert.ok(stats.skippedReason, 'a skip reason is reported');
  assert.equal(stats.hiddenLedgerJobs, 0, 'nothing was hidden');
  assert.ok(hot(gateway, job.job.jobId), 'the task is untouched');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot', 'the task stays hot');
});

// =================================================================================================
// 9. 24h cadence: first reconcile scans immediately, then only after the interval elapses.
// =================================================================================================
test('9: reconcile scans immediately on first run, not again within intervalMs, then again after it elapses', async t => {
  const root = newRoot(t, 'cadence');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-active-9');
  const interval = 1000;
  let clock = Date.now();
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir, intervalMs: interval },
  }, { now: () => clock });
  await settle();
  completedJob(gateway.ledger, { origin: 'session-active-9', sessionId: 'session-active-9', taskId: 'cadence-task' });
  // The very first reconcile (scheduled in the constructor) scanned immediately.
  assert.notEqual((gateway as any).lastSessionArchiveScanAt, 0, 'the first reconcile scanned immediately');

  let scans = 0;
  const realScan = gateway.scanArchivedSessions.bind(gateway);
  (gateway as any).scanArchivedSessions = async () => { scans += 1; return realScan(); };

  // Force the "first immediate scan" branch explicitly, and confirm one scan runs.
  (gateway as any).lastSessionArchiveScanAt = 0;
  await gateway.reconcile();
  assert.equal(scans, 1, 'a fresh schedule scans on the next reconcile');

  await gateway.reconcile();
  assert.equal(scans, 1, 'no re-scan within the interval');

  clock += interval + 5;
  await gateway.reconcile();
  assert.equal(scans, 2, 'a scan runs once the interval elapses');
});

// =================================================================================================
// 10 (S7.1 / M1). A disabled scan is a hard no-op even with a real sessionsDir and an archived session.
// =================================================================================================
test('10 (S7.1): sessionArchiveScan.enabled=false is a hard no-op — zero hides in scanArchivedSessions and reconcile', async t => {
  const root = newRoot(t, 'disabled');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  mkdirSync(sessionsDir, { recursive: true });
  liveSession(archiveDir, 'session-archived-10');           // physically archived: would be hidden if scanning
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionArchiveScan: { enabled: false, sessionsDir, sessionsArchiveDir: archiveDir },
  });
  await settle();
  const job = completedJob(gateway.ledger, { origin: 'session-archived-10', taskId: 'no-hide-10' });

  const stats = await gateway.scanArchivedSessions();
  assert.equal(stats.scanned, false, 'disabled => scanned stays false');
  assert.match(String(stats.skippedReason), /disabled/, 'skip reason names the disabled config');
  assert.equal(stats.hiddenLedgerJobs, 0, 'nothing hidden');
  assert.equal(stats.restoredLedgerJobs, 0, 'nothing restored');
  assert.ok(hot(gateway, job.job.jobId), 'the task is untouched by the explicit scan');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot');

  await gateway.reconcile();
  assert.ok(hot(gateway, job.job.jobId), 'reconcile never hides while the scan is disabled');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot', 'reconcile leaves the row hot');
});

// =================================================================================================
// 11 (S7.2). computeHideSessionJobIds: a hot child keeps a (would-be-hidden) parent hot (fixed point).
// =================================================================================================
test('11 (S7.2): computeHideSessionJobIds keeps a terminal parent hot while an active hot child still points at it', () => {
  const ctx: SessionArchiveContext = {
    activeSessions: new Set(['session-child-live']),
    archivedSessions: new Set(['session-parent-archived']),
    isLocalRemote: () => true,
    isLocalOrigin: () => true,
  };
  const jobs = [
    { jobId: 'parent', originSessionId: 'session-parent-archived', terminal: true, protectedByActivity: false },
    { jobId: 'child', originSessionId: 'session-child-live', terminal: true, protectedByActivity: false, parentJobId: 'parent' },
  ];
  // The parent alone would hide (archived origin); the active child is not hidden and pins its parent hot.
  assert.equal(shouldHideSessionJob(jobs[0], ctx), true, 'parent would hide on its own');
  assert.equal(shouldHideSessionJob(jobs[1], ctx), false, 'active child is not hidden');
  const hide = computeHideSessionJobIds(jobs, ctx);
  assert.equal(hide.has('parent'), false, 'the parent stays hot so the hot child is never orphaned');
  assert.equal(hide.has('child'), false, 'the active child is never hidden');
});

// =================================================================================================
// 12 (S7.3, pure). computeRestoreSessionJobIds drags a still-cold parent back with its restored child.
// =================================================================================================
test('12 (S7.3 pure): computeRestoreSessionJobIds restores a cold parent together with its restored child', () => {
  const ctx: SessionArchiveContext = {
    activeSessions: new Set(['session-child-live']),
    archivedSessions: new Set(),
    isLocalRemote: () => false,   // non-local remote: a cold backend session is never treated as missing locally
    isLocalOrigin: () => false,   // non-local origin: the child is restored only via its live backend session
  };
  const jobs = [
    { jobId: 'child', originSessionId: 'session-remote-origin', backendSessionId: 'session-child-live', remote: 'wsl', terminal: true, protectedByActivity: false, parentJobId: 'parent' },
    { jobId: 'parent', originSessionId: 'session-remote-origin', backendSessionId: 'session-parent-cold', remote: 'wsl', terminal: true, protectedByActivity: false },
  ];
  assert.equal(shouldRestoreSessionJob(jobs[0], ctx), true, 'child restored via its live backend session');
  assert.equal(shouldRestoreSessionJob(jobs[1], ctx), false, 'parent is not restored on its own');
  const restore = computeRestoreSessionJobIds(jobs, ctx);
  assert.ok(restore.has('child'), 'the child is restored');
  assert.ok(restore.has('parent'), 'the cold parent is pulled back hot to avoid a hot-child -> cold-parent ref');
});

// =================================================================================================
// 13 (S7.3, SQLite). Real DB: restoring a cold child also rehydrates its still-cold parent into hot.
// =================================================================================================
test('13 (S7.3 sqlite): restoring a cold child also moves its still-cold parent back to the hot partition', async t => {
  const root = newRoot(t, 'parent-restore');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-child-live-13');       // the child's backend session is live again
  let clock = Date.now() + 3600_000;                       // a clock ahead of real job creation so archiveColdState(0) bites
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionHosts: { codex: { kind: 'codex' } },
    remotes: { 'wsl-local': { url: 'http://127.0.0.1:3466', token: 'x' } },
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir },
  }, { now: () => clock });
  await settle();
  // Bind the shared origin to a codex host (fail-closed => non-local), so the restore is driven solely by
  // the child's live backend session, not by the origin appearing in activeSessions.
  (gateway as any).sessions.store.state.bindings.push({ originSessionId: 'session-family-13', host: 'codex' });

  const parent = completedJob(gateway.ledger, { origin: 'session-family-13', remote: 'wsl-local', sessionId: 'session-parent-cold-13', taskId: 'parent-13' });
  const prepared = gateway.ledger.prepare({
    originSessionId: 'session-family-13', targetSnapshot: { targetId: 'target-x', provider: 'a2a' },
    input: { prompt: 'child-13' }, parentJobRef: { sourceId: gateway.ledger.sourceId, jobId: parent.job.jobId }, parentAttemptId: parent.attempt.attemptId,
  });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', remote: 'wsl-local', taskId: 'child-13', sessionId: 'session-child-live-13' }, { executionStatus: 'working' });
  gateway.ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed', resultSummary: 'done' });

  gateway.archiveColdState(0);
  assert.equal(partitionOf(gateway, parent.job.jobId), 'cold', 'the parent starts cold');
  assert.equal(partitionOf(gateway, prepared.job.jobId), 'cold', 'the child starts cold');

  const stats = await gateway.scanArchivedSessions();
  assert.ok(stats.restoredLedgerJobs >= 2, 'both the child and its cold parent were restored');
  assert.ok(hot(gateway, prepared.job.jobId), 'the child is hot again');
  assert.equal(partitionOf(gateway, prepared.job.jobId), 'hot', 'child moved to the hot partition');
  assert.ok(hot(gateway, parent.job.jobId), 'the cold parent is hot again (no dangling hot-child -> cold-parent ref)');
  assert.equal(partitionOf(gateway, parent.job.jobId), 'hot', 'parent moved to the hot partition');
});

// =================================================================================================
// 14 (S7.4). isLocalDshOrigin fails closed for a bound host with no url; the task is never hidden.
// =================================================================================================
test('14 (S7.4): isLocalDshOrigin fails closed for a missing/no-url bound host and the task is not hidden', async t => {
  // Pure classification: a codex host (no url) or a removed alias is treated as remote (fail-closed).
  assert.equal(isLocalDshOrigin('session-x', 'codex', { codex: { kind: 'codex' } }), false);
  assert.equal(isLocalDshOrigin('session-x', 'removed-host', {}), false);
  assert.equal(isLocalDshOrigin('session-x', undefined, {}), true, 'no binding => default local');
  assert.equal(isLocalDshOrigin('session-x', 'dsh', { dsh: { url: 'http://127.0.0.1:1' } }), true, 'loopback binding => local');

  // Integration: a real SQLite gateway bound to a codex host must not hide a terminal task whose
  // `session-*` origin is simply absent from the live tree.
  const root = newRoot(t, 'codex-binding');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-live-14');             // keep the round non-empty / not skipped
  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionHosts: { codex: { kind: 'codex' } },
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir },
  });
  await settle();
  (gateway as any).sessions.store.state.bindings.push({ originSessionId: 'session-codex-14', host: 'codex' });
  const job = completedJob(gateway.ledger, { origin: 'session-codex-14', taskId: 'codex-task-14' });

  const stats = await gateway.scanArchivedSessions();
  assert.equal(stats.scanned, true);
  assert.equal(stats.hiddenLedgerJobs, 0, 'a codex-bound (no url) origin is treated as remote, not hidden');
  assert.ok(hot(gateway, job.job.jobId), 'the codex-bound task stays hot');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot');
});

// =================================================================================================
// 15 (S7.5). Both roots readable but with zero session-* dirs is a layout-change fail-safe skip.
// =================================================================================================
test('15 (S7.5): empty live+archive roots fail safe (scanned:false, zero hides) instead of hiding everything', async t => {
  const root = newRoot(t, 'empty-layout');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });              // both readable, both empty of session-* dirs

  const direct = await scanDshSessionDirs(sessionsDir, archiveDir);
  assert.equal(direct.ok, false, 'the scanner refuses an empty layout');
  assert.match(String(direct.reason), /no DSH session directories/, 'reason explains the fail-safe');

  const gateway = sqliteGateway(t, {
    stateDirectory: join(root, 'state'),
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir },
  });
  await settle();
  const job = completedJob(gateway.ledger, { origin: 'session-layout-15', taskId: 'keep-15' });
  const stats = await gateway.scanArchivedSessions();
  assert.equal(stats.scanned, false, 'the round is skipped');
  assert.match(String(stats.skippedReason), /no DSH session directories/, 'the skip reason is surfaced');
  assert.equal(stats.hiddenLedgerJobs, 0, 'nothing is hidden on a layout-change fail-safe');
  assert.ok(hot(gateway, job.job.jobId), 'the task is untouched');
  assert.equal(partitionOf(gateway, job.job.jobId), 'hot');
});

// =================================================================================================
// 16 (S7.6). restoreWrapperJobRows de-dupe: a pre-existing hot wrapper row with the same natural key
// does not cause an error or a duplicate when the cold copy is restored.
// =================================================================================================
test('16 (S7.6): restoring a cold wrapper row when a hot row with the same natural key exists does not duplicate or throw', async t => {
  const root = newRoot(t, 'wrapper-dedup');
  const sessionsDir = join(root, 'sessions'), archiveDir = join(root, 'sessions-archive');
  liveSession(sessionsDir, 'session-live-16');
  const gateway = sqliteGateway(t, { stateDirectory: join(root, 'state'), sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir: archiveDir } });
  await settle();

  const job = completedJob(gateway.ledger, { origin: 'session-live-16', taskId: 'dedup-16' });
  const wrapper = {
    remote: 'wsl', originSessionId: 'session-live-16', taskId: 'dedup-16', contextId: 'ctx-16', cwd: '/w',
    ledgerJobId: job.job.jobId, attemptId: job.attempt.attemptId,
    task: { id: 'dedup-16', contextId: 'ctx-16', status: { state: 'TASK_STATE_COMPLETED' } }, checkedAt: new Date().toISOString(),
  };
  (gateway as any).state.jobs.push({ ...wrapper });
  (gateway as any).save(); gateway.flush();

  const storage = (gateway as any).storage;
  const hidden = storage.hideJobsForArchivedSessions({ ledgerJobIds: [job.job.jobId], nowIso: new Date().toISOString() });
  assert.ok(hidden.hiddenLedgerJobs >= 1 && hidden.hiddenWrapperJobs >= 1, 'the ledger job + wrapper moved cold');

  // The wrapper is still in memory; flush it back so a HOT row with the same natural key exists again.
  (gateway as any).dirty = true;
  gateway.flush();
  const db = storage.db;
  const count = (sql: string) => Number(db.get(sql, 'session-live-16', 'wsl', 'dedup-16')?.c ?? 0);
  const hotBefore = count("SELECT COUNT(*) AS c FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NULL");
  const coldBefore = count("SELECT COUNT(*) AS c FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NOT NULL");
  assert.equal(hotBefore, 1, 'a hot wrapper row exists before restore');
  assert.equal(coldBefore, 1, 'a cold wrapper row exists before restore');

  // Restoring the cold job must not throw and must not create a second hot row.
  const restored = storage.restoreColdJobs([job.job.jobId]);
  assert.ok(restored.ledger.length >= 1, 'the ledger job was rehydrated');
  assert.equal(restored.wrapperJobs.length, 0, 'the already-hot wrapper is not re-inserted');
  assert.equal(count("SELECT COUNT(*) AS c FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NULL"), 1, 'still exactly one hot wrapper row');
  assert.equal(count("SELECT COUNT(*) AS c FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NOT NULL"), 0, 'the cold duplicate was removed');
});
