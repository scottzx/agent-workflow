import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { SessionDelivery, sessionCapabilitySchema, sessionHostMigrateSchema } from '../src/a2a/session-delivery.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';

test('restart requires reconciliation of dispatching admission, blocks FIFO, and preserves explicit acceptance', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); calls.push(request.rpcId);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}`, headers: { Authorization: 'Bearer private-test-credential' } }) };
  const initial = new SessionDelivery(root, hosts);
  initial.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'existing-session' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'first', text: 'first work' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'second', text: 'second work' });
  await initial.close();
  const file = join(root, 'session-delivery.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  stored.deliveries[0].status = 'dispatching'; stored.deliveries[0].attempts = 1;
  await writeFile(file, JSON.stringify(stored));
  const restored = new SessionDelivery(root, hosts); t.after(() => restored.close());
  assert.equal(restored.get({ originSessionId: 'parent', messageId: 'first' }).status, 'unknown');
  await restored.reconcile(); assert.deepEqual(calls, []);
  restored.resolve({ originSessionId: 'parent', messageId: 'first', accepted: true, note: 'Verified first message is in host history', hostReceiptId: 'host-receipt' });
  await restored.reconcile(); assert.equal(calls.length, 1);
  assert.equal(restored.get({ originSessionId: 'parent', messageId: 'second' }).hostReceiptId, calls[0]);
  const receipt = restored.get({ originSessionId: 'parent', messageId: 'first' });
  assert.equal(receipt.hostReceiptId, 'host-receipt'); assert.equal(receipt.status, 'accepted');
  assert.equal(JSON.stringify(receipt).includes('first work'), false);
  assert.equal((await readFile(file, 'utf8')).includes('private-test-credential'), false);
});

test('saved bindings cannot silently redirect queued messages when an alias changes destination', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-binding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstHost = sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1', headers: { Cookie: 'old-secret' } });
  const initial = new SessionDelivery(root, { host: firstHost });
  initial.bind({ originSessionId: 'parent', host: 'host', sessionId: 'original-session' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'work', text: 'original work' }); await initial.close();
  const changed = new SessionDelivery(root, { host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:2' }) });
  t.after(() => changed.close());
  assert.throws(() => changed.bind({ originSessionId: 'parent', host: 'host', sessionId: 'original-session' }), /session_host_migrate/);
  await changed.reconcile();
  const receipt = changed.get({ originSessionId: 'parent', messageId: 'work' });
  assert.equal(receipt.status, 'unknown'); assert.equal(receipt.attempts, 0);
  assert.match(receipt.error ?? '', /^Saved host configuration is missing or its destination changed/);
  assert.match(receipt.error ?? '', /session_host_migrate/);
  await changed.close();
  // Credential rotation leaves the destination identity intact.
  const rotated = new SessionDelivery(root, { host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1', headers: { Cookie: 'new-secret' } }) });
  t.after(() => rotated.close());
  assert.equal(rotated.bind({ originSessionId: 'parent', host: 'host', sessionId: 'original-session' }).sessionId, 'original-session');
});

test('acknowledging a pending task notice suppresses its automatic delivery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-ack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = new SessionDelivery(root, { host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'host', sessionId: 'session' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'a2a-notice:handled', text: 'already processed task' });
  sessions.acknowledgeNotice('parent', 'handled');
  await sessions.reconcile();
  const receipt = sessions.get({ originSessionId: 'parent', messageId: 'a2a-notice:handled' });
  assert.ok(receipt.processedAt); assert.equal(receipt.attempts, 0);
});

test('a failed durable write cannot be reported as accepted by repeating the same request', async t => {
  for (const operation of ['bind', 'send'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'session-write-failure-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sessions = new SessionDelivery(root, { host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) });
    t.after(() => sessions.close());
    const binding = { originSessionId: 'parent', host: 'host', sessionId: 'session' };
    if (operation === 'send') sessions.bind(binding);
    const file = join(root, 'session-delivery.json');
    await rm(file, { force: true }); await mkdir(file);
    const submit = () => operation === 'bind' ? sessions.bind(binding) : sessions.enqueue({ originSessionId: 'parent', messageId: 'work', text: 'must be durable' });
    assert.throws(submit, /storage is unavailable/);
    assert.equal(sessions.healthy, false);
    assert.throws(submit, /storage is unavailable/);
    assert.throws(() => sessions.get({ originSessionId: 'parent', messageId: 'work' }), /storage is unavailable/);
    assert.throws(() => sessions.getBindingStatus('parent'), /storage is unavailable/);
    assert.equal(typeof sessions.summary().bindings, 'number');
    await sessions.reconcile();
  }
});

test('steer mode persists, detects idempotency conflicts, repumps concurrent enqueue, and suppresses acknowledged process requests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-steer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const delivered: Array<{ rpcId: string; mode: string; text: string }> = [];
  let releaseFirst: (() => void) | undefined;
  const firstArrived = new Promise<void>(resolve => {
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw);
      const item = request.payload.args.request;
      delivered.push({ rpcId: request.rpcId, mode: item.mode, text: item.content[0].text });
      if (delivered.length === 1) {
        resolve();
        await new Promise<void>(done => { releaseFirst = done; });
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address(); assert.ok(address && typeof address !== 'string');
      t.after(() => new Promise<void>(done => server.close(() => done())));
      const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }) };
      const sessions = new SessionDelivery(root, hosts);
      t.after(() => sessions.close());
      sessions.bind({ originSessionId: 'parent-a', host: 'dsh', sessionId: 'sess-a' });
      sessions.bind({ originSessionId: 'parent-b', host: 'dsh', sessionId: 'sess-b' });
      sessions.enqueue({ originSessionId: 'parent-a', messageId: 'msg-1', text: 'first' });
      sessions.enqueue({ originSessionId: 'parent-b', messageId: 'process-request:prc-suppressed', mode: 'steer', text: 'already answered' });
      sessions.acknowledgeProcessRequest('parent-b', 'prc-suppressed');
      assert.throws(() => sessions.enqueue({ originSessionId: 'parent-a', messageId: 'msg-1', mode: 'steer', text: 'first' }), /different content/);
      const pump = sessions.reconcile();
      void firstArrived.then(async () => {
        sessions.enqueue({ originSessionId: 'parent-b', messageId: 'process-request:prc-live', mode: 'steer', text: 'approve bash' });
        const secondPump = sessions.reconcile();
        releaseFirst?.();
        await Promise.all([pump, secondPump]);
      });
    });
  });
  await firstArrived;
  for (let i = 0; i < 40 && delivered.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(delivered.map(item => [item.mode, item.text]), [['queue', 'first'], ['steer', 'approve bash']]);
});

const zeroDeliveries = { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0, unprocessed: 0 };

test('binding status hides host fingerprints and blocks only unknown or rejected admissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-binding-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = { 'dsh-local': sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:9', headers: { Authorization: 'Bearer status-secret-credential' } }) };
  const initial = new SessionDelivery(root, hosts);
  initial.bind({ originSessionId: 'parent-a', host: 'dsh-local', sessionId: 'sess-a' });
  initial.bind({ originSessionId: 'parent-b', host: 'dsh-local', sessionId: 'sess-b' });
  initial.bind({ originSessionId: 'parent-c', host: 'dsh-local', sessionId: 'sess-c' });
  for (const [originSessionId, messageId, text] of [
    ['parent-a', 'm-unknown', 'body-unknown-secret-text'],
    ['parent-a', 'm-pending', 'body-pending-secret-text'],
    ['parent-a', 'm-accepted', 'body-accepted-secret-text'],
    ['parent-b', 'm-rejected', 'body-rejected-secret-text'],
    ['parent-b', 'm-retrying', 'body-retrying-secret-text'],
  ] as const) initial.enqueue({ originSessionId, messageId, text });
  await initial.close();
  const file = join(root, 'session-delivery.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  const fingerprint = stored.bindings[0].hostFingerprint as string;
  assert.equal(typeof fingerprint, 'string'); assert.ok(fingerprint.length > 0);
  const byId = new Map<string, any>(stored.deliveries.map((delivery: { messageId: string }) => [delivery.messageId, delivery]));
  byId.get('m-unknown').status = 'unknown';
  byId.get('m-pending').status = 'pending';
  byId.get('m-accepted').status = 'accepted';
  byId.get('m-accepted').processedAt = byId.get('m-accepted').updatedAt;
  byId.get('m-rejected').status = 'rejected';
  byId.get('m-retrying').status = 'retrying';
  await writeFile(file, JSON.stringify(stored));
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());
  const missing = sessions.getBindingStatus('missing-origin');
  assert.equal(missing.originSessionId, 'missing-origin');
  assert.equal(missing.bound, false);
  assert.equal(missing.binding, undefined);
  assert.equal(missing.blocked, false);
  assert.deepEqual(missing.deliveries, zeroDeliveries);
  const parentA = sessions.getBindingStatus('parent-a');
  assert.equal(parentA.bound, true);
  assert.equal(parentA.blocked, true);
  assert.deepEqual(parentA.binding, { originSessionId: 'parent-a', host: 'dsh-local', sessionId: 'sess-a', createdAt: parentA.binding!.createdAt });
  assert.equal(Object.hasOwn(parentA.binding!, 'hostFingerprint'), false);
  assert.deepEqual(parentA.deliveries, { total: 3, pending: 1, dispatching: 0, retrying: 0, accepted: 1, unknown: 1, rejected: 0, unprocessed: 2 });
  const parentB = sessions.getBindingStatus('parent-b');
  assert.equal(parentB.bound, true);
  assert.equal(parentB.blocked, true);
  assert.deepEqual(parentB.deliveries, { total: 2, pending: 0, dispatching: 0, retrying: 1, accepted: 0, unknown: 0, rejected: 1, unprocessed: 2 });
  const parentC = sessions.getBindingStatus('parent-c');
  assert.equal(parentC.bound, true);
  assert.equal(parentC.blocked, false);
  assert.deepEqual(parentC.deliveries, zeroDeliveries);
  const summary = sessions.summary();
  assert.deepEqual(summary, {
    bindings: 3,
    blockedOrigins: 2,
    deliveries: { total: 5, pending: 1, dispatching: 0, retrying: 1, accepted: 1, unknown: 1, rejected: 1 },
    subscriberDeliveries: { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 },
    blockedTargets: 0,
  });
  const leaked = JSON.stringify({ missing, parentA, parentB, parentC, summary });
  assert.equal(leaked.includes('hostFingerprint'), false);
  assert.equal(leaked.includes(fingerprint), false);
  assert.equal(leaked.includes('status-secret-credential'), false);
  assert.equal(leaked.includes('secret-text'), false);
});

test('in-flight host admission counts as dispatching and is not blocked', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-binding-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    await held;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'live', text: 'dispatch-body-not-in-status' });
  const pump = sessions.reconcile();
  const deadline = Date.now() + 2000;
  let inflight = sessions.getBindingStatus('parent');
  while (inflight.deliveries.dispatching !== 1) {
    if (Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 10));
    inflight = sessions.getBindingStatus('parent');
  }
  assert.equal(inflight.deliveries.dispatching, 1);
  assert.equal(inflight.blocked, false);
  assert.equal(inflight.bound, true);
  assert.equal(JSON.stringify(inflight).includes('dispatch-body-not-in-status'), false);
  assert.equal(JSON.stringify(inflight).includes('hostFingerprint'), false);
  release();
  await pump;
  const done = sessions.getBindingStatus('parent');
  assert.equal(done.deliveries.accepted, 1);
  assert.equal(done.deliveries.dispatching, 0);
  assert.equal(done.deliveries.unprocessed, 1);
  assert.equal(done.blocked, false);
});

test('gateway session_binding_get and health expose binding stats without credentials', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-binding-gateway-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await serveA2AGateway({
    stateDirectory: root, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', headers: { Authorization: 'Bearer gateway-status-secret' } } },
  }, { report: false });
  t.after(() => host.close());
  await assert.rejects(host.gateway.invoke('session_binding_get', {}));
  const missing = await host.gateway.invoke('session_binding_get', { originSessionId: 'missing-origin' }) as any;
  assert.equal(missing.bound, false);
  assert.equal(missing.blocked, false);
  assert.deepEqual(missing.deliveries, zeroDeliveries);
  await host.gateway.invoke('session_bind', { originSessionId: 'coach-1', host: 'dsh-local', sessionId: 'existing-session' });
  const bound = await host.gateway.invoke('session_binding_get', { originSessionId: 'coach-1' }) as any;
  assert.equal(bound.bound, true);
  assert.equal(bound.blocked, false);
  assert.equal(bound.binding.host, 'dsh-local');
  assert.equal(bound.binding.sessionId, 'existing-session');
  assert.equal(bound.binding.hostFingerprint, undefined);
  const health = await (await fetch(`http://127.0.0.1:${host.port}/health`)).json() as any;
  assert.equal(health.status, 'ok');
  assert.equal(health.sessionDelivery, 'ok');
  assert.deepEqual(health.sessionDeliveryStats, {
    bindings: 1,
    blockedOrigins: 0,
    deliveries: { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 },
    subscriberDeliveries: { total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 },
    blockedTargets: 0,
  });
  const leaked = JSON.stringify({ missing, bound, health });
  assert.equal(leaked.includes('hostFingerprint'), false);
  assert.equal(leaked.includes('gateway-status-secret'), false);
  const file = join(root, 'session-delivery.json');
  await rm(file, { force: true }); await mkdir(file);
  await assert.rejects(host.gateway.invoke('session_bind', { originSessionId: 'coach-2', host: 'dsh-local', sessionId: 'other-session' }), /storage is unavailable/);
  await assert.rejects(host.gateway.invoke('session_binding_get', { originSessionId: 'coach-1' }), /storage is unavailable/);
  const degradedResponse = await fetch(`http://127.0.0.1:${host.port}/health`);
  assert.equal(degradedResponse.status, 503);
  const degraded = await degradedResponse.json() as any;
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.sessionDelivery, 'storage-unavailable');
  assert.equal(degraded.sessionDeliveryStats.bindings, 1);
  assert.equal(degraded.sessionDeliveryStats.blockedOrigins, 0);
  assert.equal(JSON.stringify(degraded).includes('gateway-status-secret'), false);
  assert.equal(JSON.stringify(degraded).includes('hostFingerprint'), false);
});

