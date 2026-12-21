import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import {
  ROOM_DEBOUNCE_MS, ROOM_DEFAULT_MAX_AUTO_HOPS, ROOM_MEMBER_CAP,
  RoomError, RoomService, type RoomWake,
} from '../src/a2a/rooms.js';
import { buildGatewayServiceManifest, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';

function scheduler() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    pending,
    schedule: (_ms: number, run: () => void) => {
      const id = next++;
      pending.set(id, run);
      return { cancel: () => pending.delete(id) };
    },
    flush() {
      const runs = [...pending.values()];
      pending.clear();
      for (const run of runs) run();
    },
  };
}

async function service(t: TestContext, options: { debounceMs?: number; directory?: string; wakes?: RoomWake[] } = {}) {
  const root = options.directory ?? await mkdtemp(join(tmpdir(), 'step2-room-'));
  if (!options.directory) t.after(() => rm(root, { recursive: true, force: true }));
  const clock = scheduler();
  const wakes = options.wakes ?? [];
  const rooms = new RoomService({ directory: root, debounceMs: options.debounceMs ?? 100, schedule: clock.schedule, onWake: batch => wakes.push(...batch) });
  t.after(() => rooms.close());
  return { rooms, clock, wakes, root };
}

const creator = { sessionId: 'alice', host: 'dsh-local' };
const bob = { sessionId: 'bob', host: 'dsh-local' };
const carol = { sessionId: 'carol', host: 'dsh-local' };

function create(rooms: RoomService, members = [bob, carol]) {
  return rooms.create({ ...creator, title: '测试群', members }) as { roomId: string };
}

test('Step 2 keeps the published manifest within its byte red line and has no room methods', () => {
  const manifest = buildGatewayServiceManifest(36814);
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  // Other in-flight main work can move the exact baseline; the invariant is that room RPCs stay
  // private and therefore contribute zero bytes to the published method table.
  assert.ok(bytes <= 257_424, `manifest is ${bytes} bytes, over the 257424-byte red line`);
  for (const name of ['room_create', 'room_members', 'room_post', 'room_history']) {
    assert.equal(Object.hasOwn(manifest.methods!, name), false, `${name} is private`);
    assert.equal(manifest.capabilities!.includes(name), false);
  }
});

test('member cap is 16 including the creator; non-members cannot post or read', async t => {
  const { rooms } = await service(t);
  const room = create(rooms, Array.from({ length: ROOM_MEMBER_CAP - 1 }, (_, i) => ({ sessionId: `member-${i}`, host: 'dsh-local' })));
  assert.throws(() => rooms.members({ ...creator, roomId: room.roomId, action: 'add', memberSessionId: 'extra', memberHost: 'dsh-local' }),
    (error: unknown) => error instanceof RoomError && error.code === 'full');
  assert.throws(() => rooms.post({ ...creator, sessionId: 'stranger', roomId: room.roomId, text: 'hello' }),
    (error: unknown) => error instanceof RoomError && error.code === 'forbidden');
  assert.throws(() => rooms.history({ ...creator, sessionId: 'stranger', roomId: room.roomId }),
    (error: unknown) => error instanceof RoomError && error.code === 'forbidden');
  assert.throws(() => rooms.post({ ...creator, host: 'other-host', roomId: room.roomId, text: 'wrong host' }),
    (error: unknown) => error instanceof RoomError && error.code === 'forbidden');
});

test('no mention, self mention, and stranger mention never wake anyone', async t => {
  const { rooms, clock, wakes } = await service(t);
  const room = create(rooms);
  rooms.post({ ...creator, roomId: room.roomId, text: 'plain message' });
  rooms.post({ ...creator, roomId: room.roomId, text: '@alice self only' });
  rooms.post({ ...creator, roomId: room.roomId, text: '@stranger not a member' });
  clock.flush();
  assert.equal(wakes.length, 0);
  const history = rooms.history({ ...creator, roomId: room.roomId });
  assert.deepEqual(history.messages.map(message => message.wake), ['none', 'none', 'none']);
});

