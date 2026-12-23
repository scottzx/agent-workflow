/**
 * PR-C3: the unified `gateway.sqlite` storage backend and the {@link JobLedger} delta backend.
 *
 * These tests exercise the real SQLite backend end-to-end (not a mock): auto-import of a JSON state
 * directory, a full gateway lifecycle that survives a restart, logical hot/cold archiving on one
 * database, cold idempotent replay and cold reads, atomic rehydration, fail-closed transactions,
 * a lossless export→JSON round-trip, a clean default-`json` stderr, and a write-path benchmark.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway, serveA2AGateway } from '../src/a2a/gateway.js';
import { SessionDelivery } from '../src/a2a/session-delivery.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import { openGatewaySqlite } from '../src/a2a/sqlite-db.js';
import { exportSqliteToJson } from '../src/a2a/sqlite-migration.js';
import { buildRowValues, gatewayTable, insertSql, rowToRecord } from '../src/a2a/sqlite-schema.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { testCapacity } from './capacity-fixture.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

const execFileAsync = promisify(execFile);

// -------------------------------------------------------------------------------------------------
// A fake A2A host that completes promptly, and a simple DSH session sink that accepts admissions.
// -------------------------------------------------------------------------------------------------
class CompletingBackend implements A2ABackend {
  readonly runs: string[] = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `sess-${this.runs.length + 1}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> { this.runs.push(prompt); return { outcome: 'completed', text: prompt }; }
  async close() { return { processReleased: true as const, acp: false }; }
  async status() { return { attached: true, activeTurn: false }; }
}

/**
 * A fake A2A host whose task stays WORKING until the test calls `finish(run)`, so a test can drive the
 * exact WORKING -> COMPLETED transition (and inspect what the gateway persisted between the two states).
 */