test('subscriber target queues stay isolated when one target is rejected or unknown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-target-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const sessionId = request.payload?.args?.request?.sessionId as string | undefined;
    if (sessionId === 'bad-unknown') { req.socket.destroy(); return; }
    if (sessionId === 'bad-rejected') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: false } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const hosts = {
    dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}`, headers: { Authorization: 'Bearer target-queue-secret' } }),
    codex: sessionHostSchema.parse({ kind: 'codex', executable: 'codex' }),
  };
  const legacy = { version: 1, bindings: [], deliveries: [] };
  await writeFile(join(root, 'session-delivery.json'), JSON.stringify(legacy));
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());
  const codexId = '11111111-1111-4111-8111-111111111111';
  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });
  const beforeTargets = JSON.parse(await readFile(join(root, 'session-delivery.json'), 'utf8'));
  assert.equal(Object.hasOwn(beforeTargets, 'targetDeliveries'), false);
  assert.deepEqual(sessions.resolveTarget({ originSessionId: 'owner' }), { host: 'dsh', sessionId: 'owner-session' });
  assert.throws(() => sessions.resolveTarget({ originSessionId: 'missing' }), /not bound/);
  assert.throws(() => sessions.resolveTarget({ host: 'missing', sessionId: 'x' }), /Unknown session host/);
  assert.throws(() => sessions.resolveTarget({ host: 'codex', sessionId: 'not-a-uuid' }), /UUID/);
  assert.deepEqual(sessions.resolveTarget({ host: 'codex', sessionId: codexId }), { host: 'codex', sessionId: codexId });
  sessions.enqueue({ originSessionId: 'owner', messageId: 'owner-1', text: 'owner body secret' });
  const ownerKey = 'owner';
  const rejectedKey = 'sub:dsh:bad-rejected';
  const unknownKey = 'sub:dsh:bad-unknown';
  const healthyKey = 'sub:dsh:healthy-session';
  for (const [targetKey, sessionId, messageId] of [
    [rejectedKey, 'bad-rejected', 'sub-1'],
    [unknownKey, 'bad-unknown', 'sub-1'],
    [healthyKey, 'healthy-session', 'sub-1'],
  ] as const) {
    sessions.enqueueTarget({ targetKey, host: 'dsh', sessionId, messageId, text: `body ${sessionId} secret`, mode: 'queue', notice: { form: 'notice', summary: '订阅' } });
  }
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: ownerKey, messageId: 'owner-1' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: healthyKey, messageId: 'sub-1' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: rejectedKey, messageId: 'sub-1' }).status, 'rejected');
  assert.equal(sessions.getTarget({ targetKey: unknownKey, messageId: 'sub-1' }).status, 'unknown');
  sessions.enqueue({ originSessionId: 'owner', messageId: 'owner-2', text: 'owner second secret' });
  sessions.enqueueTarget({ targetKey: healthyKey, host: 'dsh', sessionId: 'healthy-session', messageId: 'sub-2', text: 'healthy second secret' });
  sessions.enqueueTarget({ targetKey: rejectedKey, host: 'dsh', sessionId: 'bad-rejected', messageId: 'sub-2', text: 'rejected second secret' });
  sessions.enqueueTarget({ targetKey: unknownKey, host: 'dsh', sessionId: 'bad-unknown', messageId: 'sub-2', text: 'unknown second secret' });
  await sessions.reconcile();
  assert.equal(sessions.get({ originSessionId: 'owner', messageId: 'owner-2' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: healthyKey, messageId: 'sub-2' }).status, 'accepted');
  assert.equal(sessions.getTarget({ targetKey: rejectedKey, messageId: 'sub-2' }).status, 'pending');
  assert.equal(sessions.getTarget({ targetKey: rejectedKey, messageId: 'sub-2' }).attempts, 0);
  assert.equal(sessions.getTarget({ targetKey: unknownKey, messageId: 'sub-2' }).status, 'pending');
  const status = sessions.getBindingStatus('owner');
  assert.equal(status.blocked, false);
  assert.equal(status.deliveries.rejected, 0);
  assert.equal(status.deliveries.unknown, 0);
  const summary = sessions.summary();
  assert.equal(summary.blockedOrigins, 0);
  assert.equal(summary.deliveries.rejected, 0);
  assert.equal(summary.blockedTargets, 2);
  assert.deepEqual(summary.subscriberDeliveries, { total: 6, pending: 2, dispatching: 0, retrying: 0, accepted: 2, unknown: 1, rejected: 1 });
  const leaked = JSON.stringify({ status, summary, owner: sessions.get({ originSessionId: 'owner', messageId: 'owner-1' }), healthy: sessions.getTarget({ targetKey: healthyKey, messageId: 'sub-1' }) });
  assert.equal(leaked.includes('secret'), false);
  assert.equal(leaked.includes('hostFingerprint'), false);
  assert.equal(leaked.includes('target-queue-secret'), false);
});

test('dual-backend equivalence: json and sqlite produce the same observable admission results', async t => {
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }) };

  const normalize = (receipt: any) => ({ messageId: receipt.messageId, status: receipt.status, attempts: receipt.attempts, mode: receipt.mode, fromSessionId: receipt.fromSessionId });
  const run = async (storageBackend: 'json' | 'sqlite'): Promise<any> => {
    const root = await mkdtemp(join(tmpdir(), `session-equivalence-${storageBackend}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sessions = new SessionDelivery(root, hosts, { storageBackend });
    try {
      sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
      sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'one' });
      sessions.enqueue({ originSessionId: 'parent', messageId: 'm2', mode: 'steer', text: 'two' });
      sessions.enqueueTarget({ targetKey: 'sub:dsh:sess', host: 'dsh', sessionId: 'other', messageId: 't1', text: 'target' });
      await sessions.reconcile();
      const summary = sessions.summary();
      const receipts = ['m1', 'm2'].map(messageId => normalize(sessions.get({ originSessionId: 'parent', messageId })));
      const target = normalize(sessions.getTarget({ targetKey: 'sub:dsh:sess', messageId: 't1' }));
      return { summary, receipts, target };
    } finally {
      await sessions.close();
    }
  };

  assert.deepEqual(await run('sqlite'), await run('json'));
});

