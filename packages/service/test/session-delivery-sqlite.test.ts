/**
 * PR-C2: the SQLite SessionDelivery pilot. These tests exercise the real persistence backend (not a
 * mock) through the public `SessionDelivery` API plus direct SQLite inspection, covering FIFO/atomic
 * batches, crash recovery, idempotency, one-time JSON migration, and O(1) `/health` counters.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SessionDelivery, type SessionDeliveryCounts } from '../src/a2a/session-delivery.js';
import { SqliteSessionDeliveryStore } from '../src/a2a/session-delivery-sqlite.js';
import { openGatewaySqlite, type GatewaySqliteDatabase } from '../src/a2a/sqlite-db.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';

const execFileAsync = promisify(execFile);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const dbPathOf = (directory: string): string => join(directory, 'session-delivery.sqlite');

interface HostCall { rpcId: string; sessionId: string; mode?: string; text: string }
type Behavior = 'accept' | 'reject' | 'disconnect';

/** A DSH host stand-in that records every admission and can fail per target session. */
async function startHost(t: TestContext, behavior: (sessionId: string) => Behavior = () => 'accept'): Promise<{ url: string; calls: HostCall[] }> {
  const calls: HostCall[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { rpcId?: string; payload?: { args?: { request?: Record<string, any> } } };
      const request = body.payload?.args?.request ?? {};
      const content = request.content as Array<{ text?: string }> | undefined;
      const sessionId = String(request.sessionId ?? '');
      calls.push({ rpcId: String(body.rpcId ?? ''), sessionId, mode: typeof request.mode === 'string' ? request.mode : undefined, text: String(content?.[0]?.text ?? request.text ?? '') });
      const mode = behavior(sessionId);
      if (mode === 'disconnect') { req.socket.destroy(); return; }
      if (mode === 'reject') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: false } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${address.port}`, calls };
}

async function makeRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'session-sqlite-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const hostsFor = (url: string) => ({ dsh: sessionHostSchema.parse({ kind: 'dsh', url, timeoutMs: 2000 }) });

/** Independent full-table scan of the SQLite file, used to prove the O(1) counters are exact. */
function fullScan(dbPath: string): { bindings: number; deliveries: SessionDeliveryCounts; blockedOrigins: number; subscriberDeliveries: SessionDeliveryCounts; blockedTargets: number } {
  const db = openGatewaySqlite(dbPath, { readOnly: true });
  try {
    const ownerRows = db.all('SELECT origin_session_id AS scope, status AS status FROM session_deliveries');
    const targetRows = db.all('SELECT target_key AS scope, status AS status FROM session_target_deliveries');
    const bindings = Number((db.get('SELECT COUNT(*) AS c FROM session_bindings')?.c as number | bigint | undefined) ?? 0);
    const counts = (rows: Array<Record<string, unknown>>): SessionDeliveryCounts => {
      const result: SessionDeliveryCounts = { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 };
      for (const row of rows) { result.total += 1; result[String(row.status) as keyof SessionDeliveryCounts] += 1; }
      return result;
    };
    const blocked = (rows: Array<Record<string, unknown>>): number =>
      new Set(rows.filter(row => row.status === 'unknown' || row.status === 'rejected').map(row => String(row.scope))).size;
    return { bindings, deliveries: counts(ownerRows), blockedOrigins: blocked(ownerRows), subscriberDeliveries: counts(targetRows), blockedTargets: blocked(targetRows) };
  } finally {
    db.close();
  }
}

test('SQLite: same-millisecond enqueues keep strict FIFO through a merged batch and across restart', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t);
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  // Three enqueues in the same tick: they must be one merged batch, ordered by insertion.
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'alpha' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm2', text: 'bravo' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm3', text: 'charlie' });
  await sessions.reconcile();
  assert.equal(host.calls.length, 1, 'a contiguous due run is dispatched as one host admission');
  const merged = host.calls[0]!.text;
  assert.ok(merged.indexOf('alpha') < merged.indexOf('bravo') && merged.indexOf('bravo') < merged.indexOf('charlie'), 'segments preserve FIFO order');
  assert.match(merged, /共 3 条消息/);
  assert.equal(host.calls[0]!.rpcId.includes('1agents-session:'), true);

  // Admitted bodies are dropped, digests retained, on disk.
  const db = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const rows = db.all('SELECT message_id AS id, status AS status, extra_json AS extra FROM session_deliveries ORDER BY seq');
  db.close();
  assert.deepEqual(rows.map(row => String(row.id)), ['m1', 'm2', 'm3'], 'auto-increment seq keeps FIFO order');
  for (const row of rows) {
    assert.equal(row.status, 'accepted');
    const extra = JSON.parse(String(row.extra));
    assert.equal(extra.text, '', 'accepted body is cleared');
  }
  assert.equal(JSON.parse(String(rows[0]!.extra)).textSha256, sha256('alpha'));

  await sessions.close();

  // Restart: order and accepted status survive; new work queues strictly after the old.
  const restored = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => restored.close());
  assert.equal(restored.summary().deliveries.accepted, 3);
  restored.enqueue({ originSessionId: 'parent', messageId: 'm4', text: 'delta' });
  restored.enqueue({ originSessionId: 'parent', messageId: 'm5', text: 'echo' });
  await restored.reconcile();
  assert.equal(host.calls.length, 2, 'the accepted batch is not re-sent; only the new tail is admitted');
  const second = host.calls[1]!.text;
  assert.ok(second.indexOf('delta') < second.indexOf('echo'));
});

test('SQLite: a crashed dispatching admission becomes unknown on restart and blocks its FIFO until resolved', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t);
  const first = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  first.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  first.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'first work' });
  first.enqueue({ originSessionId: 'parent', messageId: 'm2', text: 'second work' });
  await first.close();

  // Simulate a crash mid-admission by marking the head as `dispatching` in the durable store.
  const db = openGatewaySqlite(dbPathOf(root));
  db.run("UPDATE session_deliveries SET status = 'dispatching' WHERE message_id = 'm1'");
  db.close();

  const restored = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => restored.close());
  const blockedHead = restored.get({ originSessionId: 'parent', messageId: 'm1' });
  assert.equal(blockedHead.status, 'unknown', 'restart marks a leftover dispatching admission unknown');
  assert.equal(restored.summary().blockedOrigins, 1);
  await restored.reconcile();
  assert.equal(host.calls.length, 0, 'a blocked FIFO head holds back every later message');

  restored.resolve({ originSessionId: 'parent', messageId: 'm1', accepted: true, note: 'verified present in host history', hostReceiptId: 'host-1' });
  assert.equal(restored.summary().blockedOrigins, 0);
  await restored.reconcile();
  assert.equal(host.calls.length, 1, 'after resolution the tail proceeds');
  assert.ok(host.calls[0]!.text.includes('second work'));
});

test('SQLite: textSha256 idempotency, accepted body stripping, correlation normalization, and target-queue isolation', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t, sessionId => sessionId === 'bad-rejected' ? 'reject' : 'accept');
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
  const body = 'a durable body '.repeat(10);
  sessions.enqueue({ originSessionId: 'owner', messageId: 'm-body', text: body });
  await sessions.reconcile();
  const receipt = sessions.get({ originSessionId: 'owner', messageId: 'm-body' });
  assert.equal(receipt.status, 'accepted');
  assert.equal('text' in receipt, false);
  assert.equal('textSha256' in receipt, false);
  // Same id + body is idempotent via digest; different body is a conflict.
  assert.equal(sessions.enqueue({ originSessionId: 'owner', messageId: 'm-body', text: body }).status, 'accepted');
  assert.throws(() => sessions.enqueue({ originSessionId: 'owner', messageId: 'm-body', text: 'different' }), /different content/);

  // An empty correlation object is normalized to absent on disk and in the receipt.
  sessions.enqueue({ originSessionId: 'owner', messageId: 'm-corr', text: 'context msg', correlation: {} });
  assert.equal(sessions.get({ originSessionId: 'owner', messageId: 'm-corr' }).correlation, undefined);
  const corr = { ticket_id: 'ticket-1', team_id: 'team' } as const;
  sessions.enqueue({ originSessionId: 'owner', messageId: 'm-corr2', text: 'with context', correlation: corr });
  assert.deepEqual(sessions.get({ originSessionId: 'owner', messageId: 'm-corr2' }).correlation, corr);

  // Subscriber target queues are isolated from the owner FIFO.
  sessions.enqueueTarget({ targetKey: 'sub:dsh:healthy', host: 'dsh', sessionId: 'healthy', messageId: 't1', text: 'target body', notice: { form: 'notice', summary: '订阅' } });
  sessions.enqueueTarget({ targetKey: 'sub:dsh:bad', host: 'dsh', sessionId: 'bad-rejected', messageId: 't1', text: 'rejected target body' });
  await sessions.reconcile();
  assert.equal(sessions.getTarget({ targetKey: 'sub:dsh:healthy', messageId: 't1' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: 'sub:dsh:bad', messageId: 't1' }).status, 'rejected');
  const summary = sessions.summary();
  assert.equal(summary.blockedOrigins, 0, 'a blocked subscriber target never blocks the owner origin');
  assert.equal(summary.blockedTargets, 1);
  assert.equal(summary.subscriberDeliveries.accepted, 1);
  assert.equal(summary.subscriberDeliveries.rejected, 1);

  // The accepted target body is stripped to its digest as well.
  const db = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const targetRow = db.get("SELECT extra_json AS extra FROM session_target_deliveries WHERE target_key = 'sub:dsh:healthy'") as { extra: string };
  db.close();
  assert.equal(JSON.parse(targetRow.extra).text, '');
  assert.equal(JSON.parse(targetRow.extra).textSha256, sha256('target body'));
});

test('SQLite: one-time import from session-delivery.json keeps the source read-only and preserves FIFO', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');
  // Build a real JSON state directory with the JSON backend.
  const jsonSessions = new SessionDelivery(root, hosts);
  jsonSessions.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });
  for (const id of ['a', 'b', 'c']) jsonSessions.enqueue({ originSessionId: 'o', messageId: id, text: `body ${id}` });
  await jsonSessions.close();
  const jsonPath = join(root, 'session-delivery.json');
  const original = await readFile(jsonPath);

  const sqlite = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  t.after(() => sqlite.close());
  assert.equal(sqlite.summary().deliveries.total, 3, 'all rows were imported');
  const db = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const order = db.all('SELECT message_id AS id FROM session_deliveries ORDER BY seq').map(row => String(row.id));
  db.close();
  assert.deepEqual(order, ['a', 'b', 'c'], 'import preserves array-index FIFO order as seq');
  assert.deepEqual(await readFile(jsonPath), original, 'the original session-delivery.json is never rewritten');

  // A second launch must not re-import over the already-populated tables.
  await sqlite.close();
  const again = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  t.after(() => again.close());
  assert.equal(again.summary().deliveries.total, 3);
  assert.equal('b' in Object.fromEntries(order.map(id => [id, true])), true);
});

test('SQLite: a corrupt or contract-violating session-delivery.json fails the import closed', async t => {
  // Corrupt JSON.
  const corruptRoot = await makeRoot(t);
  await writeFile(join(corruptRoot, 'session-delivery.json'), '{ this is not valid json');
  assert.throws(() => new SessionDelivery(corruptRoot, hostsFor('http://127.0.0.1:9'), { storageBackend: 'sqlite' }));

  // Valid JSON that violates the binding-mismatch invariant the mirror schema never checked.
  const mismatchRoot = await makeRoot(t);
  const iso = new Date().toISOString();
  await writeFile(join(mismatchRoot, 'session-delivery.json'), JSON.stringify({
    version: 1,
    bindings: [{ originSessionId: 'o', host: 'dsh', sessionId: 's', createdAt: iso, hostFingerprint: 'fp-binding' }],
    deliveries: [{ originSessionId: 'o', host: 'dsh', sessionId: 's', createdAt: iso, hostFingerprint: 'fp-different', messageId: 'm', text: 'x', status: 'pending', attempts: 0, updatedAt: iso }],
  }));
  assert.throws(() => new SessionDelivery(mismatchRoot, hostsFor('http://127.0.0.1:9'), { storageBackend: 'sqlite' }), /Session delivery binding mismatch/);
});

test('SQLite: O(1) summary counters equal a full-table scan across the whole lifecycle', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t, sessionId => sessionId === 'bad-unknown' ? 'disconnect' : sessionId === 'bad-rejected' ? 'reject' : 'accept');
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  const check = (label: string): void => {
    assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)), `summary counters drifted at: ${label}`);
  };

  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
  sessions.bind({ originSessionId: 'broken', host: 'dsh', sessionId: 'bad-unknown' });
  check('after bind');
  sessions.enqueue({ originSessionId: 'owner', messageId: 'ok-1', text: 'ok one' });
  sessions.enqueue({ originSessionId: 'owner', messageId: 'ok-2', text: 'ok two' });
  sessions.enqueue({ originSessionId: 'broken', messageId: 'bad-1', text: 'unknown body' });
  sessions.enqueueTarget({ targetKey: 'sub:healthy', host: 'dsh', sessionId: 'healthy', messageId: 't1', text: 'target one' });
  sessions.enqueueTarget({ targetKey: 'sub:bad', host: 'dsh', sessionId: 'bad-rejected', messageId: 't1', text: 'target bad' });
  check('after enqueue');
  await sessions.reconcile();
  check('after reconcile (accepted + unknown + rejected)');
  assert.equal(sessions.summary().blockedOrigins, 1);
  assert.equal(sessions.summary().blockedTargets, 1);
  sessions.acknowledgeMessage('owner', 'ok-1');
  check('after acknowledge');
  sessions.resolve({ originSessionId: 'broken', messageId: 'bad-1', accepted: false, note: 'retry after operator review' });
  check('after resolve to pending');
  await sessions.reconcile();
  check('after re-reconcile');
  sessions.enqueue({ originSessionId: 'owner', messageId: 'ok-3', text: 'late arrival' });
  check('after late enqueue');
  for (let i = 0; i < 40 && sessions.get({ originSessionId: 'owner', messageId: 'ok-3' }).status !== 'accepted'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    await sessions.reconcile();
  }
  check('after late acceptance');
});

test('SQLite: the default json backend never loads node:sqlite or prints an ExperimentalWarning', async t => {
  const root = await makeRoot(t);
  const deliveryModule = fileURLToPath(new URL('../src/a2a/session-delivery.ts', import.meta.url));
  const hostsModule = fileURLToPath(new URL('../src/a2a/session-hosts.ts', import.meta.url));
  const scriptPath = join(root, 'child.mts');
  await writeFile(scriptPath, [
    `import { SessionDelivery } from ${JSON.stringify(deliveryModule)};`,
    `import { sessionHostSchema } from ${JSON.stringify(hostsModule)};`,
    `const s = new SessionDelivery(${JSON.stringify(join(root, 'state'))}, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:9' }) });`,
    `s.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });`,
    `s.enqueue({ originSessionId: 'o', messageId: 'm', text: 'hi' });`,
    `process.stdout.write('total=' + s.summary().deliveries.total + '\\n');`,
    `await s.close();`,
  ].join('\n'));
  const { stdout, stderr } = await execFileAsync(process.execPath, ['--import', 'tsx', scriptPath], { cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.match(stdout, /total=1/);
  assert.equal(stderr.includes('ExperimentalWarning'), false, `default json mode must not warn: ${stderr}`);
  assert.equal(stderr.includes('node:sqlite'), false, `default json mode must not load sqlite: ${stderr}`);
});