test('room SSE has a hard connection budget and closes cleanly', async t => {
  const { rooms } = await service(t);
  const room = create(rooms);
  const response = () => {
    const res = new EventEmitter() as EventEmitter & { writeHead: () => void; flushHeaders: () => void; write: () => boolean; end: () => void };
    res.writeHead = () => {}; res.flushHeaders = () => {}; res.write = () => true; res.end = () => {};
    return res as unknown as import('node:http').ServerResponse;
  };
  for (let i = 0; i < 64; i++) {
    const request = new EventEmitter() as EventEmitter & { method?: string };
    request.method = 'GET';
    assert.equal(rooms.openEvents(request as unknown as import('node:http').IncomingMessage, response(), room.roomId), 'opened');
  }
  const extraRequest = new EventEmitter() as EventEmitter & { method?: string };
  extraRequest.method = 'GET';
  assert.equal(rooms.openEvents(extraRequest as unknown as import('node:http').IncomingMessage, response(), room.roomId), 'too_many_streams');
  rooms.close();
});

test('mentions coalesce inside the quiet window into one Markdown frame per recipient and exclude the sender', async t => {
  const { rooms, clock, wakes } = await service(t, { debounceMs: 2_000 });
  const room = create(rooms);
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob first' });
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob second @carol shared' });
  assert.equal(clock.pending.size, 1, 'the quiet window is debounced, not per-message');
  assert.equal(wakes.length, 0);
  clock.flush();
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes.map(wake => wake.toSessionId).sort(), ['bob', 'carol']);
  assert.equal(wakes.some(wake => wake.toSessionId === 'alice'), false);
  for (const wake of wakes) {
    assert.match(wake.text, new RegExp(`合并 ${wake.toSessionId === 'bob' ? 2 : 1} 条`));
    assert.match(wake.text, /second/);
    if (wake.toSessionId === 'bob') assert.match(wake.text, /first/);
    assert.equal(wake.text.includes('"fromSessionId"'), false, 'Markdown, not raw JSON');
    assert.ok(Buffer.byteLength(wake.text, 'utf8') < 256 * 1024);
  }
  const history = rooms.history({ ...creator, roomId: room.roomId });
  assert.deepEqual(history.messages.map(message => message.wake), ['delivered', 'delivered']);
});