class ControllableBackend implements A2ABackend {
  readonly runs: Array<{ prompt: string; finish: (result: A2ARunResult) => void }> = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `sess-${this.runs.length + 1}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise<A2ARunResult>((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ prompt, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
  async close() { return { processReleased: true as const, acp: false }; }
  async status() { return { attached: true, activeTurn: false }; }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections(); await done;
}

/** A DSH host stand-in that acknowledges every admission (used to prove the unified session queue works). */
async function startSessionSink(t: TestContext): Promise<{ url: string; calls: number[] }> {
  const calls: number[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { rpcId?: string };
      calls.push(1);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  const url = await listen(server);
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { url, calls };
}

async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean, deadlineMs = 8000): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) throw new Error('test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

type GatewayConfig = ConstructorParameters<typeof RemoteAgentGateway>[0];
type GatewayOptions = ConstructorParameters<typeof RemoteAgentGateway>[1];

interface HostFixture { root: string; backend: A2ABackend; config: GatewayConfig; gateways: Set<RemoteAgentGateway>; server: Server; newGateway: (input?: Partial<GatewayConfig>, options?: GatewayOptions) => RemoteAgentGateway }

/** A gateway fixture backed by a real fake A2A host, defaulting to storageBackend 'sqlite'. */
async function hostFixture(t: TestContext, sessionUrl?: string, backend: A2ABackend = new CompletingBackend()): Promise<HostFixture> {
  const root = mkdtempSync(join(tmpdir(), 'gw-sqlite-'));
  const capacity = testCapacity(root);
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(server);
  host = await createA2AServer({ backend, capacity, publicUrl: url, stateDirectory: join(root, 'host'), token: 'host-token', defaultAgentPreset: 'coding' });
  const config: GatewayConfig = {
    stateDirectory: join(root, 'client'), port: 0, remotes: { wsl: { url, token: 'host-token' } }, pollIntervalMs: 50,
    capacityDirectory: capacity.directory, storageBackend: 'sqlite',
    ...(sessionUrl ? { sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: sessionUrl, timeoutMs: 2000 }) } } : {}),
  };
  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => { for (const gw of gateways) await gw.close(); await host.close(); await stop(server); rmSync(root, { recursive: true, force: true }); });
  return { root, backend, config, gateways, server, newGateway: (input = {}, options = {}) => {
    const gw = new RemoteAgentGateway({ ...config, ...input }, options); gateways.add(gw); return gw;
  } };
}

const stateDbPath = (dir: string): string => join(dir, 'gateway.sqlite');
const readPartitions = (dbPath: string, table: string): Array<{ id: string; partition: string; archivedAt: string | null }> => {
  const db = openGatewaySqlite(dbPath, { readOnly: true, securePermissions: false });
  try {
    const idColumn = table === 'ledger_jobs' ? 'job_id' : table === 'ledger_attempts' ? 'attempt_id' : 'sequence';
    return db.all(`SELECT ${idColumn} AS id, partition AS partition, archived_at AS archivedAt FROM ${table}`)
      .map(row => ({ id: String(row.id), partition: String(row.partition), archivedAt: row.archivedAt === null ? null : String(row.archivedAt) }));
  } finally { db.close(); }
};

const TERMINAL_JOB_TARGET = { targetId: 'target-x', provider: 'a2a' };
function makeCompletedJob(ledger: JobLedger, origin: string, clientRequestId?: string) {
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: `task ${clientRequestId ?? ''}` }, ...(clientRequestId ? { clientRequestId } : {}) });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: `run-${prepared.attempt.attemptId}` }, { executionStatus: 'working' });
  ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed', resultSummary: 'done' });
  return prepared;
}

// =================================================================================================
// 1. Auto one-time import + source read-only + corrupt fail-closed
// =================================================================================================
test('1: one-time import of a JSON state directory into gateway.sqlite leaves the source byte-identical and serves hot/cold jobs, idempotency keys and the session queue', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Build a genuine JSON ledger: one still-working hot job and one completed job that will move cold.
  const builder = new JobLedger(undefined, () => {});
  const hotJob = builder.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'hot' }, clientRequestId: 'hot-req' });
  builder.markDispatching(hotJob.attempt.attemptId);
  builder.accept(hotJob.attempt.attemptId, { provider: 'a2a', taskId: 'run-hot' }, { executionStatus: 'working' });
  const coldJob = makeCompletedJob(builder, 'origin', 'cold-req');
  const farFuture = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  const coldPlan = builder.planColdArchive(farFuture, {});
  builder.commitColdArchive(coldPlan.jobIds);
  const hotLedger = builder.snapshot();
  assert.ok(hotLedger.jobs[hotJob.job.jobId], 'hot job stays in the hot ledger');
  assert.ok(!hotLedger.jobs[coldJob.job.jobId], 'cold job left the hot ledger');

  // A real session-delivery.json with a binding + a pending delivery (fingerprint computed by the store).
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 500 }) };
  const sessionStore = new SessionDelivery(dir, hosts, { storageBackend: 'json' });
  sessionStore.bind({ originSessionId: 'origin', host: 'dsh', sessionId: 'sess-1' });
  sessionStore.enqueue({ originSessionId: 'origin', messageId: 'msg-1', text: 'queued' });
  await sessionStore.close();

  writeFileSync(join(dir, 'gateway.json'), JSON.stringify({ version: 2, jobs: [], notices: [], ledger: hotLedger }), 'utf8');
  writeFileSync(join(dir, 'gateway-archive.json'), JSON.stringify({
    version: 1, jobs: [], notices: [], cancellations: {}, pptRuns: {}, reportRuns: {},
    ledgerJobs: coldPlan.jobs, ledgerAttempts: coldPlan.attempts, ledgerEvents: coldPlan.events, ledgerRequests: coldPlan.requests,
    archivedAt: new Date().toISOString(),
  }), 'utf8');
  writeFileSync(join(dir, 'gateway-archived-requests.json'), JSON.stringify({ version: 1, requests: coldPlan.requests, archivedAt: new Date().toISOString() }), 'utf8');

  const files = ['gateway.json', 'gateway-archive.json', 'gateway-archived-requests.json', 'session-delivery.json'];
  const before = new Map(files.map(name => [name, readFileSync(join(dir, name))]));

  const gateway = new RemoteAgentGateway({ stateDirectory: dir, remotes: {}, sessionHosts: hosts, storageBackend: 'sqlite' });
  t.after(() => gateway.close());
  assert.ok(existsSync(stateDbPath(dir)), 'gateway.sqlite is created by the import');

  // Source files are byte-identical (the import never mutates them).
  for (const name of files) assert.deepEqual(readFileSync(join(dir, name)), before.get(name), `${name} must be untouched`);

  // Hot and cold ledger jobs, plus cold idempotent replay, are all served from the single database.
  const hotView = await gateway.invoke('execution_get', { originSessionId: 'origin', jobId: hotJob.job.jobId }) as any;
  assert.equal(hotView.executionStatus, 'working');
  const coldView = await gateway.invoke('execution_get', { originSessionId: 'origin', jobId: coldJob.job.jobId }) as any;
  assert.equal(coldView.executionStatus, 'completed');
  const coldReplay = gateway.ledger.replay({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'task cold-req' }, clientRequestId: 'cold-req' });
  assert.equal(coldReplay?.idempotent, true);
  assert.equal(coldReplay?.attempt.attemptId, coldJob.attempt.attemptId);

  // Session binding + pending delivery survived the import.
  const binding = await gateway.invoke('session_binding_get', { originSessionId: 'origin' }) as any;
  assert.equal(binding.bound, true);
  const delivery = await gateway.invoke('session_delivery_get', { originSessionId: 'origin', messageId: 'msg-1' }) as any;
  assert.equal(delivery.messageId, 'msg-1');
  assert.ok(['pending', 'dispatching', 'retrying', 'unknown', 'accepted'].includes(delivery.status), 'the imported delivery is retrievable');

  // Corrupt archive: the import fails closed and leaves no target database.
  const badDir = mkdtempSync(join(tmpdir(), 'gw-import-bad-'));
  t.after(() => rmSync(badDir, { recursive: true, force: true }));
  writeFileSync(join(badDir, 'gateway.json'), JSON.stringify({ version: 2, jobs: [], notices: [], ledger: hotLedger }), 'utf8');
  writeFileSync(join(badDir, 'gateway-archive.json'), '{ this is not json', 'utf8');
  assert.throws(() => new RemoteAgentGateway({ stateDirectory: badDir, remotes: {}, storageBackend: 'sqlite' }), /Cannot read gateway-archive\.json/);
  assert.ok(!existsSync(stateDbPath(badDir)), 'a failed import publishes no gateway.sqlite');
});

// =================================================================================================
// 2. Unified gateway.sqlite full lifecycle + restart recovery
// =================================================================================================
test('2: a full gateway lifecycle on gateway.sqlite (spawn, completion, inbox, session queue) survives a restart and produces only gateway.sqlite', async t => {
  const sink = await startSessionSink(t);
  const f = await hostFixture(t, sink.url);
  const gateway = f.newGateway();
  const first = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'origin', cwd: '/work', prompt: 'hello', agentPreset: 'coding' }) as any;
  assert.ok(first.taskId);
  await until(() => gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'origin', taskId: first.taskId }) as Promise<any>, view => view.state === 'TASK_STATE_COMPLETED');
  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId: 'origin' }) as any;
  assert.equal(inbox.notices.length, 1);
  const noticeId = inbox.notices[0].noticeId;

  // Session queue shares the same database and delivers through the sink.
  ((gateway as any).sessions).bind({ originSessionId: 'origin', host: 'dsh', sessionId: 'sess-1' });
  ((gateway as any).sessions).enqueue({ originSessionId: 'origin', messageId: 'msg-1', text: 'deliver me' });
  await until(async () => { await gateway.sessions.reconcile(); return gateway.sessions.get({ originSessionId: 'origin', messageId: 'msg-1' }); }, receipt => receipt.status === 'accepted');
  await gateway.close();

  assert.ok(existsSync(stateDbPath(f.root + '/client')), 'gateway.sqlite exists');
  assert.ok(!existsSync(join(f.root + '/client', 'session-delivery.sqlite')), 'no separate pilot session-delivery.sqlite is created');

  const restarted = f.newGateway();
  const view = await restarted.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'origin', taskId: first.taskId }) as any;
  assert.equal(view.state, 'TASK_STATE_COMPLETED');
  const inbox2 = await restarted.invoke('remote_agent_inbox', { originSessionId: 'origin' }) as any;
  assert.equal(inbox2.notices.length, 1);
  assert.equal(inbox2.notices[0].noticeId, noticeId);
  const binding = await restarted.invoke('session_binding_get', { originSessionId: 'origin' }) as any;
  assert.equal(binding.bound, true);
  const delivery = await restarted.invoke('session_delivery_get', { originSessionId: 'origin', messageId: 'msg-1' }) as any;
  assert.equal(delivery.status, 'accepted');

  // A case opened on the shared ledger also survives the restart.
  await restarted.invoke('case_open', { originSessionId: 'origin', caseId: 'case-1', goal: 'ship it' });
  await restarted.close();
  const third = f.newGateway();
  assert.equal(third.ledger.findCase('origin', 'case-1')?.goal, 'ship it');
});

// =================================================================================================
// 2b. M2 regression: an update() completion must persist a2a_jobs.task and a2a_notices to SQLite so a
//     graceful restart (remote gone) still serves the COMPLETED snapshot and the durable notice.
// =================================================================================================
test('2b: a polled WORKING->COMPLETED update() persists a2a_jobs.task and a2a_notices to SQLite and survives a restart with the remote offline', async t => {
  const backend = new ControllableBackend();
  const f = await hostFixture(t, undefined, backend);
  // A long poll interval keeps the background timer from racing the explicit reconcile() below.
  const gateway = f.newGateway({ pollIntervalMs: 60_000 });
  const spawned = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'origin', cwd: '/work', prompt: 'hello', agentPreset: 'coding' }) as any;
  assert.ok(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'].includes(spawned.state), 'the task is accepted but not yet finished');
  await until(async () => backend.runs.length, value => value === 1);
  // Drain the spawn's coalesced save (SAVE_COALESCE_MS=200) so the completion races against a clean slate,
  // not a pending timer that would incidentally flush the mutated state.
  await new Promise(resolve => setTimeout(resolve, 300));

  // The remote task advances to COMPLETED with a result body; reconcile() -> refresh() -> update() observes
  // it (ledger.observe returns persisted:true) and pushes the completion notice.
  backend.runs[0]!.finish({ outcome: 'completed', text: 'the final result body' });
  await gateway.reconcile();
  // Immediately, gracefully close: this is the durability boundary that must have flushed both tables.
  await gateway.close();

  // Restart with the remote no longer reachable, so the assertions can only be satisfied by persisted data.
  await stop(f.server);
  const restarted = f.newGateway({ pollIntervalMs: 60_000 });
  // 1. a2a_jobs.task: the COMPLETED snapshot survived, not the stale WORKING one.
  const view = await restarted.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'origin', taskId: spawned.taskId }) as any;
  assert.equal(view.state, 'TASK_STATE_COMPLETED', 'the persisted task advanced to COMPLETED');
  assert.equal(view.result, 'the final result body', 'the result body is intact');
  // 2. a2a_notices: the completion notice survived.
  const inbox = await restarted.invoke('remote_agent_inbox', { originSessionId: 'origin' }) as any;
  assert.equal(inbox.notices.length, 1, 'the completion notice is durable');
  assert.equal(inbox.notices[0].taskId, spawned.taskId);
  await restarted.close();
});

// =================================================================================================
// 2c. M2 regression: a refresh() remote failure must persist job.stale = true to a2a_jobs across a restart.
// =================================================================================================
test('2c: a failed refresh() persists job.stale = true to a2a_jobs so it survives a graceful restart', async t => {
  const backend = new ControllableBackend();
  const f = await hostFixture(t, undefined, backend);
  const gateway = f.newGateway({ pollIntervalMs: 60_000 });
  const spawned = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'origin', cwd: '/work', prompt: 'hello', agentPreset: 'coding' }) as any;
  await until(async () => backend.runs.length, value => value === 1);
  await new Promise(resolve => setTimeout(resolve, 300));

  // The remote goes away; the next poll cannot read it, so refresh() marks the job stale.
  await stop(f.server);
  await gateway.reconcile();
  await gateway.close();

  // Read the freshly-loaded job straight from the database: the persisted stale flag must be true. (Calling
  // remote_agent_get first would re-mark it stale in memory even if it had never been written, so inspect the
  // loaded record directly instead.)
  const restarted = f.newGateway({ pollIntervalMs: 60_000 });
  const persisted = ((restarted as any).state.jobs as Array<{ taskId: string; stale?: boolean }>).find(job => job.taskId === spawned.taskId);
  assert.ok(persisted, 'the job survived the restart');
  assert.equal(persisted!.stale, true, 'job.stale = true was persisted');
  await restarted.close();
});

// =================================================================================================
// 3. Logical archiveColdState on one database (two rounds, no ord collision, requests not hot-pinned)
// =================================================================================================
test('3: archiveColdState moves terminal jobs cold on one database, keeps live ones hot, and a second round never collides on the cold ord', async t => {
  const f = await hostFixture(t);
  const now = Date.now() + 10 * 24 * 3600 * 1000;
  const gateway = f.newGateway({ storageBackend: 'sqlite' }, { now: () => now });
  const oldTerminal = makeCompletedJob(gateway.ledger, 'origin', 'old-1');
  const liveWorking = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'live' }, clientRequestId: 'live-1' });
  gateway.ledger.markDispatching(liveWorking.attempt.attemptId);
  gateway.ledger.accept(liveWorking.attempt.attemptId, { provider: 'a2a', taskId: 'run-live' }, { executionStatus: 'working' });

  const round1 = gateway.archiveColdState(7);
  assert.equal(round1.archivedLedgerJobs, 1);
  assert.ok(!gateway.ledger.readonlyState().jobs[oldTerminal.job.jobId], 'cold job dropped from hot memory');
  assert.ok(gateway.ledger.readonlyState().jobs[liveWorking.job.jobId], 'working job stays hot');
  const cold1 = readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs');
  assert.equal(cold1.find(row => row.id === oldTerminal.job.jobId)?.partition, 'cold');
  assert.equal(cold1.find(row => row.id === liveWorking.job.jobId)?.partition, 'hot');

  // A second completed job archived afterwards must not collide on (partition='cold', ord).
  const second = makeCompletedJob(gateway.ledger, 'origin', 'old-2');
  const round2 = gateway.archiveColdState(7);
  assert.equal(round2.archivedLedgerJobs, 1);
  assert.equal(gateway.storageHealthy, true, 'the second cold archive must not raise a PK conflict');
  const cold2 = readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs').filter(row => row.partition === 'cold').map(row => row.id).sort();
  assert.deepEqual(cold2, [oldTerminal.job.jobId, second.job.jobId].sort());

  // A cold job's idempotency key is not pinned hot: replay still resolves it after archiving.
  const replay = gateway.ledger.replay({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'task old-1' }, clientRequestId: 'old-1' });
  assert.equal(replay?.idempotent, true);
  assert.equal(replay?.attempt.attemptId, oldTerminal.attempt.attemptId);
});

// =================================================================================================
// 4. Cold idempotent replay + cold reads after restart (cold job not in hot memory)
// =================================================================================================
test('4: after archiving and a restart the cold job is absent from hot memory yet replay, execution_get and execution_events return its full history', async t => {
  const f = await hostFixture(t);
  const now = Date.now() + 10 * 24 * 3600 * 1000;
  const gateway = f.newGateway({ storageBackend: 'sqlite' }, { now: () => now });
  const coldJob = makeCompletedJob(gateway.ledger, 'origin', 'cold-req');
  const eventsBefore = gateway.ledger.events('origin', coldJob.job.jobId).length;
  assert.ok(eventsBefore >= 3);
  gateway.archiveColdState(7);
  await gateway.close();

  const restarted = f.newGateway();
  assert.equal(restarted.ledger.readonlyState().jobs[coldJob.job.jobId], undefined, 'cold job is not loaded into hot memory');

  const replayed = restarted.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'task cold-req' }, clientRequestId: 'cold-req' });
  assert.equal(replayed.idempotent, true);
  assert.equal(replayed.attempt.attemptId, coldJob.attempt.attemptId, 'replay returns the original attempt, not a new job');

  const view = await restarted.invoke('execution_get', { originSessionId: 'origin', jobId: coldJob.job.jobId }) as any;
  assert.equal(view.executionStatus, 'completed');
  assert.equal(view.currentAttemptId, coldJob.attempt.attemptId);
  const events = await restarted.invoke('execution_events', { originSessionId: 'origin', jobId: coldJob.job.jobId }) as any;
  assert.equal(events.events.length, eventsBefore, 'cold event history is complete');
  assert.ok(events.events.some((event: any) => event.type === 'job.created'));
});

// =================================================================================================
// 5. Atomic cold-job rehydration (continue / parentJobRef / replacesJobRef)
// =================================================================================================
test('5: continuing a cold job atomically rehomes its rows to hot with no cold twin and appends the new attempt', async t => {
  const f = await hostFixture(t);
  const now = Date.now() + 10 * 24 * 3600 * 1000;
  const gateway = f.newGateway({ storageBackend: 'sqlite' }, { now: () => now });
  const coldJob = makeCompletedJob(gateway.ledger, 'origin', 'cold-continue');
  const coldEventIds = gateway.ledger.events('origin', coldJob.job.jobId).map(event => event.eventId);
  gateway.archiveColdState(7);
  assert.equal(readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs').find(row => row.id === coldJob.job.jobId)?.partition, 'cold');

  const continued = gateway.ledger.prepare({ originSessionId: 'origin', jobId: coldJob.job.jobId, targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'continue now' } });
  assert.equal(continued.idempotent, false);
  assert.notEqual(continued.attempt.attemptId, coldJob.attempt.attemptId);

  const jobs = readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs').filter(row => row.id === coldJob.job.jobId);
  assert.deepEqual(jobs.map(row => row.partition), ['hot'], 'exactly one hot row, no cold twin');
  const attempts = readPartitions(stateDbPath(f.root + '/client'), 'ledger_attempts');
  assert.ok(attempts.some(row => row.id === continued.attempt.attemptId && row.partition === 'hot'));
  const events = readPartitions(stateDbPath(f.root + '/client'), 'ledger_events');
  const coldEvents = readPartitions(stateDbPath(f.root + '/client'), 'ledger_events').filter(row => row.archivedAt !== null).map(row => row.id);
  assert.ok(!coldEvents.length, 'no cold event rows remain for the rehydrated job');
  assert.ok(events.filter(row => row.partition === 'hot').length > coldEventIds.length, 'old + new events are hot');

  // A new child referencing the (now hot) parent stays consistent across a restart.
  const child = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'child' },
    parentJobRef: { sourceId: gateway.ledger.sourceId, jobId: coldJob.job.jobId }, parentAttemptId: coldJob.attempt.attemptId });
  await gateway.close();
  const restarted = f.newGateway();
  const view = await restarted.invoke('execution_get', { originSessionId: 'origin', jobId: coldJob.job.jobId }) as any;
  assert.equal(view.currentAttemptId, continued.attempt.attemptId);
  assert.ok(view.attempts.some((attempt: any) => attempt.attemptId === coldJob.attempt.attemptId), 'rehydrated history is preserved');
  const childView = await restarted.invoke('execution_get', { originSessionId: 'origin', jobId: child.job.jobId }) as any;
  assert.equal(childView.parentJobRef.jobId, coldJob.job.jobId);
});

// =================================================================================================
// 6. Transaction failure: fail-closed /health 503, no dirty memory, no orphan key, no sequence drift
// =================================================================================================
test('6: a failing SQLite transaction leaves memory untouched, flips storage unhealthy and makes /health return 503 storage-unavailable', async t => {
  const f = await hostFixture(t);
  const gateway = f.newGateway();
  const before = gateway.ledger.readonlyState();
  const beforeRequests = Object.keys(before.requests).sort();
  const beforeJobs = Object.keys(before.jobs).sort();
  const beforeSequence = before.nextSequence;

  // Simulate BEGIN/statement failure at the outermost transaction boundary.
  const db = (gateway as any).storage.db;
  (db as any).transaction = () => { throw new Error('simulated SQLite BEGIN failure'); };

  assert.throws(() => gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'boom' }, clientRequestId: 'boom-req' }), /simulated SQLite BEGIN failure/);
  assert.equal(gateway.storageHealthy, false, 'storage flips unhealthy');
  const after = gateway.ledger.readonlyState();
  assert.deepEqual(Object.keys(after.jobs).sort(), beforeJobs, 'no dirty job left in memory');
  assert.deepEqual(Object.keys(after.requests).sort(), beforeRequests, 'no orphan idempotency key left in memory');
  assert.equal(after.nextSequence, beforeSequence, 'nextSequence did not drift');
});

// =================================================================================================
// 7. Lossless rollback: sqlite runtime writes + archive + session -> export-json -> json backend
// =================================================================================================
test('7: a sqlite run (hot + archived jobs + session queue) exports to JSON and an equivalent JSON gateway replays it', async t => {
  const sink = await startSessionSink(t);
  const f = await hostFixture(t, sink.url);
  const now = Date.now() + 10 * 24 * 3600 * 1000;
  const gateway = f.newGateway({ storageBackend: 'sqlite' }, { now: () => now });
  const hotJob = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'hot' }, clientRequestId: 'hot-req' });
  gateway.ledger.markDispatching(hotJob.attempt.attemptId);
  gateway.ledger.accept(hotJob.attempt.attemptId, { provider: 'a2a', taskId: 'run-hot' }, { executionStatus: 'working' });
  const coldJob = makeCompletedJob(gateway.ledger, 'origin', 'cold-req');
  gateway.archiveColdState(7);
  (gateway.sessions as any).bind({ originSessionId: 'origin', host: 'dsh', sessionId: 'sess-1' });
  (gateway.sessions as any).enqueue({ originSessionId: 'origin', messageId: 'msg-1', text: 'queued' });
  await until(async () => { await gateway.sessions.reconcile(); return gateway.sessions.get({ originSessionId: 'origin', messageId: 'msg-1' }); }, receipt => receipt.status === 'accepted');
  gateway.flush();
  await gateway.close();

  const outDir = join(f.root, 'exported');
  const report = exportSqliteToJson(stateDbPath(f.root + '/client'), outDir);
  assert.ok(report.files.some(file => file.endsWith('gateway.json')));
  assert.ok(existsSync(join(outDir, 'gateway-archive.json')), 'cold jobs are exported into an archive file');
  assert.ok(existsSync(join(outDir, 'session-delivery.json')), 'the shared session queue is exported');

  const jsonGateway = new RemoteAgentGateway({ stateDirectory: outDir, remotes: {}, sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:9' }) }, storageBackend: 'json' });
  t.after(() => jsonGateway.close());
  const hot = await jsonGateway.invoke('execution_get', { originSessionId: 'origin', jobId: hotJob.job.jobId }) as any;
  assert.equal(hot.executionStatus, 'working');
  const cold = await jsonGateway.invoke('execution_get', { originSessionId: 'origin', jobId: coldJob.job.jobId }) as any;
  assert.equal(cold.executionStatus, 'completed');
  const replay = jsonGateway.ledger.replay({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'task cold-req' }, clientRequestId: 'cold-req' });
  assert.equal(replay?.idempotent, true);
  assert.equal(replay?.attempt.attemptId, coldJob.attempt.attemptId);
  const binding = await jsonGateway.invoke('session_binding_get', { originSessionId: 'origin' }) as any;
  assert.equal(binding.bound, true);
  const delivery = await jsonGateway.invoke('session_delivery_get', { originSessionId: 'origin', messageId: 'msg-1' }) as any;
  assert.equal(delivery.status, 'accepted');
});

// =================================================================================================
// 8. JSON escape hatch keeps stderr clean (no ExperimentalWarning / node:sqlite load)
// =================================================================================================
test('8: storageBackend json (and A2A_GATEWAY_STORAGE=json) construct and close with an empty stderr (never loads node:sqlite)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-json-clean-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const here = fileURLToPath(import.meta.url);
  const gatewaySource = pathToFileURL(join(here, '..', '..', 'src', 'a2a', 'gateway.ts')).href;
  const runProbe = async (stateDir: string, body: string, env: NodeJS.ProcessEnv): Promise<string> => {
    const script = join(dir, `probe-${Math.random().toString(36).slice(2)}.mjs`);
    writeFileSync(script, `const { RemoteAgentGateway } = await import(${JSON.stringify(gatewaySource)});\n` +
      `const gw = new RemoteAgentGateway(${body});\nawait gw.close();\n`, 'utf8');
    const { stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', script], { cwd: join(here, '..', '..'), env });
    void stateDir;
    return stderr;
  };
  const explicit = await runProbe(join(dir, 'state-explicit'),
    `{ stateDirectory: ${JSON.stringify(join(dir, 'state-explicit'))}, remotes: {}, storageBackend: 'json' }`, process.env);
  assert.equal(explicit.trim(), '', `explicit json backend must not write to stderr, got: ${explicit}`);
  assert.ok(!/ExperimentalWarning/.test(explicit));
  const viaEnv = await runProbe(join(dir, 'state-env'),
    `{ stateDirectory: ${JSON.stringify(join(dir, 'state-env'))}, remotes: {} }`, { ...process.env, A2A_GATEWAY_STORAGE: 'json' });
  assert.equal(viaEnv.trim(), '', `A2A_GATEWAY_STORAGE=json must not write to stderr, got: ${viaEnv}`);
  assert.ok(!/ExperimentalWarning/.test(viaEnv));
});

// =================================================================================================
// 8b. Default backend is 'sqlite' (gateway.sqlite, no gateway.json); A2A_GATEWAY_STORAGE=json rolls back
// =================================================================================================
test('8b: without storageBackend the gateway defaults to sqlite, and A2A_GATEWAY_STORAGE=json overrides it back to JSON', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-default-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const defDir = join(dir, 'default');
  const gateway = new RemoteAgentGateway({ stateDirectory: defDir, remotes: {} });
  try { assert.equal((gateway as any).storage.kind, 'sqlite', 'no storageBackend resolves to sqlite'); }
  finally { await gateway.close(); }
  assert.ok(existsSync(stateDbPath(defDir)), 'the default backend creates gateway.sqlite');
  assert.ok(!existsSync(join(defDir, 'gateway.json')), 'the default backend does not write gateway.json');

  const overrideDir = join(dir, 'override-to-json');
  const previous = process.env.A2A_GATEWAY_STORAGE;
  process.env.A2A_GATEWAY_STORAGE = 'json';
  try {
    const jsonGateway = new RemoteAgentGateway({ stateDirectory: overrideDir, remotes: {} });
    try { assert.equal((jsonGateway as any).storage.kind, 'json', 'A2A_GATEWAY_STORAGE=json wins over the sqlite default'); }
    finally { await jsonGateway.close(); }
  } finally {
    if (previous === undefined) delete process.env.A2A_GATEWAY_STORAGE; else process.env.A2A_GATEWAY_STORAGE = previous;
  }
  assert.ok(existsSync(join(overrideDir, 'gateway.json')), 'the JSON override writes gateway.json');
  assert.ok(!existsSync(stateDbPath(overrideDir)), 'the JSON override creates no sqlite database');
});

// =================================================================================================
// 9. Benchmark: JSON vs SQLite write path and /health
// =================================================================================================
test('9: JSON vs SQLite write-path benchmark (500 jobs / 5,000 events)', async t => {
  function bigState(): LedgerState {
    const state: LedgerState = { version: 1, sourceId: 'bench', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1, acceptances: {} };
    for (let index = 0; index < 500; index += 1) {
      const jobId = `job-${index}`, attemptId = `att-${index}`;
      state.jobs[jobId] = { sourceId: 'bench', jobId, originSessionId: 'origin', accessScopeRef: 'origin', originKind: 'session', originRef: 'origin',
        targetId: 'target-x', currentAttemptId: attemptId, executionStatus: 'working', inFlightAttemptIds: [attemptId], unresolvedAttemptIds: [],
        jobVersion: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), provenance: 'native' };
      state.attempts[attemptId] = { attemptId, jobId, operation: 'submit', requestDigest: '', targetId: 'target-x', provider: 'a2a',
        targetSnapshot: { targetId: 'target-x' }, input: { index }, submissionStatus: 'accepted', executionStatus: 'working',
        stale: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      for (let eventIndex = 0; eventIndex < 10; eventIndex += 1) {
        state.events.push({ eventId: `${jobId}-e${eventIndex}`, sourceId: 'bench', sequence: state.nextSequence++, jobId, attemptId,
          jobVersion: 1, type: 'seed', observedAt: new Date().toISOString() });
      }
    }
    return state;
  }
  const state = bigState();

  // JSON backend: persist writes the whole state through a coalesced sink.
  let jsonWrites = 0;
  const jsonLedger = new JobLedger(structuredClone(state), () => { jsonWrites += 1; });
  // SQLite backend: same state in a real database, delta-persisted.
  const benchDir = mkdtempSync(join(tmpdir(), 'gw-bench-'));
  t.after(() => rmSync(benchDir, { recursive: true, force: true }));
  const { SqliteGatewayStorage } = await import('../src/a2a/gateway-storage-sqlite.js');
  const storage = new SqliteGatewayStorage(benchDir);
  t.after(() => storage.close());
  const sqliteLedger = new JobLedger(bigState(), () => {}, storage.ledgerBackend);

  const iterations = 100;
  // A monotonically increasing observation counter so every observe is a REAL fact change (repeating the
  // same phase/summary would let the dry-run short-circuit to the no-op path and measure nothing).
  let observeSeq = 0;
  const time = (ledger: JobLedger): number => {
    const startedAt = performance.now();
    for (let index = 0; index < iterations; index += 1) {
      const seq = observeSeq++;
      ledger.observe(`att-${index % 500}`, { executionStatus: 'working', phase: `phase-${seq}`, resultSummary: `progress ${seq}` });
    }
    return performance.now() - startedAt;
  };
  // Best-of-3: the harness runs many test files in parallel, so an individual pass can stall on shared
  // disk/CPU. The minimum is the least noisy estimate of each backend's intrinsic per-mutation cost.
  const best = (ledger: JobLedger): number => Math.min(time(ledger), time(ledger), time(ledger));
  const jsonMs = best(jsonLedger);
  const sqliteMs = best(sqliteLedger);
  const healthStart = performance.now();
  for (let index = 0; index < 1000; index += 1) sqliteLedger.readonlyState();
  const healthMs = performance.now() - healthStart;

  assert.ok(jsonWrites > 0, 'the JSON sink observed writes');
  const speedup = jsonMs / Math.max(sqliteMs, 0.001);
  const summary = `benchmark: ${iterations} observe writes over 500 jobs/5000 events — JSON ${jsonMs.toFixed(1)}ms, SQLite ${sqliteMs.toFixed(1)}ms (${speedup.toFixed(1)}× faster), 1000 hot-state reads ${healthMs.toFixed(2)}ms`;
  console.log(`[benchmark] ${summary}`);
  assert.ok(jsonMs > 0 && sqliteMs >= 0, 'both backends completed the run');
  // Regression guard for the O(1) write path: with the copy-on-write overlay the SQLite backend is
  // strictly faster than the JSON backend's whole-state clone. Before this optimization SQLite was
  // ~1.5× SLOWER (whole-ledger clone + full-table diff per mutation), which this assertion fails on.
  // Real isolated runs land ~5–27× faster; the harness's parallel disk load narrows it, so the guard
  // is "strictly faster" (a robust, meaningful bound) while the log records the true factor.
  assert.ok(sqliteMs < jsonMs,
    `SQLite observe must be faster than JSON after the O(1) overlay (JSON ${jsonMs.toFixed(1)}ms, SQLite ${sqliteMs.toFixed(1)}ms)`);
});

// =================================================================================================
// 10. M1 regression: a business-validation rejection must NEVER poison storage health
// =================================================================================================
/** A RemoteAgentGateway in SQLite mode served over real HTTP so `/health` can be asserted on the wire. */
async function startSqliteGateway(t: TestContext, label: string): Promise<{ host: Awaited<ReturnType<typeof serveA2AGateway>>; stateDir: string }> {
  const root = mkdtempSync(join(tmpdir(), `gw-${label}-`));
  const capacity = testCapacity(root);
  const stateDir = join(root, 'client');
  const host = await serveA2AGateway({
    stateDirectory: stateDir, port: 0, remotes: {}, pollIntervalMs: 60_000,
    capacityDirectory: capacity.directory, storageBackend: 'sqlite',
  }, { report: false });
  t.after(async () => { await host.close(); rmSync(root, { recursive: true, force: true }); });
  return { host, stateDir };
}

test('10: a business-validation rejection does not poison storage health (/health stays 200), including a rolled-back cold-job rehydrate', async t => {
  const { host, stateDir } = await startSqliteGateway(t, 'm1-health');
  const gateway = host.gateway;
  const dbPath = stateDbPath(stateDir);
  const healthStatus = async (): Promise<number> => (await fetch(`http://127.0.0.1:${host.port}/health`)).status;