/**
 * A delegating SQLite wrapper used to inject transaction failures. `begin` throws before the body runs
 * (a failing `BEGIN IMMEDIATE`); `commit` runs the body against the real connection inside a manual
 * transaction, then `ROLLBACK`s and throws so SQLite's rows are exactly the pre-transaction values
 * while the in-memory state machine had already executed the statement (a failing `COMMIT`). `skip`
 * lets the first N transactions (e.g. the `dispatching` write) succeed so the failure lands later.
 */
class FailingDb {
  failMode: 'none' | 'begin' | 'commit' = 'none';
  skip = 0;
  constructor(private readonly inner: GatewaySqliteDatabase) {}
  prepare(sql: string) { return this.inner.prepare(sql); }
  run(sql: string, ...params: Array<string | number | bigint | null>) { return this.inner.run(sql, ...params); }
  get(sql: string, ...params: Array<string | number | bigint | null>) { return this.inner.get(sql, ...params); }
  all(sql: string, ...params: Array<string | number | bigint | null>) { return this.inner.all(sql, ...params); }
  exec(sql: string) { return this.inner.exec(sql); }
  close() { return this.inner.close(); }
  transaction<T>(fn: () => T): T {
    if (this.failMode === 'none' || this.skip > 0) {
      if (this.failMode !== 'none') this.skip -= 1;
      return this.inner.transaction(fn);
    }
    if (this.failMode === 'begin') throw Object.assign(new Error('SQLITE_BUSY: database is locked (BEGIN failed)'), { code: 'SQLITE_BUSY' });
    this.inner.exec('BEGIN IMMEDIATE');
    let bodyError: unknown;
    try { fn(); } catch (error) { bodyError = error; }
    try { this.inner.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
    if (bodyError) throw bodyError;
    throw Object.assign(new Error('SQLITE_BUSY: cannot COMMIT transaction'), { code: 'SQLITE_BUSY' });
  }
}

/** The same tallies a healthy `getBindingStatus()` would report, read straight from the live store memory. */
function memoryDeliveryCounts(sessions: SessionDelivery, originSessionId: string): SessionDeliveryCounts {
  const store = (sessions as unknown as { store: { listDeliveriesByOrigin(id: string): Array<{ status: string }> } }).store;
  const rows = store.listDeliveriesByOrigin(originSessionId);
  const counts: SessionDeliveryCounts = { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 };
  for (const row of rows) { counts.total += 1; counts[row.status as keyof SessionDeliveryCounts] += 1; }
  return counts;
}

/** The backend's own `deleteDelivery`/`deleteTargetDelivery`, reached through the private store. */
function storeOf(sessions: SessionDelivery): {
  deleteDelivery(originSessionId: string, messageId: string): boolean;
  deleteTargetDelivery(targetKey: string, messageId: string): boolean;
} {
  return (sessions as unknown as { store: {
    deleteDelivery(originSessionId: string, messageId: string): boolean;
    deleteTargetDelivery(targetKey: string, messageId: string): boolean;
  } }).store;
}

test('SQLite: deleting delivery rows keeps O(1) counters and blocked sets exact and survives restart', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t, sessionId => sessionId === 'bad-unknown' ? 'disconnect' : sessionId === 'bad-rejected' ? 'reject' : 'accept');
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
  sessions.bind({ originSessionId: 'broken', host: 'dsh', sessionId: 'bad-unknown' });
  sessions.enqueue({ originSessionId: 'owner', messageId: 'ok-1', text: 'ok' });
  sessions.enqueue({ originSessionId: 'broken', messageId: 'bad-1', text: 'unknown body' });
  sessions.enqueueTarget({ targetKey: 'sub:healthy', host: 'dsh', sessionId: 'healthy', messageId: 't1', text: 'ok target' });
  sessions.enqueueTarget({ targetKey: 'sub:bad', host: 'dsh', sessionId: 'bad-rejected', messageId: 't1', text: 'bad target' });
  await sessions.reconcile();
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)), 'baseline counters match a full scan');
  assert.equal(sessions.summary().blockedOrigins, 1);
  assert.equal(sessions.summary().blockedTargets, 1);
  assert.equal(sessions.summary().deliveries.total, 2);
  assert.equal(sessions.summary().subscriberDeliveries.total, 2);

  const store = storeOf(sessions);
  // Deleting the blocking owner (unknown) row clears blockedOrigins and decrements the unknown bucket.
  assert.equal(store.deleteDelivery('broken', 'bad-1'), true);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
  assert.equal(sessions.summary().blockedOrigins, 0);
  assert.equal(sessions.summary().deliveries.total, 1);
  assert.equal(sessions.summary().deliveries.unknown, 0);
  assert.equal(sessions.summary().deliveries.accepted, 1);

  // Deleting the blocking target (rejected) row clears blockedTargets and the rejected bucket.
  assert.equal(store.deleteTargetDelivery('sub:bad', 't1'), true);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
  assert.equal(sessions.summary().blockedTargets, 0);
  assert.equal(sessions.summary().subscriberDeliveries.total, 1);
  assert.equal(sessions.summary().subscriberDeliveries.rejected, 0);
  assert.equal(sessions.summary().subscriberDeliveries.accepted, 1);

  // Deleting a row that does not exist is a no-op that returns false.
  assert.equal(store.deleteDelivery('broken', 'bad-1'), false);
  assert.equal(store.deleteTargetDelivery('sub:bad', 't1'), false);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));

  await sessions.close();
  // Re-open the same DB file: the deletions persisted and counters rebuild to the same exact values.
  const restored = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => restored.close());
  assert.deepEqual(restored.summary(), fullScan(dbPathOf(root)));
  assert.equal(restored.summary().deliveries.total, 1);
  assert.equal(restored.summary().subscriberDeliveries.total, 1);
  assert.equal(restored.get({ originSessionId: 'owner', messageId: 'ok-1' }).status, 'accepted');
  assert.equal(restored.getTarget({ targetKey: 'sub:healthy', messageId: 't1' }).status, 'accepted');
});