test('hostId makes the fingerprint stable across entry URL, timeout and credential changes; without hostId the legacy hash is unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-hostid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const makeHost = async (): Promise<string> => {
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw); calls.push(request.rpcId);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return `http://127.0.0.1:${address.port}`;
  };
  const urlA = await makeHost();
  const urlB = await makeHost();
  const hostId = 'stable-logical-host';
  const initial = new SessionDelivery(root, { dsh: sessionHostSchema.parse({
    kind: 'dsh', url: urlA, hostId, timeoutMs: 1000, headers: { Authorization: 'Bearer synthetic-old-credential' },
  }) });
  initial.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'first' });
  await initial.reconcile();
  assert.equal(initial.get({ originSessionId: 'parent', messageId: 'm1' }).status, 'accepted');
  await initial.close();

  const moved = new SessionDelivery(root, { dsh: sessionHostSchema.parse({
    kind: 'dsh', url: urlB, hostId, timeoutMs: 9999, headers: { Authorization: 'Bearer synthetic-new-credential' },
  }) });
  t.after(() => moved.close());
  assert.equal(moved.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' }).sessionId, 'sess');
  moved.enqueue({ originSessionId: 'parent', messageId: 'm2', text: 'second' });
  await moved.reconcile();
  assert.equal(moved.get({ originSessionId: 'parent', messageId: 'm2' }).status, 'accepted', 'the new entry URL is used without re-binding');
  assert.equal(calls.length, 2);

  const wrongIdentity = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: urlB, hostId: 'other-logical-host' }) });
  t.after(() => wrongIdentity.close());
  assert.throws(() => wrongIdentity.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' }), /session_host_migrate/);

  // Without hostId the old locator-only sha256 is byte-for-byte what it always was.
  const legacyRoot = await mkdtemp(join(tmpdir(), 'session-hostid-legacy-'));
  t.after(() => rm(legacyRoot, { recursive: true, force: true }));
  const legacy = new SessionDelivery(legacyRoot, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: urlA }) });
  legacy.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  await legacy.close();
  const legacyStored = JSON.parse(await readFile(join(legacyRoot, 'session-delivery.json'), 'utf8'));
  const legacyLocator = Object.fromEntries(Object.entries({ kind: 'dsh', url: urlA }).sort(([a], [b]) => a.localeCompare(b)));
  assert.equal(legacyStored.bindings[0].hostFingerprint,
    createHash('sha256').update(JSON.stringify(legacyLocator)).digest('hex'));
});