  // A normal write keeps storage healthy and /health 200.
  const running = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'normal' }, clientRequestId: 'normal-1' });
  gateway.ledger.markDispatching(running.attempt.attemptId);
  gateway.ledger.accept(running.attempt.attemptId, { provider: 'a2a', taskId: 'run-normal' }, { executionStatus: 'working' });
  gateway.ledger.observe(running.attempt.attemptId, { executionStatus: 'working', phase: 'p1' });
  assert.equal(gateway.storageHealthy, true, 'a normal write keeps storage healthy');
  assert.equal(await healthStatus(), 200);

  // 1) prepare({ jobId: 'nonexistent' }) -> "Job not found in origin scope" (inside the transaction).
  assert.throws(() => gateway.ledger.prepare({ originSessionId: 'origin', jobId: 'nonexistent', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'x' } }), /Job not found in origin scope/);
  assert.equal(gateway.storageHealthy, true, 'a missing-job rejection must not poison health');
  assert.equal(await healthStatus(), 200);

  // 2) accept() on a not-yet-dispatching attempt -> "Attempt is not awaiting backend acceptance".
  const prepared = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'accept-me' } });
  assert.throws(() => gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', taskId: 'run-x' }), /not awaiting backend acceptance/);
  assert.equal(gateway.storageHealthy, true, 'an accept rejection must not poison health');
  // 3) acceptance() on a non-completed job -> "Acceptance must reference the current completed attempt ...".
  assert.throws(() => gateway.ledger.acceptance('origin', prepared.job.jobId, { attemptId: prepared.attempt.attemptId, resultRevision: 'r', resultDigest: 'd', reviewStatus: 'accepted' }), /current completed attempt/);
  assert.equal(gateway.storageHealthy, true, 'an acceptance rejection must not poison health');
  assert.equal(await healthStatus(), 200);

  // 4) A cold job: prepare() rehydrates it (real SQL UPDATEs) then a business rejection must roll it all back.
  const coldJob = makeCompletedJob(gateway.ledger, 'origin', 'cold-health');
  await new Promise(resolve => setTimeout(resolve, 50));
  const round = gateway.archiveColdState(0);
  assert.ok(round.archivedLedgerJobs >= 1, 'the completed job moved cold');
  const partitionOf = (): string | undefined => readPartitions(dbPath, 'ledger_jobs').find(row => row.id === coldJob.job.jobId)?.partition;
  assert.equal(partitionOf(), 'cold', 'the completed job is in the cold partition after archiving');

  assert.throws(() => gateway.ledger.prepare({ originSessionId: 'origin', jobId: coldJob.job.jobId, targetSnapshot: { targetId: 'different-target', provider: 'a2a' }, input: { prompt: 'retarget' } }), /Continue must preserve the original target/);
  assert.equal(partitionOf(), 'cold', 'the rehydrate SQL is rolled back: the job stays cold in the database');
  assert.equal(gateway.storageHealthy, true, 'a business rejection after rehydrate must not poison health');
  assert.equal(await healthStatus(), 200);

  // Normal writes still succeed after every rejection.
  const after = gateway.ledger.prepare({ originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'after' } });
  assert.ok(after.job.jobId);
  assert.equal(gateway.storageHealthy, true);
  assert.equal(await healthStatus(), 200);
});