test('SQLite: discardRejectedDelivery removes only rejected rows and refuses accepted/absent ones', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t, sessionId => sessionId === 'bad-rejected' ? 'reject' : 'accept');
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'ok-owner', host: 'dsh', sessionId: 'healthy-owner' });
  sessions.bind({ originSessionId: 'bad-owner', host: 'dsh', sessionId: 'bad-rejected' });
  sessions.enqueue({ originSessionId: 'ok-owner', messageId: 'ok', text: 'ok body' });
  sessions.enqueue({ originSessionId: 'bad-owner', messageId: 'bad', text: 'bad body' });
  sessions.enqueueTarget({ targetKey: 'sub:bad', host: 'dsh', sessionId: 'bad-rejected', messageId: 't-bad', text: 'bad target' });
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'bad-owner', messageId: 'bad' }).status, 'rejected');
  assert.equal(sessions.getTarget({ targetKey: 'sub:bad', messageId: 't-bad' }).status, 'rejected');

  const before = sessions.summary();
  // Accepted rows and absent ids are never discarded.
  assert.equal(sessions.discardRejectedDelivery('owner', 'ok-owner', 'ok'), false);
  assert.equal(sessions.discardRejectedDelivery('target', 'sub:healthy', 'missing'), false);
  assert.deepEqual(sessions.summary(), before);

  // Genuinely rejected rows are removed with exact O(1) counters and no blocked scope left behind.
  assert.equal(sessions.discardRejectedDelivery('owner', 'bad-owner', 'bad'), true);
  assert.equal(sessions.discardRejectedDelivery('target', 'sub:bad', 't-bad'), true);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
  assert.equal(sessions.summary().blockedOrigins, 0);
  assert.equal(sessions.summary().blockedTargets, 0);
  assert.equal(sessions.summary().deliveries.rejected, 0);
  assert.equal(sessions.summary().subscriberDeliveries.rejected, 0);
});