test('binding conflicts keep the original message for a different host or session and name session_host_migrate only on fingerprint change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-mismatch-messages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = {
    host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }),
    other: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }),
  };
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'host', sessionId: 'sess' });
  assert.throws(() => sessions.bind({ originSessionId: 'parent', host: 'other', sessionId: 'sess' }),
    (error: Error) => error.message === 'Origin session is already bound to a different host or session');
  assert.throws(() => sessions.bind({ originSessionId: 'parent', host: 'host', sessionId: 'other-sess' }),
    (error: Error) => error.message === 'Origin session is already bound to a different host or session');
  const capabilities = { pm: true, resident: false, homeCwd: '/synthetic/project' };
  assert.throws(() => sessions.declareCapabilities({ originSessionId: 'parent', host: 'other', sessionId: 'sess', capabilities }),
    (error: Error) => error.message === 'Origin session is already bound to a different host or session');
  await sessions.close();

  const moved = new SessionDelivery(root, { host: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:2' }) });
  t.after(() => moved.close());
  assert.throws(() => moved.bind({ originSessionId: 'parent', host: 'host', sessionId: 'sess' }), /session_host_migrate/);
  assert.throws(() => moved.declareCapabilities({ originSessionId: 'parent', host: 'host', sessionId: 'sess', capabilities }), /session_host_migrate/);
});