// =================================================================================================
// 11. M1 regression: a genuine SQLite failure still fails closed (/health 503)
// =================================================================================================
test('11: a genuine SQLite BEGIN / statement / COMMIT failure still flips storage unhealthy and makes /health return 503', async t => {
  const prep = { originSessionId: 'origin', targetSnapshot: TERMINAL_JOB_TARGET, input: { prompt: 'boom' } };

  // (a) BEGIN IMMEDIATE failure: db.transaction() itself throws before the callback runs.
  {
    const { host } = await startSqliteGateway(t, 'm1-begin');
    const gateway = host.gateway;
    const db = (gateway as any).storage.db;
    (db as any).transaction = () => { throw new Error('simulated SQLite BEGIN failure'); };
    try {
      assert.throws(() => gateway.ledger.prepare(prep), /simulated SQLite BEGIN failure/);
      assert.equal(gateway.storageHealthy, false, 'a BEGIN failure flips storage unhealthy');
      assert.equal((await fetch(`http://127.0.0.1:${host.port}/health`)).status, 503);
    } finally { delete (db as any).transaction; }
  }

  // (b) A real SQL statement failure inside the callback (ledger_jobs write) is tagged and fails closed.
  {
    const { host } = await startSqliteGateway(t, 'm1-stmt');
    const gateway = host.gateway;
    const db = (gateway as any).storage.db;
    const realPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      if (String(sql).includes('INSERT OR REPLACE INTO ledger_jobs')) throw new Error('simulated SQL statement failure');
      return realPrepare(sql);
    };
    try {
      assert.throws(() => gateway.ledger.prepare(prep), /simulated SQL statement failure/);
      assert.equal(gateway.storageHealthy, false, 'a SQL statement failure flips storage unhealthy');
      assert.equal((await fetch(`http://127.0.0.1:${host.port}/health`)).status, 503);
    } finally { delete (db as any).prepare; }
  }

  // (c) COMMIT failure after the callback produced its writes still fails closed. The driver issues
  // COMMIT on the RAW `DatabaseSync` handle, so patch that handle's `exec` (not the wrapper's).
  {
    const { host } = await startSqliteGateway(t, 'm1-commit');
    const gateway = host.gateway;
    const raw = (gateway as any).storage.db.db;
    const realExec = raw.exec.bind(raw);
    raw.exec = (sql: string) => {
      if (sql === 'COMMIT') throw new Error('simulated COMMIT failure');
      return realExec(sql);
    };
    try {
      assert.throws(() => gateway.ledger.prepare(prep), /simulated COMMIT failure/);
      assert.equal(gateway.storageHealthy, false, 'a COMMIT failure flips storage unhealthy');
      assert.equal((await fetch(`http://127.0.0.1:${host.port}/health`)).status, 503);
    } finally { delete (raw as any).exec; }
  }
});