test('SQLite: discardPendingDelivery removes only a never-sent pending row and refuses attempts>0 / accepted / unknown / dispatching', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t, sessionId => sessionId === 'bad-unknown' ? 'disconnect' : 'accept');
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
  sessions.bind({ originSessionId: 'broken', host: 'dsh', sessionId: 'bad-unknown' });

  // An accepted row and an unknown row are created by reconciling; a fresh row is left untouched.
  sessions.enqueue({ originSessionId: 'owner', messageId: 'done', text: 'sent ok' });
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'owner', messageId: 'done' }).status, 'accepted');
  sessions.enqueue({ originSessionId: 'broken', messageId: 'unknown', text: 'lost' });
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'broken', messageId: 'unknown' }).status, 'unknown');
  // Enqueued last and never reconciled: status pending, attempts 0 — the only deletable shape.
  sessions.enqueue({ originSessionId: 'owner', messageId: 'fresh', text: 'never sent' });
  assert.equal(sessions.get({ originSessionId: 'owner', messageId: 'fresh' }).attempts, 0);

  const before = sessions.summary();
  const rawStore = (sessions as unknown as { store: { findDelivery(o: string, m: string): { attempts: number; status: string } | undefined } }).store;

  // A live accepted row, an unknown row and an absent id are never deleted.
  assert.equal(sessions.discardPendingDelivery('owner', 'owner', 'done'), false);
  assert.equal(sessions.discardPendingDelivery('owner', 'broken', 'unknown'), false);
  assert.equal(sessions.discardPendingDelivery('owner', 'owner', 'missing'), false);

  // A pending row that already has attempts > 0 was handed to a host once: never delete it. A dispatching
  // row is in flight: never delete it either. (Simulate both in-flight states on the live row object; the
  // guard must reject on status/attempts, not on the counter maps.)
  const fresh = rawStore.findDelivery('owner', 'fresh')!;
  fresh.attempts = 1;
  assert.equal(sessions.discardPendingDelivery('owner', 'owner', 'fresh'), false, 'attempts > 0 is refused');
  fresh.attempts = 0;
  fresh.status = 'dispatching';
  assert.equal(sessions.discardPendingDelivery('owner', 'owner', 'fresh'), false, 'dispatching is refused');
  fresh.status = 'pending';
  assert.deepEqual(sessions.summary(), before, 'every refusal leaves the counters untouched');

  // The genuinely never-dispatched pending row is deleted with exact O(1) counters.
  assert.equal(sessions.discardPendingDelivery('owner', 'owner', 'fresh'), true);
  assert.equal(sessions.hasDelivery('owner', 'fresh'), false);
  assert.equal(sessions.summary().deliveries.pending, 0);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
});