test('session_host_migrate re-stamps fingerprints atomically and releases only fingerprint-mismatch unknown rows (JSON)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-host-migrate-json-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const makeHost = async (): Promise<{ url: string; calls: string[] }> => {
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const request = JSON.parse(raw); calls.push(request.rpcId);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return { url: `http://127.0.0.1:${address.port}`, calls };
  };
  const oldHost = await makeHost();
  const newHost = await makeHost();
  const initial = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: oldHost.url, timeoutMs: 2000 }) });
  initial.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'accepted-history', text: 'old accepted message' });
  await initial.reconcile();
  assert.equal(initial.get({ originSessionId: 'parent', messageId: 'accepted-history' }).status, 'accepted');
  initial.enqueue({ originSessionId: 'parent', messageId: 'mismatch-blocked', text: 'blocked by the changed host destination' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'crashed-unknown', text: 'crashed during host admission' });
  initial.enqueueTarget({ targetKey: 'sub:dsh:other-session', host: 'dsh', sessionId: 'other-session', messageId: 'target-blocked', text: 'blocked target' });
  await initial.close();

  const file = join(root, 'session-delivery.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  const hint = 'Saved host configuration is missing or its destination changed; run session_host_migrate to migrate this host and release blocked deliveries';
  for (const delivery of stored.deliveries) {
    if (delivery.messageId === 'mismatch-blocked') { delivery.status = 'unknown'; delivery.attempts = 0; delivery.error = hint; }
    if (delivery.messageId === 'crashed-unknown') { delivery.status = 'unknown'; delivery.attempts = 1; delivery.error = 'Gateway restarted during host admission; verify the host before resolving'; }
  }
  for (const delivery of stored.targetDeliveries) { delivery.status = 'unknown'; delivery.attempts = 0; delivery.error = hint; }
  await writeFile(file, JSON.stringify(stored));

  const moved = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: newHost.url, timeoutMs: 2000 }) });
  t.after(() => moved.close());
  assert.throws(() => moved.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' }), /session_host_migrate/);
  const beforeUnknownHost = await readFile(file, 'utf8');
  assert.throws(() => moved.migrateHost({ host: 'missing-host', confirm: true, note: 'no such host', releaseMismatchUnknown: true }), /Unknown session host/);
  assert.equal(await readFile(file, 'utf8'), beforeUnknownHost, 'an unknown host alias writes no state at all');
  assert.equal(sessionHostMigrateSchema.safeParse({ host: 'dsh', confirm: false, note: 'x' }).success, false);
  assert.equal(sessionHostMigrateSchema.safeParse({ host: 'dsh', confirm: true, note: '' }).success, false);
  assert.equal(sessionHostMigrateSchema.safeParse({ host: 'dsh', confirm: true, note: 'ok', extra: 1 }).success, false);

  const result = moved.migrateHost({ host: 'dsh', confirm: true, note: 'host port moved to the new endpoint', releaseMismatchUnknown: true });
  assert.equal(result.host, 'dsh');
  assert.equal(result.updatedBindings, 1);
  assert.equal(result.updatedDeliveries, 3);
  assert.equal(result.releasedDeliveries, 1);
  assert.equal(result.updatedTargetDeliveries, 1);
  assert.equal(result.releasedTargetDeliveries, 1);
  assert.equal(result.note, 'host port moved to the new endpoint');
  assert.ok(result.migrationId.length > 0);
  assert.ok(!Number.isNaN(Date.parse(result.migratedAt)));
  const resultText = JSON.stringify(result);
  assert.equal(resultText.includes('hostFingerprint'), false);
  assert.equal(resultText.includes(newHost.url), false);
  assert.equal(resultText.includes(oldHost.url), false);

  const released = moved.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' });
  assert.equal(released.status, 'pending');
  assert.equal(released.attempts, 0);
  assert.equal(released.resolutionNote, 'host port moved to the new endpoint');
  assert.equal('error' in released, false);
  assert.equal('errorCode' in released, false);
  assert.equal('httpStatus' in released, false);
  assert.equal('nextAttemptAt' in released, false);
  const crashed = moved.get({ originSessionId: 'parent', messageId: 'crashed-unknown' });
  assert.equal(crashed.status, 'unknown');
  assert.match(crashed.error ?? '', /Gateway restarted during host admission/);
  assert.equal(moved.getTarget({ targetKey: 'sub:dsh:other-session', messageId: 'target-blocked' }).status, 'pending');

  const after = JSON.parse(await readFile(file, 'utf8'));
  for (const delivery of after.deliveries) assert.equal(delivery.hostFingerprint, after.bindings[0].hostFingerprint);
  for (const delivery of after.targetDeliveries) assert.equal(delivery.hostFingerprint, after.bindings[0].hostFingerprint);
  assert.deepEqual(after.hostMigrations, [result]);
  assert.equal(JSON.stringify(after.hostMigrations).includes('hostFingerprint'), false);

  await moved.reconcile();
  assert.equal(moved.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'accepted');
  assert.equal(moved.get({ originSessionId: 'parent', messageId: 'crashed-unknown' }).status, 'unknown', 'a real in-flight unknown stays blocked');
  assert.equal(newHost.calls.length, 2, 'the released owner row and the released target row both re-pump on the new endpoint');
  assert.equal(oldHost.calls.length, 1);

  const reloaded = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: newHost.url, timeoutMs: 2000 }) });
  t.after(() => reloaded.close());
  assert.equal(reloaded.get({ originSessionId: 'parent', messageId: 'mismatch-blocked' }).status, 'accepted');
  assert.deepEqual((reloaded as any).store.listHostMigrations(), [result]);
});

test('session_host_migrate with releaseMismatchUnknown=false only re-stamps fingerprints', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-host-migrate-no-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) });
  initial.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'blocked', text: 'blocked' });
  await initial.close();
  const moved = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:2' }) });
  t.after(() => moved.close());
  await moved.reconcile();
  assert.equal(moved.get({ originSessionId: 'parent', messageId: 'blocked' }).status, 'unknown');
  const result = moved.migrateHost({ host: 'dsh', confirm: true, note: 'only re-stamp', releaseMismatchUnknown: false });
  assert.equal(result.releasedDeliveries, 0);
  assert.equal(moved.get({ originSessionId: 'parent', messageId: 'blocked' }).status, 'unknown');
  const after = JSON.parse(await readFile(join(root, 'session-delivery.json'), 'utf8'));
  assert.equal(after.deliveries[0].hostFingerprint, after.bindings[0].hostFingerprint);
});