test('partial wake failure retries with stable per-recipient delivery ids', async t => {
  const root = await mkdtemp(join(tmpdir(), 'step2-room-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clock = scheduler();
  const seen: RoomWake[] = [];
  const rooms = new RoomService({ directory: root, debounceMs: 100, schedule: clock.schedule, onWake: wakes => {
    for (const wake of wakes) {
      seen.push(wake);
      if (seen.length === 2) throw new Error('simulated partial enqueue failure');
    }
  } });
  t.after(() => rooms.close());
  const room = create(rooms);
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob @carol retry' });
  clock.flush();
  assert.equal(seen.length, 2);
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob newer post' });
  clock.flush();
  assert.equal(seen.length, 5, 'two frozen retry frames plus one newer frame');
  assert.equal(seen[0]!.deliveryId, seen[2]!.deliveryId, 'bob keeps the same id across retry');
  assert.equal(seen[1]!.deliveryId, seen[3]!.deliveryId, 'carol keeps the same id across retry');
  assert.notEqual(seen[4]!.deliveryId, seen[2]!.deliveryId, 'the newer post is a separate batch');
  assert.match(seen[4]!.text, /newer post/);
  assert.doesNotMatch(seen[2]!.text, /newer post/, 'retry body is frozen');
  assert.ok(seen.every(wake => wake.deliveryId.length <= 512));
  assert.deepEqual((rooms.history({ ...creator, roomId: room.roomId }).messages[0] as { wake: string }).wake, 'delivered');
});

test('removing a dead recipient prunes its frozen retry frame and unblocks the room', async t => {
  const root = await mkdtemp(join(tmpdir(), 'step2-room-dead-member-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clock = scheduler();
  const seen: RoomWake[] = [];
  const rooms = new RoomService({ directory: root, debounceMs: 100, schedule: clock.schedule, onWake: wakes => {
    for (const wake of wakes) {
      seen.push(wake);
      if (wake.toSessionId === 'bad') throw new Error('dead host');
    }
  } });
  t.after(() => rooms.close());
  const room = rooms.create({ ...creator, members: [bob, { sessionId: 'bad', host: 'missing-host' }] }) as { roomId: string };
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob @bad help' });
  clock.flush();
  assert.deepEqual(seen.map(wake => wake.toSessionId), ['bob', 'bad']);
  rooms.members({ ...creator, roomId: room.roomId, action: 'remove', memberSessionId: 'bad' });
  clock.flush();
  assert.deepEqual(seen.map(wake => wake.toSessionId), ['bob', 'bad', 'bob']);
  rooms.post({ ...creator, roomId: room.roomId, text: '@bob recovered' });
  clock.flush();
  assert.equal(seen.at(-1)!.toSessionId, 'bob');
  assert.ok(rooms.history({ ...creator, roomId: room.roomId }).messages.every(message => message.wake === 'delivered'));
});

test('history trimming never drops pending mentions before their flush', async t => {
  const { rooms, clock, wakes } = await service(t, { debounceMs: 100 });
  const room = create(rooms, [bob]);
  for (let i = 0; i < 401; i++) rooms.post({ ...creator, roomId: room.roomId, text: `@bob message-${i}` });
  clock.flush();
  assert.ok(wakes.length >= 1);
  const deliveredText = wakes.map(wake => wake.text).join('\n');
  assert.match(deliveredText, /message-0/);
  assert.match(deliveredText, /message-400/);
  const history = rooms.history({ ...creator, roomId: room.roomId, limit: 100 });
  assert.equal(history.messages.at(-1)!.seq, 401);
  assert.ok(history.messages.every(message => message.wake === 'delivered'));
});

test('oversized mention windows split into host-safe frames instead of retrying forever', async t => {
  const { rooms, clock, wakes } = await service(t, { debounceMs: 100 });
  const room = create(rooms, [bob]);
  for (let i = 0; i < 17; i++) rooms.post({ ...creator, roomId: room.roomId, text: `@bob ${i} ${'x'.repeat(16_000)}` });
  clock.flush();
  assert.ok(wakes.length > 1);
  for (const wake of wakes) {
    assert.ok(Buffer.byteLength(wake.text, 'utf8') <= 200 * 1024, `frame was ${Buffer.byteLength(wake.text, 'utf8')} bytes`);
    assert.ok(wake.deliveryId.length <= 512);
  }
  assert.ok(rooms.history({ ...creator, roomId: room.roomId }).messages.every(message => message.wake === 'delivered'));
});

test('SSE snapshot does not replay stale history and invalid cursors ask for resync', async t => {
  const { rooms } = await service(t);
  const room = create(rooms);
  rooms.post({ ...creator, roomId: room.roomId, text: 'history only' });
  const capture = () => {
    const chunks: string[] = [];
    const req = new EventEmitter() as EventEmitter & { method?: string }; req.method = 'GET';
    const res = new EventEmitter() as EventEmitter & { writeHead: () => void; flushHeaders: () => void; write: (text: string) => boolean; end: () => void };
    res.writeHead = () => {}; res.flushHeaders = () => {}; res.write = text => { chunks.push(text); return true; }; res.end = () => {};
    return { chunks, open: (after?: number) => rooms.openEvents(req as unknown as import('node:http').IncomingMessage, res as unknown as import('node:http').ServerResponse, room.roomId, after) };
  };
  const fresh = capture();
  assert.equal(fresh.open(), 'opened');
  assert.match(fresh.chunks.join(''), /event: snapshot/);
  assert.match(fresh.chunks.join(''), /id: 2\n/);
  assert.doesNotMatch(fresh.chunks.join(''), /event: room_message/, 'snapshot already contains current state');
  const future = capture();
  assert.equal(future.open(999), 'opened');
  assert.match(future.chunks.join(''), /resync_required[\s\S]*cursor_future/);
  const replay = capture();
  assert.equal(replay.open(1), 'opened');
  assert.match(replay.chunks.join(''), /event: room_message/);
});

test('process request relay emits only the matching open/resolved event', async t => {
  const { rooms } = await service(t);
  const room = create(rooms);
  const chunks: string[] = [];
  const req = new EventEmitter() as EventEmitter & { method?: string }; req.method = 'GET';
  const res = new EventEmitter() as EventEmitter & { writeHead: () => void; flushHeaders: () => void; write: (text: string) => boolean; end: () => void };
  res.writeHead = () => {}; res.flushHeaders = () => {}; res.write = text => { chunks.push(text); return true; }; res.end = () => {};
  rooms.openEvents(req as unknown as import('node:http').IncomingMessage, res as unknown as import('node:http').ServerResponse, room.roomId);
  rooms.relayProcess({ name: 'process_request', originSessionId: 'alice', data: { requestId: 'p1', kind: 'question' } });
  rooms.relayProcess({ name: 'process_request_resolved', originSessionId: 'alice', data: { requestId: 'p1', status: 'answered' } });
  const frames = chunks.join('');
  assert.match(frames, /event: process_request\n/);
  assert.match(frames, /event: process_request_resolved\n/);
  assert.doesNotMatch(frames, /event: process_request_resolved[\s\S]*event: process_request\n/);
});

test('maxAutoHops stops agent wakes and a person post resets the breaker', async t => {
  const { rooms, clock, wakes } = await service(t);
  const room = rooms.create({ ...creator, members: [bob, carol], maxAutoHops: 6 }) as { roomId: string };
  assert.equal(ROOM_DEFAULT_MAX_AUTO_HOPS, 8);
  assert.equal(ROOM_DEBOUNCE_MS, 2_000);
  for (let i = 0; i < 6; i++) {
    rooms.post({ ...bob, roomId: room.roomId, text: `@carol round ${i}` });
    clock.flush();
  }
  assert.equal(wakes.length, 6);
  const blocked = rooms.post({ ...bob, roomId: room.roomId, text: '@carol blocked' }) as { wake: string };
  assert.equal(blocked.wake, 'suppressed');
  clock.flush();
  assert.equal(wakes.length, 6);
  rooms.post({ ...bob, roomId: room.roomId, text: '@carol human reset', authorKind: 'person' });
  clock.flush();
  assert.equal(wakes.length, 7);
  assert.equal((rooms.snapshot(room.roomId) as { autoHops: number }).autoHops, 1);
});

test('pending quiet-window messages survive restart and are coalesced after reload', async t => {
  const root = await mkdtemp(join(tmpdir(), 'step2-room-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new RoomService({ directory: root, debounceMs: 100, schedule: scheduler().schedule });
  const room = create(first);
  first.post({ ...creator, roomId: room.roomId, text: '@bob before restart' });
  first.close();

  const clock = scheduler();
  const wakes: RoomWake[] = [];
  const second = new RoomService({ directory: root, debounceMs: 100, schedule: clock.schedule, onWake: batch => wakes.push(...batch) });
  t.after(() => second.close());
  assert.equal(clock.pending.size, 1);
  clock.flush();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.toSessionId, 'bob');
  assert.match(wakes[0]!.text, /before restart/);
});

const TOKEN = 'room-test-token';
async function gatewayFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'step2-room-gateway-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    storageBackend: 'json', workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
  };
  const host = await serveA2AGateway(config, { report: false, roomDebounceMs: 0 });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  return { ...host, base: `http://127.0.0.1:${host.port}` };
}

async function openRoomEvents(base: string, roomId: string, headers: Record<string, string> = {}) {
  let resolveStream!: (value: { reader: ReadableStreamDefaultReader<Uint8Array>; first: string; cancel: () => Promise<void> }) => void;
  let rejectStream!: (error: Error) => void;
  const streamPromise = new Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; first: string; cancel: () => Promise<void> }>((resolve, reject) => {
    resolveStream = resolve; rejectStream = reject;
  });
  const controller = new AbortController();
  const response = await fetch(`${base}/workbench/rooms/${encodeURIComponent(roomId)}/events`, {
    headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, signal: controller.signal,
  });
  if (response.status !== 200) { controller.abort(); throw new Error(`SSE HTTP ${response.status}: ${await response.text()}`); }
  const reader = response.body!.getReader();
  void (async () => {
    try {
      const first = await reader.read();
      resolveStream({ reader, first: new TextDecoder().decode(first.value), cancel: async () => { controller.abort(); try { await reader.cancel(); } catch { /* aborted */ } } });
    } catch (error) { rejectStream(error as Error); }
  })();
  return streamPromise;
}

test('gateway room RPCs, workbench snapshot/SSE and auth work without touching the manifest', async t => {
  const app = await gatewayFixture(t);
  const room = await app.gateway.invoke('room_create', { ...creator, members: [bob, carol], title: '网关群' }) as { roomId: string };
  assert.match(room.roomId, /^room-/);
  await assert.rejects(app.gateway.invoke('room_post', { ...creator, roomId: room.roomId, text: '@bob hi', authorKind: 'person' }),
    (error: unknown) => error instanceof RoomError && error.code === 'forbidden');
  // No mention: durable history write, no host delivery required.
  await app.gateway.invoke('room_post', { ...creator, roomId: room.roomId, text: 'history only' });

  assert.equal((await fetch(`${app.base}/workbench/rooms/${room.roomId}`)).status, 401);
  const snapshot = await fetch(`${app.base}/workbench/rooms/${room.roomId}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(snapshot.status, 200);
  const view = await snapshot.json() as { roomId: string; memberCount: number; messages: unknown[] };
  assert.equal(view.roomId, room.roomId);
  assert.equal(view.memberCount, 3);
  assert.equal(view.messages.length, 1);
  assert.equal((await fetch(`${app.base}/workbench/rooms/room-missing`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);

  const stream = await openRoomEvents(app.base, room.roomId);
  assert.match(stream.first, /event: snapshot/);
  assert.match(stream.first, /"roomId"/);
  await stream.cancel();
  const reconnected = await openRoomEvents(app.base, room.roomId, { 'Last-Event-ID': '1' });
  assert.match(reconnected.first, /event: room_message/);
  await reconnected.cancel();
  const invalid = await openRoomEvents(app.base, room.roomId, { 'Last-Event-ID': 'not-a-number' });
  assert.match(invalid.first, /resync_required[\s\S]*cursor_invalid/);
  await invalid.cancel();
  assert.equal((await (await fetch(`${app.base}/manifest`)).json() as { capabilities: string[] }).capabilities.includes('room_create'), false);
});

test('gateway wake delivery enqueues only mentioned non-senders through the durable session pump', async t => {
  const app = await gatewayFixture(t);
  const room = await app.gateway.invoke('room_create', { ...creator, members: [bob] }) as { roomId: string };
  const before = (app.gateway.sessions.summary() as { subscriberDeliveries: { total: number } }).subscriberDeliveries.total;
  const posted = await app.gateway.invoke('room_post', { ...creator, roomId: room.roomId, text: '@alice @bob review this' }) as { recipients: string[]; wake: string };
  assert.deepEqual(posted.recipients, ['bob']);
  assert.equal(posted.wake, 'delivered');
  const after = (app.gateway.sessions.summary() as { subscriberDeliveries: { total: number } }).subscriberDeliveries.total;
  assert.equal(after, before + 1, 'one coalesced frame for bob; none for alice');
});

test('coordinator room tools inject identity and reject forged sender/author fields', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string; params: Record<string, unknown> };
    calls.push(body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) } as unknown as Response;
  };
  const handler = createA2AApprovalMcpHandler({ profile: 'coordinator', gatewayUrl: 'http://gateway.test', fetch: fetchFn as typeof fetch,
    defaultOriginSessionId: 'coach-a', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'coach-a' });
  const created = await handler.invokeTool('room_create', { title: 'from MCP' });
  assert.equal(created.isError, undefined);
  assert.equal(calls[0]!.method, 'room_create');
  assert.deepEqual(calls[0]!.params, { title: 'from MCP', sessionId: 'coach-a', host: 'dsh-local' });
  const forged = await handler.invokeTool('room_post', { roomId: 'room-x', text: 'hi', sessionId: 'victim', authorKind: 'person' });
  assert.equal(forged.isError, true);
  assert.match(forged.content[0]!.text, /not accepted/);
  assert.equal(calls.length, 1);
});