test('SQLite S7: a failing COMMIT during deleteDelivery/deleteTargetDelivery rolls back memory, status maps, counters, blocked sets and DB with zero drift', async t => {
  // Owner row: delete a blocked (unknown) row whose COMMIT fails -> everything must roll back to baseline.
  {
    const root = await makeRoot(t);
    const host = await startHost(t, sessionId => sessionId === 'bad-unknown' ? 'disconnect' : 'accept');
    const real = openGatewaySqlite(dbPathOf(root));
    const failing = new FailingDb(real);
    const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
    t.after(() => real.close());
    t.after(() => sessions.close());
    sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
    sessions.bind({ originSessionId: 'broken', host: 'dsh', sessionId: 'bad-unknown' });
    sessions.enqueue({ originSessionId: 'owner', messageId: 'ok', text: 'ok body' });
    sessions.enqueue({ originSessionId: 'broken', messageId: 'u1', text: 'unknown body' });
    await sessions.reconcile();
    assert.equal(sessions.get({ originSessionId: 'broken', messageId: 'u1' }).status, 'unknown');

    const baseline = sessions.summary();
    const scan = fullScan(dbPathOf(root));
    assert.deepEqual(baseline, scan, 'baseline counters == full DB scan');
    assert.equal(baseline.blockedOrigins, 1);
    const rawStore = (sessions as unknown as { store: { deliveryStatusByKey: Map<string, string> } }).store;
    assert.equal(rawStore.deliveryStatusByKey.get(JSON.stringify(['broken', 'u1'])), 'unknown');

    // The DELETE statement runs against real SQLite but its COMMIT fails and rolls back.
    failing.failMode = 'commit';
    assert.throws(() => storeOf(sessions).deleteDelivery('broken', 'u1'));
    assert.equal(sessions.healthy, false, 'a COMMIT failure flips healthy to false');

    assert.deepEqual(memoryDeliveryCounts(sessions, 'broken'), { total: 1, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 1, rejected: 0 }, 'memory array + counters rolled back');
    assert.equal(rawStore.deliveryStatusByKey.get(JSON.stringify(['broken', 'u1'])), 'unknown', 'status map rolled back');
    assert.deepEqual(sessions.summary(), baseline, 'O(1) counters rolled back with zero drift');
    assert.equal(sessions.summary().blockedOrigins, 1, 'blockedOrigins did not drift');
    assert.deepEqual(fullScan(dbPathOf(root)), scan, 'the DB row was not deleted (COMMIT rolled back)');
  }

  // Target row: delete a blocked (rejected) row whose COMMIT fails -> blockedTargets must not drift either.
  {
    const root = await makeRoot(t);
    const host = await startHost(t, sessionId => sessionId === 'bad-rejected' ? 'reject' : 'accept');
    const real = openGatewaySqlite(dbPathOf(root));
    const failing = new FailingDb(real);
    const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
    t.after(() => real.close());
    t.after(() => sessions.close());
    sessions.enqueueTarget({ targetKey: 'sub:bad', host: 'dsh', sessionId: 'bad-rejected', messageId: 't1', text: 'bad target' });
    await sessions.reconcile();
    assert.equal(sessions.getTarget({ targetKey: 'sub:bad', messageId: 't1' }).status, 'rejected');

    const baseline = sessions.summary();
    const scan = fullScan(dbPathOf(root));
    assert.deepEqual(baseline, scan);
    assert.equal(baseline.blockedTargets, 1);
    const rawStore = (sessions as unknown as { store: { targetStatusByKey: Map<string, string>; listTargetDeliveriesByTarget(k: string): Array<{ status: string }> } }).store;
    assert.equal(rawStore.targetStatusByKey.get(JSON.stringify(['sub:bad', 't1'])), 'rejected');

    failing.failMode = 'commit';
    assert.throws(() => storeOf(sessions).deleteTargetDelivery('sub:bad', 't1'));
    assert.equal(sessions.healthy, false);

    const targetRows = rawStore.listTargetDeliveriesByTarget('sub:bad');
    assert.equal(targetRows.length, 1, 'target row still in the in-memory array');
    assert.equal(targetRows[0]!.status, 'rejected');
    assert.equal(rawStore.targetStatusByKey.get(JSON.stringify(['sub:bad', 't1'])), 'rejected', 'target status map rolled back');
    assert.deepEqual(sessions.summary(), baseline, 'O(1) counters rolled back with zero drift');
    assert.equal(sessions.summary().blockedTargets, 1, 'blockedTargets did not drift');
    assert.deepEqual(fullScan(dbPathOf(root)), scan, 'the DB row was not deleted (COMMIT rolled back)');
  }
});


test('SQLite M1+M2: a failing BEGIN rolls back to pending and keeps memory, counters and DB in agreement', async t => {
  const root = await makeRoot(t);
  const real = openGatewaySqlite(dbPathOf(root));
  const failing = new FailingDb(real);
  const sessions = new SessionDelivery(root, hostsFor('http://127.0.0.1:9'), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
  t.after(() => real.close());
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'must not be stranded in dispatching' });
  assert.equal(sessions.getBindingStatus('parent').deliveries.pending, 1, 'precondition: pending before reconcile');

  // The pumpQueue dispatch transaction cannot even BEGIN.
  failing.failMode = 'begin';
  await sessions.reconcile();

  assert.equal(sessions.healthy, false, 'a transaction-level write failure flips healthy to false (fail-closed)');
  // Never stuck in `dispatching`: the in-memory delivery was restored to its pre-write value.
  assert.deepEqual(memoryDeliveryCounts(sessions, 'parent'), { total: 1, pending: 1, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 });
  // Three-way agreement: O(1) summary == live memory == full DB table scan.
  assert.deepEqual(sessions.summary().deliveries, memoryDeliveryCounts(sessions, 'parent'));
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
  assert.equal(sessions.summary().deliveries.pending, 1);
});

test('SQLite M1+M2: a failing COMMIT after the statement executed rolls back with no counter drift', async t => {
  const root = await makeRoot(t);
  const host = await startHost(t);
  const real = openGatewaySqlite(dbPathOf(root));
  const failing = new FailingDb(real);
  const sessions = new SessionDelivery(root, hostsFor(host.url), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
  t.after(() => real.close());
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'accepted then rollback' });

  // Let the `dispatching` transaction commit, then fail the `accepted` transaction at COMMIT time:
  // its UPDATE ran against real SQLite, was rolled back, so the row must still say `dispatching`.
  failing.failMode = 'commit';
  failing.skip = 1;
  await sessions.reconcile();

  assert.equal(sessions.healthy, false, 'a COMMIT failure flips healthy to false');
  assert.equal(host.calls.length, 1, 'the host did admit the batch before the persistence COMMIT failed');
  // DB is the pre-transaction value (`dispatching` from the earlier committed transaction) — not accepted.
  const scanned = fullScan(dbPathOf(root));
  assert.equal(scanned.deliveries.dispatching, 1);
  assert.equal(scanned.deliveries.accepted, 0);
  // Memory restored to the pre-rollback `dispatching` value; text is reinstated (the accepted strip was undone).
  assert.deepEqual(memoryDeliveryCounts(sessions, 'parent'), { total: 1, pending: 0, dispatching: 1, retrying: 0, accepted: 0, unknown: 0, rejected: 0 });
  // O(1) counters never advanced to `accepted`: summary == DB full scan, byte for byte.
  assert.deepEqual(sessions.summary(), scanned);
  assert.equal(sessions.summary().deliveries.accepted, 0, 'no counter drift toward accepted');
});