// =================================================================================================
// 12. S6 regression: rehydrate never duplicates an event that already exists hot under the same eventId
// =================================================================================================
test('12: rehydrating a cold job never creates a duplicate event row for an eventId that already exists hot', async t => {
  const f = await hostFixture(t);
  const now = Date.now() + 10 * 24 * 3600 * 1000;
  const gateway = f.newGateway({ storageBackend: 'sqlite' }, { now: () => now });
  const coldJob = makeCompletedJob(gateway.ledger, 'origin', 'dup-events');
  gateway.archiveColdState(7);
  assert.equal(readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs').find(row => row.id === coldJob.job.jobId)?.partition, 'cold');

  const db = (gateway as any).storage.db;
  const spec = gatewayTable('ledger_events');
  const insertSeed = (partition: 'hot' | 'cold'): void => {
    const maxRow = db.get('SELECT COALESCE(MAX(ord), -1) AS m FROM ledger_events WHERE partition = ?', partition);
    const ord = Number(maxRow.m) + 1;
    const record = { eventId: 'dup-event', sourceId: gateway.ledger.sourceId, sequence: 9000 + (partition === 'hot' ? 1 : 0),
      jobId: coldJob.job.jobId, attemptId: coldJob.attempt.attemptId, jobVersion: 1, type: 'seed', observedAt: new Date().toISOString() };
    db.prepare(insertSql(spec)).run(...buildRowValues(spec, record, { ord, archivedAt: partition === 'cold' ? '2020-01-01T00:00:00.000Z' : null }));
  };
  insertSeed('cold');
  insertSeed('hot');
  const countHotDup = (): number => db.all("SELECT * FROM ledger_events WHERE job_id = ? AND partition = 'hot'", coldJob.job.jobId)
    .map((row: Record<string, unknown>) => rowToRecord(spec, row)).filter((event: Record<string, unknown>) => event.eventId === 'dup-event').length;
  assert.equal(countHotDup(), 1, 'exactly one hot dup-event row before rehydrate');

  (gateway as any).storage.transaction(() => (gateway as any).storage.ledgerBackend.rehydrateJob(coldJob.job.jobId));

  assert.equal(countHotDup(), 1, 'rehydrate must not duplicate the eventId that was already hot');
  const jobPartition = readPartitions(stateDbPath(f.root + '/client'), 'ledger_jobs').find(row => row.id === coldJob.job.jobId)?.partition;
  assert.equal(jobPartition, 'hot', 'the job itself was rehomed to hot');
});

// =================================================================================================
// 13. P1 regression: hot/cold array delta persistence avoids full-table DELETE+reinsert on 1-row edit
// =================================================================================================
test('13: hot/cold array delta persistence updates only changed rows, handles truncation, and preserves cold rows', async t => {
  const f = await hostFixture(t);
  const { SqliteGatewayStorage } = await import('../src/a2a/gateway-storage-sqlite.js');
  const stateDir = join(f.root, 'delta-state');
  const storage = new SqliteGatewayStorage(stateDir);
  t.after(() => { try { storage.close(); } catch { /* already closed */ } });

  const makeJob = (index: number, note = 'initial') => ({
    originSessionId: 'origin-delta',
    remote: 'local',
    taskId: `task-${index}`,
    contextId: `ctx-${index}`,
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    task: { id: `task-${index}`, contextId: `ctx-${index}`, status: { state: 'TASK_STATE_WORKING', message: { parts: [{ text: note }] } } },
  });
  const baseState = (jobs: Array<Record<string, unknown>>) => ({
    version: 2 as const,
    jobs,
    notices: [],
    executionNotices: [],
    executionCancellations: {},
    pptDeliveries: { version: 1 as const, runs: {} },
    reportReviews: {},
    processRequests: [],
    subscriptions: [],
    artifactSpaceRefusals: {},
    worktreeIsolations: {},
    sessionAliases: {},
  });

  // Seed 20 hot jobs and archive 1 cold job so cold partition safety is verified throughout.
  const jobs = Array.from({ length: 20 }, (_, index) => makeJob(index));
  storage.persistGatewayState(baseState(jobs));
  storage.archiveColdBatch({
    nowIso: '2026-12-23T00:01:00.000Z',
    jobs: [makeJob(999, 'cold-only')],
    notices: [], executionNotices: [], processRequests: [],
    cancellations: {}, pptRuns: {}, reportRuns: {}, ledgerJobIds: [],
  });
  // Re-establish contiguous hot digests after archiveColdBatch invalidated the cache.
  storage.persistGatewayState(baseState(jobs));

  const totalChanges = (): number => Number((storage.db.get('SELECT total_changes() AS c') as { c: number }).c);

  // (a) Single-row update must NOT wipe and reinsert all 20 hot rows (DELETE 20 + INSERT 20 = 40).
  const beforeOneEdit = totalChanges();
  jobs[7] = makeJob(7, 'updated-once');
  storage.persistGatewayState(baseState(jobs));
  const deltaOneEdit = totalChanges() - beforeOneEdit;
  assert.ok(deltaOneEdit < 10, `expected single-row delta (<10 row changes), got ${deltaOneEdit}`);

  // (b) No-op flush must write zero a2a_jobs rows.
  const beforeNoop = totalChanges();
  storage.persistGatewayState(baseState(jobs));
  const deltaNoop = totalChanges() - beforeNoop;
  assert.ok(deltaNoop < 6, `expected no-op flush to skip a2a_jobs rewrite, got ${deltaNoop} row changes`);

  // (c) Append 1 row + truncate 3 rows.
  jobs.push(makeJob(20, 'appended'));
  storage.persistGatewayState(baseState(jobs));
  jobs.splice(17);
  storage.persistGatewayState(baseState(jobs));

  const hotCount = Number((storage.db.get("SELECT COUNT(*) AS c FROM a2a_jobs WHERE partition = 'hot'") as { c: number }).c);
  const coldCount = Number((storage.db.get("SELECT COUNT(*) AS c FROM a2a_jobs WHERE partition = 'cold'") as { c: number }).c);
  assert.equal(hotCount, 17, 'hot partition reflects truncated length');
  assert.equal(coldCount, 1, 'cold partition is untouched by hot-array delta writes');
  storage.close();

  // (d) Reload from disk: all 17 hot rows match and a subsequent 1-row edit still uses delta path.
  const reopened = new SqliteGatewayStorage(stateDir);
  t.after(() => { try { reopened.close(); } catch { /* already closed */ } });
  const loaded = reopened.loadHotState().state.jobs as Array<{ taskId: string; task: { status: { message: { parts: Array<{ text: string }> } } } }>;
  assert.equal(loaded.length, 17);
  assert.equal(loaded[7]!.task.status.message.parts[0]!.text, 'updated-once');
  const beforeReopenEdit = Number((reopened.db.get('SELECT total_changes() AS c') as { c: number }).c);
  loaded[3]!.task.status.message.parts[0]!.text = 'after-reopen';
  reopened.persistGatewayState(baseState(loaded as unknown as Array<Record<string, unknown>>));
  const deltaReopenEdit = Number((reopened.db.get('SELECT total_changes() AS c') as { c: number }).c) - beforeReopenEdit;
  assert.ok(deltaReopenEdit < 10, `expected post-reopen single-row delta (<10 row changes), got ${deltaReopenEdit}`);
});
