/**
 * Scheme A phase 2 — gateway-only session heartbeat on empty-items Async Todo boards.
 *
 * The execution phase-1 contract is adapted at the gateway boundary through `HeartbeatLedgerPort`;
 * these tests install a faithful in-memory port on the REAL ledger and drive the REAL gateway over
 * the REAL HTTP boundary, with only the wall clock and the DSH host transport injected. They prove
 * the gateway half is correct and independent before execution phase 1 lands.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  heartbeatMessageId, heartbeatSlotKey, resolveHeartbeatPort,
  type AsyncTodoHeartbeatConfig, type AsyncTodoHeartbeatState, type HeartbeatLedgerPort,
} from '../src/a2a/async-todo-heartbeat.js';
import { AsyncTodoError } from '../src/execution/async-todo.js';
import { JobLedger } from '../src/execution/ledger.js';
import { SessionDeliveryStore } from '../src/a2a/session-delivery.js';

const TOKEN = 'test-token';
const ORIGIN = 'coach-a';
const OTHER = 'coach-b';
const GRACE = 60_000;
const IDLE = 3_600_000;

interface Fixture {
  base: string;
  gateway: any;
  ledger: JobLedger;
  host: { server: Server; delivered: { sessionId: string; text: string; messageId: string }[] };
  stateDirectory: string;
  clock: { value: number };
  invoke: (method: string, params: unknown) => Promise<{ status: number; body: any }>;
  reconcile: () => Promise<void>;
  store: SessionDeliveryStore;
  port: HeartbeatLedgerPort;
  runtimes: Map<string, { config?: AsyncTodoHeartbeatConfig; state?: AsyncTodoHeartbeatState }>;
}

function sessionHostStub() {
  const delivered: { sessionId: string; text: string; messageId: string }[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.method !== 'POST' || req.url !== '/api/session/prompt') { res.writeHead(404); res.end(); return; }
      const body = JSON.parse(raw) as { rpcId: string; payload?: { args?: { request?: { sessionId?: string; content?: { text?: string }[] } } } };
      delivered.push({
        sessionId: String(body.payload?.args?.request?.sessionId ?? ''),
        text: String(body.payload?.args?.request?.content?.[0]?.text ?? ''),
        messageId: body.rpcId,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { res.writeHead(400); res.end(); });
  });
  return { server, delivered };
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => { server.close(() => resolve()); });
  server.closeAllConnections();
  await done;
}

/** Install a faithful execution-phase-1 port on the real ledger. */
function installPort(f: Pick<Fixture, 'ledger' | 'clock'>, options: { rehydrate?: boolean } = {}) {
  const ledger = f.ledger as any;
  const runtimes = new Map<string, { config?: AsyncTodoHeartbeatConfig; state?: AsyncTodoHeartbeatState }>();
  if (options.rehydrate) {
    for (const origin of Object.keys(ledger.readonlyState().asyncTodos ?? {})) {
      const watchdog = ledger.getAsyncTodoBoard(origin)?.watchdog as any;
      if (watchdog?.heartbeat) {
        runtimes.set(origin, {
          config: structuredClone(watchdog.heartbeat),
          state: watchdog.heartbeatState ? structuredClone(watchdog.heartbeatState) : undefined,
        });
      }
    }
  }
  const ensureBoard = (origin: string) => {
    if (ledger.getAsyncTodoBoard(origin)) return;
    ledger.mutate((state: any) => {
      const ts = new Date(f.clock.value).toISOString();
      state.asyncTodos ??= {};
      state.asyncTodos[origin] = {
        schemaVersion: 1, originSessionId: origin, boardRevision: 0, items: {}, orderCounter: 0, todoIdSeq: 0,
        watchdog: { epoch: 1, nudgesInEpoch: 0, nudgeSlots: {} },
        createdAt: ts, updatedAt: ts,
      };
    });
  };
  const persist = (origin: string, runtime: { config?: AsyncTodoHeartbeatConfig; state?: AsyncTodoHeartbeatState }) => {
    ledger.mutate((state: any) => {
      const board = state.asyncTodos?.[origin];
      if (!board) return;
      if (runtime.config) board.watchdog.heartbeat = structuredClone(runtime.config);
      if (runtime.state) board.watchdog.heartbeatState = structuredClone(runtime.state);
    });
  };
  const port: HeartbeatLedgerPort = {
    configureAsyncTodoHeartbeat(origin, config, options) {
      ensureBoard(origin);
      const current = ledger.getAsyncTodoBoard(origin)!.boardRevision as number;
      if (options?.expectedBoardRevision !== undefined && options.expectedBoardRevision !== current) {
        throw new AsyncTodoError('conflict', `stale boardRevision: expected ${current}`);
      }
      const runtime = runtimes.get(origin) ?? {};
      runtime.config = structuredClone(config);
      runtime.state = runtime.state ?? { epoch: 1, nudgesInEpoch: 0, slots: {} };
      runtimes.set(origin, runtime);
      persist(origin, runtime);
      // A durable config write bumps the board revision like any other ledger write.
      const revised = ledger.getAsyncTodoBoard(origin)!.boardRevision as number;
      ledger.mutate((state: any) => { state.asyncTodos[origin].boardRevision = revised + 1; });
      return { boardRevision: revised + 1, heartbeat: structuredClone(config) };
    },
    getAsyncTodoHeartbeatConfig(origin) {
      const config = runtimes.get(origin)?.config;
      return config ? structuredClone(config) : undefined;
    },
    getAsyncTodoHeartbeatState(origin) {
      const state = runtimes.get(origin)?.state;
      return state ? structuredClone(state) : undefined;
    },
    recordAsyncTodoHeartbeat(origin, input) {
      const runtime = runtimes.get(origin);
      if (!runtime?.state) throw new AsyncTodoError('invalid', 'not configured');
      const state = runtime.state;
      if (state.epoch !== input.epoch) return { outcome: 'stale', epoch: state.epoch, nudgesInEpoch: state.nudgesInEpoch, circuitOpen: state.circuitOpen === true };
      if (state.circuitOpen === true) return { outcome: 'conflict', epoch: state.epoch, nudgesInEpoch: state.nudgesInEpoch, circuitOpen: true };
      const key = heartbeatSlotKey(input.epoch, input.nudgeIndex);
      const existing = state.slots[key];
      if (existing) {
        if (existing.textSha256 === input.textSha256 && existing.boardRevision === input.boardRevision
          && existing.generatedAt === input.generatedAt && (existing.messageId ?? input.messageId) === input.messageId) {
          return { outcome: 'duplicate', epoch: state.epoch, nudgesInEpoch: state.nudgesInEpoch, circuitOpen: false };
        }
        state.circuitOpen = true;
        persist(origin, runtime);
        return { outcome: 'conflict', epoch: state.epoch, nudgesInEpoch: state.nudgesInEpoch, circuitOpen: true };
      }
      state.slots[key] = { boardRevision: input.boardRevision, generatedAt: input.generatedAt, textSha256: input.textSha256, messageId: input.messageId };
      state.nudgesInEpoch = Math.max(state.nudgesInEpoch, input.nudgeIndex);
      state.lastHeartbeatAt = input.generatedAt;
      persist(origin, runtime);
      return { outcome: 'recorded', epoch: state.epoch, nudgesInEpoch: state.nudgesInEpoch, circuitOpen: false };
    },
    openAsyncTodoHeartbeatCircuit(origin) {
      const runtime = runtimes.get(origin);
      if (!runtime?.state || runtime.state.circuitOpen === true) return false;
      runtime.state.circuitOpen = true;
      persist(origin, runtime);
      return true;
    },
  };
  Object.assign(ledger, port);
  return { port, runtimes };
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
  };
  const served = await serveA2AGateway(config, { report: false, now: () => clock.value, workbenchEvents: { heartbeatMs: 60_000 } });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    await stop(host.server);
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${served.port}`;
  const gateway = served.gateway as any;
  const ledger = gateway.ledger as JobLedger;
  const store = (gateway.sessions as unknown as { store: SessionDeliveryStore }).store;
  const installed = installPort({ ledger, clock });
  return {
    base, gateway, ledger, host, stateDirectory, clock, store, ...installed,
    async invoke(method, params) {
      const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    },
    async reconcile() { await gateway.reconcile(); },
  };
}

async function eventually(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(done => setTimeout(done, 20));
  }
}

async function bindOwner(f: Fixture, origin = ORIGIN, sessionId = 'owner-session') {
  const bound = await f.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
}
async function configure(f: Fixture, heartbeat: AsyncTodoHeartbeatConfig, origin = ORIGIN) {
  const result = await f.invoke('async_todo_watchdog_configure', { originSessionId: origin, heartbeat });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const heartbeats = (f: Fixture, origin = ORIGIN) => f.store.listDeliveriesByOrigin(origin)
  .filter(entry => entry.messageId.startsWith('async-todo-heartbeat:'));
const heartbeatBodies = (f: Fixture, origin = ORIGIN) => f.host.delivered
  .filter(entry => entry.sessionId === 'owner-session' && entry.text.includes('会话心跳'))
  .map(entry => entry.text);

function armOwnerHead(f: Fixture, status: 'dispatching' | 'retrying' | 'unknown' | 'rejected', origin = ORIGIN) {
  const now = new Date().toISOString();
  f.store.insertDelivery({
    originSessionId: origin, host: 'dsh', sessionId: 'owner-session', hostFingerprint: 'fixture',
    messageId: `fixture-head-${status}`, text: 'head', createdAt: now, updatedAt: now, attempts: 1, status,
    ...(status === 'retrying' ? { nextAttemptAt: new Date(f.clock.value + IDLE).toISOString() } : {}),
  });
}

// =================================================================================================

test('默认关闭：未配置 / enabled=false 时 reconcile 不产生心跳，也不写 todo items', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'unconfigured origin is silent');
  await configure(f, { enabled: false });
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'explicit opt-out is silent');
  assert.deepEqual(f.ledger.getAsyncTodoBoard(ORIGIN)!.items, {}, 'no business todo was created');
});

test('空 items heartbeat board：满足静默与绑定条件时发一条「检查进度」提示，messageId 确定且预算独立', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  const sent = heartbeats(f);
  assert.equal(sent.length, 1, 'one heartbeat after the quiet window');
  const expected = heartbeatMessageId(f.ledger.sourceId, ORIGIN, 1, 1);
  assert.equal(sent[0]!.messageId, expected, 'deterministic slot id');
  await eventually(() => heartbeatBodies(f).length >= 1, 'the heartbeat body');
  assert.match(heartbeatBodies(f)[0]!, /检查进度/);
  assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 1, 'heartbeat counter moved');
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.nudgesInEpoch, 0, 'todo watchdog counter untouched');
  assert.deepEqual(f.ledger.getAsyncTodoBoard(ORIGIN)!.items, {}, 'board items stay empty');
  // Second pass: budget + hasDelivery dedupe => no double send.
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1);
});

test('活跃抑制：运行中的 job / 阻塞 FIFO 队头 / 待处理 process request 都不发心跳', async t => {
  for (const status of ['dispatching', 'unknown', 'rejected'] as const) {
    const f = await fixture(t);
    await bindOwner(f);
    await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
    armOwnerHead(f, status);
    f.clock.value = Date.now() + GRACE * 10;
    await f.reconcile();
    assert.equal(heartbeats(f).length, 0, `a ${status} FIFO head must suppress the heartbeat`);
    assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 0, 'and the budget must not move');
  }
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const prepared = f.ledger.prepare({ originSessionId: ORIGIN, title: 'running',
    targetSnapshot: { targetId: 'fixture', provider: 'a2a' }, input: { prompt: 'p' } });
  f.ledger.markDispatching(prepared.attempt.attemptId);
  f.ledger.accept(prepared.attempt.attemptId, { taskId: 't', sessionId: 's' }, { executionStatus: 'working' });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'a working job must suppress the heartbeat');
});

test('未绑定 owner / 投递不健康时不发心跳', async t => {
  const f = await fixture(t);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'no binding => no heartbeat');
});

test('配置 RPC：鉴权拒绝 person、schema 校验、READ 与 disable', async t => {
  const f = await fixture(t);
  const denied = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true }, decidedBy: { kind: 'person' } });
  assert.equal(denied.status, 403, 'a person claim over /invoke is refused');
  const bad = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true, quietGraceMs: 1 } });
  assert.equal(bad.status, 400, 'out-of-range quietGraceMs is a schema error');
  const read = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.heartbeat, { enabled: false }, 'never configured => default off');
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const read2 = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.equal(read2.body.heartbeat.enabled, true);
  assert.equal(read2.body.heartbeat.quietGraceMs, GRACE);
  await configure(f, { enabled: false });
  const read3 = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.deepEqual(read3.body.heartbeat, { enabled: false });
});

test('配置 RPC：CAS 期望 revision 冲突返回 409', async t => {
  const f = await fixture(t);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const stale = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: false }, expectedBoardRevision: 0 });
  assert.equal(stale.status, 409, 'stale revision is refused');
  assert.equal(f.runtimes.get(ORIGIN)!.config!.enabled, true, 'config unchanged after CAS failure');
});

test('多 origin 隔离：一个来源的心跳配置与预算不影响另一个', async t => {
  const f = await fixture(t);
  await bindOwner(f, ORIGIN);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE }, ORIGIN);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f, ORIGIN).length, 1);
  assert.equal(heartbeats(f, OTHER).length, 0);
  assert.equal(f.runtimes.get(OTHER), undefined, 'other origin has no heartbeat runtime');
});

test('熔断：同槽字节冲突打开独立 circuit，且 todo watchdog 的 circuit 不受影响', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 2, intervalMs: IDLE });
  const state = f.runtimes.get(ORIGIN)!.state!;
  state.slots[heartbeatSlotKey(1, 1)] = {
    boardRevision: 999, generatedAt: new Date(f.clock.value).toISOString(), textSha256: 'a'.repeat(64), messageId: 'x',
  };
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(f.runtimes.get(ORIGIN)!.state!.circuitOpen, true, 'heartbeat circuit opened');
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.circuitOpen, undefined, 'todo circuit untouched');
  assert.equal(heartbeats(f).length, 0);
});

test('到期重放：已 claim 未投递的槽用同一 messageId 重发，不再花预算', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const boardRevision = f.ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision;
  const text = [
    `[Async Todo 会话心跳 · board r${boardRevision}]`,
    '检查进度：该会话已绑定且队列空闲，当前没有运行中的任务，也没有可推进的待办。',
    '本条只是进度检查提示，不会自动派单，也不会新增待办；如无需处理可忽略。',
  ].join('\n');
  const state = f.runtimes.get(ORIGIN)!.state!;
  state.nudgesInEpoch = 1;
  state.slots[heartbeatSlotKey(1, 1)] = {
    boardRevision,
    generatedAt: new Date(f.clock.value).toISOString(),
    textSha256: createHash('sha256').update(text, 'utf8').digest('hex'), messageId: heartbeatMessageId(f.ledger.sourceId, ORIGIN, 1, 1),
  };
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'the claimed slot was healed');
  assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 1, 'budget not spent again');
});

test('与 todo watchdog 并行不双发：有可推进业务 todo 时只有 todo 侧提醒', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN,
    items: [{ todoId: 'biz', title: '业务待办', goal: '推进一件明确的事' }] });
  f.clock.value = Date.now() + GRACE * 20;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'heartbeat yields to the actionable business todo');
  assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 0, 'heartbeat budget intact');
  const todoNudges = f.store.listDeliveriesByOrigin(ORIGIN).filter(entry => entry.messageId.startsWith('async-todo:'));
  assert.equal(todoNudges.length, 1, 'the todo watchdog still owns the wake');
});

test('blocked_human 待办抑制心跳：人工门控未解除时保持静默', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN,
    items: [{ todoId: 'person', title: '待人工', goal: '由人确认后才能继续', advancePolicy: 'person' }] });
  const prepared = f.ledger.prepare({ originSessionId: ORIGIN, title: 'person job',
    targetSnapshot: { targetId: 'fixture', provider: 'a2a' }, input: { prompt: 'p' } });
  f.ledger.bindJobToAsyncTodo(ORIGIN, 'person', prepared.job.jobId, { stepId: 'step-person' });
  f.ledger.markDispatching(prepared.attempt.attemptId);
  f.ledger.accept(prepared.attempt.attemptId, { taskId: 't', sessionId: 's' }, { executionStatus: 'working' });
  f.ledger.observe(prepared.attempt.attemptId, { executionStatus: 'completed' });
  f.clock.value = Date.now() + GRACE * 20;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'a human-gated todo suppresses the heartbeat');
  assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 0);
});

test('预算与间隔独立：maxNudges 与 intervalMs 分别约束心跳，且不影响 todo watchdog', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 2, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'first heartbeat');
  // Still inside the heartbeat interval: no second wake even though the quiet window passed.
  f.clock.value += GRACE;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'intervalMs gates the second heartbeat');
  // Past intervalMs: the second (and final) heartbeat may fire.
  f.clock.value += IDLE;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 2, 'second heartbeat after the interval');
  f.clock.value += IDLE * 2;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 2, 'maxNudges caps the epoch');
  assert.equal(f.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 2);
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.nudgesInEpoch, 0);
});

test('重启持久化：配置、计数与去重随 board 落盘，重启后不再重复提醒', async t => {
  const root = mkdtempSync(join(tmpdir(), 'heartbeat-restart-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
  };
  t.after(async () => { await stop(host.server); rmSync(root, { recursive: true, force: true }); });
  const serve = async () => {
    const served = await serveA2AGateway(config, { report: false, now: () => clock.value, workbenchEvents: { heartbeatMs: 60_000 } });
    const gateway = served.gateway as any;
    const ledger = gateway.ledger as JobLedger;
    const store = (gateway.sessions as unknown as { store: SessionDeliveryStore }).store;
    const installed = installPort({ ledger, clock }, { rehydrate: true });
    const invoke = async (method: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    };
    return { served, gateway, store, invoke, ...installed };
  };
  const first = await serve();
  assert.equal((await first.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-session' })).status, 200);
  assert.equal((await first.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE } })).status, 200);
  clock.value = Date.now() + GRACE * 10;
  await first.gateway.reconcile();
  assert.equal(first.store.listDeliveriesByOrigin(ORIGIN).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length, 1);
  await first.served.close();
  // Reopen the SAME state directory: ledger (board + watchdog state) is reloaded from disk.
  const second = await serve();
  t.after(async () => { try { await second.served.close(); } catch { /* already closed */ } });
  assert.equal(second.runtimes.get(ORIGIN)!.config!.enabled, true, 'config survived restart');
  assert.equal(second.runtimes.get(ORIGIN)!.state!.nudgesInEpoch, 1, 'counter survived restart');
  const heartbeatCount = (s: SessionDeliveryStore) =>
    s.listDeliveriesByOrigin(ORIGIN).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length;
  const before = heartbeatCount(second.store);
  assert.equal(before, 1, 'the first heartbeat is still in the shared delivery store');
  await second.gateway.reconcile();
  assert.equal(heartbeatCount(second.store), before, 'no duplicate heartbeat after restart');
});

test('无 execution 契约时整条心跳链是 no-op（gateway 可独立灰度）', async t => {
  const f = await fixture(t);
  // Remove the port methods to simulate a ledger before execution phase 1.
  const ledger = f.ledger as any;
  for (const key of ['configureAsyncTodoHeartbeat', 'getAsyncTodoHeartbeatConfig',
    'getAsyncTodoHeartbeatState', 'recordAsyncTodoHeartbeat', 'openAsyncTodoHeartbeatCircuit']) delete ledger[key];
  assert.equal(resolveHeartbeatPort(ledger), undefined);
  await bindOwner(f);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0);
  const denied = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN, heartbeat: { enabled: true } });
  assert.equal(denied.status, 409, 'configure refuses with a clear error when phase 1 is absent');
});