test('SQLite S1(a): a one-time import records a durable marker and never re-imports a stale session-delivery.json', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');
  const jsonSessions = new SessionDelivery(root, hosts);
  jsonSessions.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });
  for (const id of ['a', 'b']) jsonSessions.enqueue({ originSessionId: 'o', messageId: id, text: `body ${id}` });
  await jsonSessions.close();

  const first = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  assert.equal(first.summary().deliveries.total, 2, 'the JSON queue was imported once');
  await first.close();
  const ro = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const marker = ro.get("SELECT value FROM meta WHERE key = 'session_delivery_imported_at'");
  ro.close();
  assert.ok(marker && String(marker.value).length > 0, 'the import marker is persisted in meta');

  // Operator clears the SQLite queue; the source JSON is still sitting next to it.
  const rw = openGatewaySqlite(dbPathOf(root));
  rw.exec('DELETE FROM session_deliveries'); rw.exec('DELETE FROM session_target_deliveries'); rw.exec('DELETE FROM session_bindings');
  rw.close();

  const again = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  t.after(() => again.close());
  assert.equal(again.summary().deliveries.total, 0, 'the stale session-delivery.json is not resurrected once the marker exists');
});

test('SQLite S1(b): populated tables with no import marker plus a session-delivery.json fail closed', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');
  const seeded = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  seeded.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });
  seeded.enqueue({ originSessionId: 'o', messageId: 'live', text: 'live row already in sqlite' });
  await seeded.close();

  const iso = new Date().toISOString();
  await writeFile(join(root, 'session-delivery.json'), JSON.stringify({
    version: 1,
    bindings: [{ originSessionId: 'o', host: 'dsh', sessionId: 's', createdAt: iso, hostFingerprint: 'fp' }],
    deliveries: [],
  }));
  assert.throws(() => new SessionDelivery(root, hosts, { storageBackend: 'sqlite' }), /already contain data|import marker|Refusing to import/i);
});

test('SQLite S6: the constructor rejects options without db, dbPath or a non-empty directory', () => {
  assert.throws(() => new SqliteSessionDeliveryStore({}), /db, dbPath, or directory/);
  assert.throws(() => new SqliteSessionDeliveryStore({ directory: '   ' }), /db, dbPath, or directory/);
});

test('SQLite S7: an out-of-enum status row fails the restart closed instead of producing NaN counters', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');
  const seeded = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  seeded.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });
  seeded.enqueue({ originSessionId: 'o', messageId: 'm', text: 'body' });
  await seeded.close();

  const db = openGatewaySqlite(dbPathOf(root));
  db.run("UPDATE session_deliveries SET status = 'corrupt' WHERE message_id = 'm'");
  db.close();
  assert.throws(() => new SessionDelivery(root, hosts, { storageBackend: 'sqlite' }), /invalid delivery status|Corrupt/i);
});

test('SQLite: session_host_migrate re-stamps fingerprints, releases mismatch unknown, audits and survives restart', async t => {
  const root = await makeRoot(t);
  const oldHost = await startHost(t);
  const newHost = await startHost(t);
  let sessions = new SessionDelivery(root, hostsFor(oldHost.url), { storageBackend: 'sqlite' });
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'accepted-history', text: 'accepted before the move' });
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'accepted-history' }).status, 'accepted');
  sessions.enqueue({ originSessionId: 'parent', messageId: 'mismatch-blocked', text: 'blocked by the changed host destination' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'crashed-unknown', text: 'crashed during host admission' });
  sessions.enqueueTarget({ targetKey: 'sub:dsh:other-session', host: 'dsh', sessionId: 'other-session', messageId: 'target-blocked', text: 'blocked target' });
  await sessions.close();

  sessions = new SessionDelivery(root, hostsFor(newHost.url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'unknown');
  assert.match(sessions.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).error ?? '', /session_host_migrate/);
  assert.equal(sessions.getTarget({ targetKey: 'sub:dsh:other-session', messageId: 'target-blocked' }).status, 'unknown');
  // A real crash-in-flight unknown (attempts > 0) must never be released by the migration.
  const store = (sessions as any).store;
  const crashed = store.findDelivery('parent', 'crashed-unknown');
  crashed.status = 'unknown'; crashed.attempts = 1;
  crashed.error = 'Gateway restarted during host admission; verify the host before resolving';
  store.updateDeliveries([crashed]);
  assert.equal(sessions.summary().deliveries.unknown, 2);

  const result = sessions.migrateHost({ host: 'dsh', confirm: true, note: 'sqlite host port moved', releaseMismatchUnknown: true });
  assert.equal(result.host, 'dsh');
  assert.equal(result.updatedBindings, 1);
  assert.equal(result.updatedDeliveries, 3);
  assert.equal(result.releasedDeliveries, 1);
  assert.equal(result.updatedTargetDeliveries, 1);
  assert.equal(result.releasedTargetDeliveries, 1);
  assert.equal(result.note, 'sqlite host port moved');
  assert.equal(JSON.stringify(result).includes('hostFingerprint'), false);

  const db = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const bindingExtra = JSON.parse(String(db.get('SELECT extra_json AS extra FROM session_bindings')!.extra));
  const deliveryExtras = db.all('SELECT extra_json AS extra FROM session_deliveries').map(row => JSON.parse(String(row.extra)));
  const targetExtras = db.all('SELECT extra_json AS extra FROM session_target_deliveries').map(row => JSON.parse(String(row.extra)));
  const migrations = db.all('SELECT * FROM session_host_migrations ORDER BY seq');
  const schemaVersion = String(db.get("SELECT value FROM meta WHERE key = 'schema_version'")!.value);
  db.close();
  assert.equal(schemaVersion, '1', 'the additive audit table keeps SQLITE_SCHEMA_VERSION = 1');
  for (const extra of [...deliveryExtras, ...targetExtras]) assert.equal(extra.hostFingerprint, bindingExtra.hostFingerprint);
  assert.equal(migrations.length, 1);
  assert.equal(String(migrations[0]!.migration_id), result.migrationId);
  assert.equal(String(migrations[0]!.host), 'dsh');

  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'pending');
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'crashed-unknown' }).status, 'unknown');
  assert.equal(sessions.getTarget({ targetKey: 'sub:dsh:other-session', messageId: 'target-blocked' }).status, 'pending');
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: 'sub:dsh:other-session', messageId: 'target-blocked' }).status, 'accepted');
  assert.equal(newHost.calls.length, 2);
  assert.equal(oldHost.calls.length, 1);
  assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));

  await sessions.close();
  const restored = new SessionDelivery(root, hostsFor(newHost.url), { storageBackend: 'sqlite' });
  t.after(() => restored.close());
  assert.equal(restored.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'accepted');
  assert.deepEqual((restored as any).store.listHostMigrations(), [result]);
});