test('session_host_migrate JSON write failure rolls back memory and disk completely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-host-migrate-rollback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) });
  initial.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  initial.enqueue({ originSessionId: 'parent', messageId: 'blocked', text: 'blocked' });
  await initial.close();
  const moved = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:2' }) });
  t.after(() => moved.close());
  await moved.reconcile();
  const store = (moved as any).store;
  const beforeFingerprint = store.loadBindings()[0].hostFingerprint;
  assert.equal(store.findDelivery('parent', 'blocked').status, 'unknown');

  const file = join(root, 'session-delivery.json');
  await rm(file, { force: true }); await mkdir(file);
  assert.throws(() => moved.migrateHost({ host: 'dsh', confirm: true, note: 'write must fail', releaseMismatchUnknown: true }), /storage is unavailable/);
  assert.equal(moved.healthy, false);
  assert.equal(store.loadBindings()[0].hostFingerprint, beforeFingerprint, 'in-memory binding fingerprint was restored');
  assert.equal(store.findDelivery('parent', 'blocked').status, 'unknown', 'in-memory delivery status was restored');
  assert.equal(store.listHostMigrations().length, 0, 'no half-written audit record survived');
});

test('DSH 401 AUTH_FAILED rejected delivery is kept (not discarded), survives, and can be retried after the auth is fixed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-auth-failed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let authOk = false;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    if (!authOk) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('secret invalid bearer credential'); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm1', text: 'needs auth' });
  sessions.enqueueTarget({ targetKey: 'sub:dsh:sess2', host: 'dsh', sessionId: 'sess2', messageId: 't1', text: 'target needs auth' });
  await sessions.reconcile();
  const rejected = sessions.get({ originSessionId: 'parent', messageId: 'm1' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.attempts, 1);
  assert.equal(rejected.errorCode, 'AUTH_FAILED');
  assert.equal(rejected.httpStatus, 401);
  assert.equal(rejected.error, 'DSH rejected the session message (401): Authentication failed.');
  assert.equal(JSON.stringify(rejected).includes('secret invalid bearer credential'), false);
  const rejectedTarget = sessions.getTarget({ targetKey: 'sub:dsh:sess2', messageId: 't1' });
  assert.equal(rejectedTarget.status, 'rejected');
  assert.equal(rejectedTarget.errorCode, 'AUTH_FAILED');
  assert.equal(rejectedTarget.httpStatus, 401);
  assert.equal(sessions.summary().blockedOrigins, 1);
  assert.equal(sessions.summary().deliveries.unknown, 0, 'an auth rejection is never merged into unknown');

  authOk = true;
  const resolved = sessions.resolve({ originSessionId: 'parent', messageId: 'm1', accepted: false, note: 'auth credentials were fixed' });
  assert.equal(resolved.status, 'pending');
  assert.equal('errorCode' in resolved, false);
  assert.equal('httpStatus' in resolved, false);
  await sessions.reconcile();
  const accepted = sessions.get({ originSessionId: 'parent', messageId: 'm1' });
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.errorCode, undefined);
  assert.equal(accepted.httpStatus, undefined);
  assert.equal(accepted.resolutionNote, 'auth credentials were fixed');
});

test('prototype-key host aliases are unknown session hosts and never write a hostMigrations audit row', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-proto-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: 'sess' });
  for (const host of ['__proto__', 'constructor', 'toString']) {
    assert.throws(() => sessions.migrateHost({ host, confirm: true, note: 'synthetic prototype alias', releaseMismatchUnknown: true }),
      (error: Error) => error.message === 'Unknown session host');
    assert.equal(sessions.hostKind(host), undefined);
    assert.throws(() => sessions.bind({ originSessionId: 'proto-origin', host, sessionId: 'sess' }), /Unknown session host/);
  }
  const stored = JSON.parse(await readFile(join(root, 'session-delivery.json'), 'utf8'));
  assert.equal(stored.hostMigrations, undefined, 'prototype-key attempts must not write any migration audit row');
  assert.equal((sessions as any).store.listHostMigrations().length, 0);
});