test('SQLite: session_host_migrate COMMIT failure rolls back memory, counters and DB with zero drift', async t => {
  const root = await makeRoot(t);
  const first = new SessionDelivery(root, hostsFor('http://127.0.0.1:1'), { storageBackend: 'sqlite' });
  first.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  first.enqueue({ originSessionId: 'parent', messageId: 'blocked', text: 'blocked' });
  await first.close();

  const real = openGatewaySqlite(dbPathOf(root));
  const failing = new FailingDb(real);
  const sessions = new SessionDelivery(root, hostsFor('http://127.0.0.1:2'), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
  t.after(() => real.close());
  t.after(() => sessions.close());
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'blocked' }).status, 'unknown');
  const baseline = sessions.summary();
  const scan = fullScan(dbPathOf(root));
  const rawStore = (sessions as any).store;
  const beforeFingerprint = rawStore.loadBindings()[0].hostFingerprint;
  assert.deepEqual(baseline, scan);
  assert.equal(baseline.blockedOrigins, 1);

  failing.failMode = 'commit';
  assert.throws(() => sessions.migrateHost({ host: 'dsh', confirm: true, note: 'commit must fail', releaseMismatchUnknown: true }));
  assert.equal(sessions.healthy, false, 'a COMMIT failure flips healthy to false');
  assert.equal(rawStore.loadBindings()[0].hostFingerprint, beforeFingerprint, 'binding fingerprint rolled back in memory');
  assert.equal(rawStore.findDelivery('parent', 'blocked').status, 'unknown', 'delivery status rolled back in memory');
  assert.equal(rawStore.listHostMigrations().length, 0, 'no audit record survived the rollback');
  assert.deepEqual(sessions.summary(), baseline, 'O(1) counters rolled back with zero drift');
  assert.deepEqual(fullScan(dbPathOf(root)), scan, 'the DB rows did not change (COMMIT rolled back)');
  const check = openGatewaySqlite(dbPathOf(root), { readOnly: true });
  const count = Number((check.get('SELECT COUNT(*) AS c FROM session_host_migrations')!.c as number | bigint));
  check.close();
  assert.equal(count, 0);
});

test('SQLite: a DSH 401 AUTH_FAILED stays a rejected row with errorCode/httpStatus across restart and after resolve retries', async t => {
  const root = await makeRoot(t);
  let authOk = false;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    if (!authOk) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('secret invalid credential'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${address.port}`;
  let sessions = new SessionDelivery(root, hostsFor(url), { storageBackend: 'sqlite' });
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'needs auth' });
  await sessions.reconcile();
  const rejected = sessions.get({ originSessionId: 'parent', messageId: 'm1' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.errorCode, 'AUTH_FAILED');
  assert.equal(rejected.httpStatus, 401);
  assert.equal(sessions.summary().deliveries.unknown, 0);
  await sessions.close();

  sessions = new SessionDelivery(root, hostsFor(url), { storageBackend: 'sqlite' });
  t.after(() => sessions.close());
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'm1' }).errorCode, 'AUTH_FAILED');
  authOk = true;
  const resolved = sessions.resolve({ originSessionId: 'parent', messageId: 'm1', accepted: false, note: 'credential fixed' });
  assert.equal(resolved.status, 'pending');
  assert.equal(resolved.errorCode, undefined);
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'm1' }).status, 'accepted');
});

test('SQLite: one-time import from session-delivery.json preserves hostMigrations audit records across restart', async t => {
  const root = await makeRoot(t);
  const jsonSessions = new SessionDelivery(root, hostsFor('http://127.0.0.1:1'));
  jsonSessions.bind({ originSessionId: 'o', host: 'dsh', sessionId: 's' });
  await jsonSessions.close();

  const movedJson = new SessionDelivery(root, hostsFor('http://127.0.0.1:2'));
  const migration = movedJson.migrateHost({ host: 'dsh', confirm: true, note: 'pre-sqlite migration', releaseMismatchUnknown: true });
  await movedJson.close();

  const imported = new SessionDelivery(root, hostsFor('http://127.0.0.1:2'), { storageBackend: 'sqlite' });
  assert.deepEqual((imported as any).store.listHostMigrations(), [migration]);
  await imported.close();

  const reopened = new SessionDelivery(root, hostsFor('http://127.0.0.1:2'), { storageBackend: 'sqlite' });
  t.after(() => reopened.close());
  assert.deepEqual((reopened as any).store.listHostMigrations(), [migration]);
});

test('SQLite + JSON P2-1: O(1) lookup maps stay exact across upsert/insert/delete, rollback, monotonic ord, and restart', async t => {
  // (a) SQLite: monotonic ord within one transaction + rollback zero-drift for binding/delivery/target maps.
  {
    const root = await makeRoot(t);
    const real = openGatewaySqlite(dbPathOf(root));
    const failing = new FailingDb(real);
    const sessions = new SessionDelivery(root, hostsFor('http://127.0.0.1:9'), { storageBackend: 'sqlite', db: failing as unknown as GatewaySqliteDatabase });
    t.after(() => real.close());
    t.after(() => sessions.close());

    const store = storeOf(sessions) as unknown as {
      findBinding(origin: string): { originSessionId: string; sessionId: string; capabilities?: { pm?: boolean } } | undefined;
      findDelivery(origin: string, messageId: string): { messageId: string; status: string } | undefined;
      findTargetDelivery(targetKey: string, messageId: string): { messageId: string; status: string } | undefined;
      upsertBinding(binding: unknown): void;
      deleteDelivery(origin: string, messageId: string): boolean;
      deleteTargetDelivery(targetKey: string, messageId: string): boolean;
      transaction<T>(fn: () => T): T;
    };

    // Two new bindings inserted inside ONE transaction must receive strictly distinct monotonic ords.
    store.transaction(() => {
      sessions.bind({ originSessionId: 'o1', host: 'dsh', sessionId: 's1' });
      sessions.bind({ originSessionId: 'o2', host: 'dsh', sessionId: 's2' });
    });
    const ords = real.all('SELECT origin_session_id, ord FROM session_bindings ORDER BY ord').map(r => [r.origin_session_id, Number(r.ord)]);
    assert.deepEqual(ords, [['o1', 0], ['o2', 1]]);
    assert.equal(store.findBinding('o1')?.sessionId, 's1');
    assert.equal(store.findBinding('o2')?.sessionId, 's2');
    assert.equal(store.findBinding('missing'), undefined);

    sessions.enqueue({ originSessionId: 'o1', messageId: 'm1', text: 'hello' });
    sessions.enqueueTarget({ targetKey: 'sub:o1', host: 'dsh', sessionId: 's1', messageId: 't1', text: 'sub-hello' });
    assert.equal(store.findDelivery('o1', 'm1')?.messageId, 'm1');
    assert.equal(store.findTargetDelivery('sub:o1', 't1')?.messageId, 't1');

    // Roll back a composite transaction that updates a binding, inserts a new binding, and deletes a delivery.
    assert.throws(() => store.transaction(() => {
      sessions.declareCapabilities({ originSessionId: 'o1', host: 'dsh', sessionId: 's1', capabilities: { pm: true, resident: false, homeCwd: root } });
      sessions.bind({ originSessionId: 'o3', host: 'dsh', sessionId: 's3' });
      store.deleteDelivery('o1', 'm1');
      assert.equal(store.findBinding('o1')?.capabilities?.pm, true);
      assert.equal(store.findBinding('o3')?.sessionId, 's3');
      assert.equal(store.findDelivery('o1', 'm1'), undefined);
      throw new Error('force-rollback');
    }), /force-rollback/);

    // Every map must be restored to pre-transaction state with zero drift.
    assert.equal(store.findBinding('o1')?.capabilities, undefined);
    assert.equal(store.findBinding('o3'), undefined);
    assert.equal(store.findDelivery('o1', 'm1')?.messageId, 'm1');
    assert.deepEqual(sessions.summary(), fullScan(dbPathOf(root)));
  }

  // (b) JSON backend: transaction rollback rebuilds lookup maps to point at the restored live objects.
  {
    const root = await makeRoot(t);
    const sessions = new SessionDelivery(root, hostsFor('http://127.0.0.1:9'), { storageBackend: 'json' });
    t.after(() => sessions.close());
    sessions.bind({ originSessionId: 'o-json', host: 'dsh', sessionId: 's-json' });
    sessions.enqueue({ originSessionId: 'o-json', messageId: 'm-json', text: 'keep' });
    const store = storeOf(sessions) as unknown as {
      findBinding(origin: string): { originSessionId: string; capabilities?: { pm?: boolean } } | undefined;
      findDelivery(origin: string, messageId: string): { messageId: string } | undefined;
      loadBindings(): Array<{ originSessionId: string }>;
      listActiveDeliveries(): Array<{ messageId: string }>;
      transaction<T>(fn: () => T): T;
    };
    assert.throws(() => store.transaction(() => {
      sessions.declareCapabilities({ originSessionId: 'o-json', host: 'dsh', sessionId: 's-json', capabilities: { pm: true, resident: false, homeCwd: root } });
      sessions.enqueue({ originSessionId: 'o-json', messageId: 'm-temp', text: 'temp' });
      throw new Error('json-rollback');
    }), /json-rollback/);

    assert.equal(store.findBinding('o-json')?.capabilities, undefined);
    assert.equal(store.findDelivery('o-json', 'm-temp'), undefined);
    // Reference equality: maps must point at the live restored state array elements, not stale clones.
    assert.equal(store.findBinding('o-json'), store.loadBindings()[0]);
    assert.equal(store.findDelivery('o-json', 'm-json'), store.listActiveDeliveries()[0]);
  }
});

test('SQLite backend round-trips legacy capabilities and optional roleKind/roleId fields', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');
  const legacyCaps = { pm: true, resident: false, homeCwd: root };
  const extendedCaps = { pm: true, resident: true, homeCwd: root, roleKind: 'pm' as const, roleId: 'sa-pm-root' };

  const first = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  first.declareCapabilities({ originSessionId: 'sq-legacy', host: 'dsh', sessionId: 's-legacy', capabilities: legacyCaps });
  first.declareCapabilities({ originSessionId: 'sq-extended', host: 'dsh', sessionId: 's-extended', capabilities: extendedCaps });
  first.close();

  const reloaded = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.capabilitiesOf('sq-legacy'), legacyCaps);
  assert.deepEqual(reloaded.capabilitiesOf('sq-extended'), extendedCaps);
});

test('SQLite backend persists one-time additive backfill of roleKind/roleId and enforces permanent freeze', async t => {
  const root = await makeRoot(t);
  const hosts = hostsFor('http://127.0.0.1:9');

  const initial = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  initial.declareCapabilities({ originSessionId: 'sq-bob', host: 'dsh', sessionId: 's-bob', capabilities: { pm: false, resident: true, homeCwd: root } });
  initial.declareCapabilities({ originSessionId: 'sq-alice', host: 'dsh', sessionId: 's-alice', capabilities: { pm: true, resident: true, homeCwd: root } });
  initial.declareCapabilities({ originSessionId: 'sq-pm', host: 'dsh', sessionId: 's-pm', capabilities: { pm: true, resident: true, homeCwd: root } });
  initial.close();

  const upgraded = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  upgraded.declareCapabilities({
    originSessionId: 'sq-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' },
  });
  upgraded.declareCapabilities({
    originSessionId: 'sq-alice', host: 'dsh', sessionId: 's-alice',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'alice', roleId: 'sa-alice' },
  });
  upgraded.declareCapabilities({
    originSessionId: 'sq-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-root' },
  });
  upgraded.close();

  const reopened = new SessionDelivery(root, hosts, { storageBackend: 'sqlite' });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.capabilitiesOf('sq-bob'), { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' });
  assert.deepEqual(reopened.capabilitiesOf('sq-alice'), { pm: true, resident: true, homeCwd: root, roleKind: 'alice', roleId: 'sa-alice' });
  assert.deepEqual(reopened.capabilitiesOf('sq-pm'), { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-root' });

  // Replay is idempotent; mutation or omission is rejected.
  reopened.declareCapabilities({
    originSessionId: 'sq-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { roleId: 'sa-bob', roleKind: 'bob', homeCwd: root, resident: true, pm: false },
  });
  assert.throws(() => reopened.declareCapabilities({
    originSessionId: 'sq-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-other' },
  }), /frozen/);
  assert.throws(() => reopened.declareCapabilities({
    originSessionId: 'sq-alice', host: 'dsh', sessionId: 's-alice',
    capabilities: { pm: true, resident: true, homeCwd: root },
  }), /frozen/);
});