test('DSH bare UUID bind, target and sender ids normalize to session-<uuid>; non-UUID and Codex ids stay untouched', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-dsh-normalize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const item = request.payload?.args?.request;
    seen.push(String(item?.sessionId ?? ''));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${address.port}` }),
    codex: sessionHostSchema.parse({ kind: 'codex' }) };
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());
  const bare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const bareOther = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const bareFrom = 'f0e1d2c3-b4a5-4968-8776-655443322110';
  const canonical = `session-${bare}`;
  assert.equal(sessions.hostKind('dsh'), 'dsh');
  assert.equal(sessions.hostKind('missing'), undefined);
  assert.equal(sessions.normalizeSessionId('dsh', bare), canonical);
  assert.equal(sessions.normalizeSessionId('dsh', canonical), canonical);
  assert.equal(sessions.normalizeSessionId('dsh', 'sess'), 'sess');
  assert.equal(sessions.normalizeSessionId('codex', bare), bare);
  assert.equal(sessions.normalizeSessionId('missing', bare), bare);

  assert.equal(sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: bare }).sessionId, canonical);
  assert.equal(sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: canonical }).sessionId, canonical);
  assert.equal(sessions.bind({ originSessionId: 'parent', host: 'dsh', sessionId: bare }).sessionId, canonical);
  assert.equal(sessions.bind({ originSessionId: 'plain', host: 'dsh', sessionId: 'sess' }).sessionId, 'sess');

  assert.deepEqual(sessions.resolveTarget({ host: 'dsh', sessionId: bare }), { host: 'dsh', sessionId: canonical });
  assert.deepEqual(sessions.resolveTarget({ host: 'dsh', sessionId: canonical }), { host: 'dsh', sessionId: canonical });
  assert.deepEqual(sessions.resolveTarget({ host: 'dsh', sessionId: 'sess' }), { host: 'dsh', sessionId: 'sess' });
  assert.deepEqual(sessions.resolveTarget({ host: 'codex', sessionId: bare }), { host: 'codex', sessionId: bare });

  sessions.enqueue({ originSessionId: 'parent', messageId: 'm-from-dsh', text: 'from a dsh sender', fromSessionId: bareFrom, fromHost: 'dsh' });
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'm-from-dsh' }).fromSessionId, `session-${bareFrom}`);
  sessions.enqueue({ originSessionId: 'parent', messageId: 'm-from-codex', text: 'from a codex sender', fromSessionId: bareFrom, fromHost: 'codex' });
  assert.equal(sessions.get({ originSessionId: 'parent', messageId: 'm-from-codex' }).fromSessionId, bareFrom);

  const target = sessions.enqueueTarget({ targetKey: `sub:dsh:${bareOther}`, host: 'dsh', sessionId: bareOther, messageId: 't-1', text: 'target bare' });
  assert.equal(target.sessionId, `session-${bareOther}`);
  await sessions.reconcile();
  assert.ok(seen.includes(canonical), 'the bound owner delivery addresses the canonical DSH session');
  assert.ok(seen.includes(`session-${bareOther}`), 'the unbound target delivery addresses the canonical DSH session');
  assert.equal(seen.includes(bare), false);
});

test('hostsForSession finds a DSH binding from a bare UUID and still lists both hosts on ambiguity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-host-lookup-bare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = new SessionDelivery(root, {
    dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }),
    codex: sessionHostSchema.parse({ kind: 'codex' }),
  });
  t.after(() => sessions.close());
  const bare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  sessions.bind({ originSessionId: 'dsh-origin', host: 'dsh', sessionId: bare });
  assert.deepEqual(sessions.hostsForSession(bare), ['dsh']);
  sessions.bind({ originSessionId: 'codex-origin', host: 'codex', sessionId: bare });
  assert.deepEqual([...new Set(sessions.hostsForSession(bare))].sort(), ['codex', 'dsh']);
  const codexOnly = '11111111-1111-4111-8111-111111111111';
  sessions.bind({ originSessionId: 'codex-only', host: 'codex', sessionId: codexOnly });
  assert.deepEqual(sessions.hostsForSession(codexOnly), ['codex']);
  assert.deepEqual(sessions.hostsForSession(`session-${codexOnly}`), []);
});

test('an uppercase bare UUID is lowercased to session-<lowercase-uuid> for DSH while Codex keeps the exact input', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-dsh-uppercase-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = new SessionDelivery(root, {
    dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }),
    codex: sessionHostSchema.parse({ kind: 'codex' }),
  });
  t.after(() => sessions.close());
  const upper = 'D119F4DA-0B86-4CC7-8B75-082EC4B3EBF3';
  const canonical = `session-${upper.toLowerCase()}`;
  assert.equal(sessions.normalizeSessionId('dsh', upper), canonical);
  assert.equal(sessions.normalizeSessionId('codex', upper), upper);
  assert.equal(sessions.bind({ originSessionId: 'dsh-upper', host: 'dsh', sessionId: upper }).sessionId, canonical);
  assert.deepEqual(sessions.hostsForSession(upper), ['dsh']);
  assert.equal(sessions.bind({ originSessionId: 'codex-upper', host: 'codex', sessionId: upper }).sessionId, upper);
  assert.deepEqual([...new Set(sessions.hostsForSession(upper))].sort(), ['codex', 'dsh']);
});

test('hostsForSession also finds a legacy uppercase session-<UPPER> DSH binding from a bare UUID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-dsh-upper-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) };
  const upper = 'D119F4DA-0B86-4CC7-8B75-082EC4B3EBF3';
  const seed = new SessionDelivery(root, hosts);
  seed.bind({ originSessionId: 'dsh-upper-legacy', host: 'dsh', sessionId: upper });
  await seed.close();
  const file = join(root, 'session-delivery.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  stored.bindings[0].sessionId = `session-${upper}`;
  await writeFile(file, JSON.stringify(stored));
  const restored = new SessionDelivery(root, hosts); t.after(() => restored.close());
  assert.deepEqual(restored.hostsForSession(upper), ['dsh']);
  assert.deepEqual(restored.hostsForSession(upper.toLowerCase()), ['dsh']);
});

test('a legacy bare-UUID DSH binding survives restart and originForTarget resolves its canonical id to the same owner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-dsh-legacy-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) };
  const bare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const canonical = `session-${bare}`;
  const seed = new SessionDelivery(root, hosts);
  seed.bind({ originSessionId: 'legacy-owner', host: 'dsh', sessionId: bare });
  await seed.close();
  const file = join(root, 'session-delivery.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.bindings[0].sessionId, canonical);
  stored.bindings[0].sessionId = bare;
  await writeFile(file, JSON.stringify(stored));
  const restored = new SessionDelivery(root, hosts); t.after(() => restored.close());
  assert.equal(restored.getBindingStatus('legacy-owner').binding?.sessionId, bare);
  assert.equal(restored.originForTarget('dsh', canonical), 'legacy-owner');
  assert.equal(restored.originForTarget('dsh', bare), 'legacy-owner');
  const receipt = restored.enqueue({ originSessionId: 'legacy-owner', messageId: 'legacy-owner-msg', text: 'legacy owner fifo' });
  assert.equal(receipt.originSessionId, 'legacy-owner');
  assert.equal(restored.get({ originSessionId: 'legacy-owner', messageId: 'legacy-owner-msg' }).sessionId, bare);
});

test('even own constructor/toString host properties are forbidden: getHost stays undefined and bind/migrateHost fail closed with zero writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-own-proto-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dshHost = sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' });
  const hosts: any = { dsh: dshHost };
  const aliases = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf'];
  for (const alias of aliases) {
    Object.defineProperty(hosts, alias, { value: dshHost, enumerable: true, configurable: true, writable: true });
  }
  const sessions = new SessionDelivery(root, hosts);
  t.after(() => sessions.close());
  for (const alias of aliases) {
    assert.equal((sessions as any).getHost(alias), undefined, `${alias} never resolves`);
    assert.equal(sessions.hostKind(alias), undefined);
    assert.throws(() => sessions.bind({ originSessionId: `own-${alias}`, host: alias, sessionId: 'sess' }), /Unknown session host/);
    assert.throws(() => sessions.migrateHost({ host: alias, confirm: true, note: 'synthetic own prototype alias', releaseMismatchUnknown: true }), /Unknown session host/);
  }
  await assert.rejects(readFile(join(root, 'session-delivery.json'), 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  assert.equal((sessions as any).store.loadBindings().length, 0);
  assert.equal((sessions as any).store.listHostMigrations().length, 0);
});

test('enqueue strips binding-only capabilities so session-delivery.json reloads cleanly after session_capability_declare', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-cap-enqueue-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) };
  const originSessionId = 'session-cap-reload-1';
  const capabilities = { pm: true, resident: true, homeCwd: root };
  const first = new SessionDelivery(root, hosts);
  first.bind({ originSessionId, host: 'dsh', sessionId: originSessionId });
  first.declareCapabilities({ originSessionId, host: 'dsh', sessionId: originSessionId, capabilities });
  const queued = first.enqueue({ originSessionId, messageId: 'cap-msg-1', text: 'notice after capability declare' });
  assert.equal('capabilities' in queued, false);
  await first.close();

  const stored = JSON.parse(await readFile(join(root, 'session-delivery.json'), 'utf8')) as {
    deliveries: Array<Record<string, unknown>>;
  };
  assert.equal(stored.deliveries.length, 1);
  assert.equal('capabilities' in stored.deliveries[0]!, false);

  const reloaded = new SessionDelivery(root, hosts);
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.capabilitiesOf(originSessionId), capabilities);
  const fetched = reloaded.get({ originSessionId, messageId: 'cap-msg-1' });
  assert.equal(fetched.status, 'pending');
  assert.equal('capabilities' in fetched, false);
});

test('sessionCapabilitySchema accepts legacy payloads and optional roleKind/roleId, rejects invalid values, and round-trips JSON storage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-cap-role-kind-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Legacy payload without roleKind/roleId remains 100% compatible.
  assert.deepEqual(
    sessionCapabilitySchema.parse({ pm: true, resident: false, homeCwd: root }),
    { pm: true, resident: false, homeCwd: root },
  );

  // All 4 valid roleKind values and trimmed roleId pass validation.
  for (const roleKind of ['alice', 'bob', 'pm', 'specialist'] as const) {
    assert.deepEqual(
      sessionCapabilitySchema.parse({ pm: roleKind === 'pm' || roleKind === 'alice', resident: true, homeCwd: root, roleKind, roleId: '  role-alpha-1  ' }),
      { pm: roleKind === 'pm' || roleKind === 'alice', resident: true, homeCwd: root, roleKind, roleId: 'role-alpha-1' },
    );
  }
  assert.equal(
    sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleId: 'x'.repeat(128) }).success,
    true,
  );

  // Invalid roleKind, blank/overlong roleId, mismatched pm/roleKind, and unknown fields are rejected.
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleKind: 'worker' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleKind: 'org-builder' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: false, resident: true, homeCwd: root, roleKind: 'alice' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: false, resident: true, homeCwd: root, roleKind: 'pm' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleKind: 'bob' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleKind: 'specialist' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleId: '' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleId: '   ' }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, roleId: 'x'.repeat(129) }).success, false);
  assert.equal(sessionCapabilitySchema.safeParse({ pm: true, resident: true, homeCwd: root, extra: true }).success, false);

  // JSON round-trip persistence for both legacy and extended declarations.
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) };
  const first = new SessionDelivery(root, hosts);
  first.declareCapabilities({
    originSessionId: 'cap-legacy', host: 'dsh', sessionId: 'cap-legacy',
    capabilities: { pm: true, resident: false, homeCwd: root },
  });
  first.declareCapabilities({
    originSessionId: 'cap-pm-role', host: 'dsh', sessionId: 'cap-pm-role',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'alice', roleId: 'sa-alice-01' },
  });
  first.declareCapabilities({
    originSessionId: 'cap-bob-role', host: 'dsh', sessionId: 'cap-bob-role',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob-01' },
  });
  await first.close();

  const reloaded = new SessionDelivery(root, hosts);
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.capabilitiesOf('cap-legacy'), { pm: true, resident: false, homeCwd: root });
  assert.deepEqual(reloaded.capabilitiesOf('cap-pm-role'), { pm: true, resident: true, homeCwd: root, roleKind: 'alice', roleId: 'sa-alice-01' });
  assert.deepEqual(reloaded.capabilitiesOf('cap-bob-role'), { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob-01' });
});

test('declareCapabilities supports one-time additive backfill of roleKind/roleId and freezes all fields once set', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-cap-backfill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hosts = { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:1' }) };

  const first = new SessionDelivery(root, hosts);
  // Legacy Bob declaration without roleKind/roleId.
  first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root },
  });
  // Legacy PM declaration for staged backfill.
  first.declareCapabilities({
    originSessionId: 'legacy-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root },
  });

  // Changing core triple (pm/resident/homeCwd) during backfill is rejected.
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-bob' },
  }), /frozen/);
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: false, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' },
  }), /frozen/);
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: join(root, 'other'), roleKind: 'bob', roleId: 'sa-bob' },
  }), /frozen/);

  // Inconsistent roleKind/pm defense-in-depth check inside declareCapabilities.
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-bob' },
  }), /conflicts with pm/);

  // One-time additive backfill succeeds for legacy Bob.
  const echoed = first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { roleId: 'sa-bob', homeCwd: root, roleKind: 'bob', resident: true, pm: false },
  });
  assert.deepEqual(echoed.capabilities, { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' });

  // Replaying with different key order is idempotent.
  const replayed = first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, roleKind: 'bob', resident: true, roleId: 'sa-bob', homeCwd: root },
  });
  assert.deepEqual(replayed.capabilities, { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' });

  // Mutating or omitting already-set roleKind/roleId is rejected.
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'specialist', roleId: 'sa-bob' },
  }), /frozen/);
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob-2' },
  }), /frozen/);
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root, roleKind: 'bob' },
  }), /frozen/);
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-bob', host: 'dsh', sessionId: 's-bob',
    capabilities: { pm: false, resident: true, homeCwd: root },
  }), /frozen/);

  // Staged backfill: add roleKind first, then roleId; afterward both are frozen.
  first.declareCapabilities({
    originSessionId: 'legacy-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm' },
  });
  first.declareCapabilities({
    originSessionId: 'legacy-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-1' },
  });
  assert.throws(() => first.declareCapabilities({
    originSessionId: 'legacy-pm', host: 'dsh', sessionId: 's-pm',
    capabilities: { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-2' },
  }), /frozen/);
  await first.close();

  // Confirm backfilled declarations survive JSON reload.
  const reloaded = new SessionDelivery(root, hosts);
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.capabilitiesOf('legacy-bob'), { pm: false, resident: true, homeCwd: root, roleKind: 'bob', roleId: 'sa-bob' });
  assert.deepEqual(reloaded.capabilitiesOf('legacy-pm'), { pm: true, resident: true, homeCwd: root, roleKind: 'pm', roleId: 'sa-pm-1' });
});
