/**
 * Scheme A phase 2/1 integration — gateway session heartbeat on empty-items Async Todo boards.
 *
 * Every case drives the REAL gateway over HTTP against the REAL `JobLedger` with the execution
 * phase-1 heartbeat contract (commit 39f5ef33). No fake port: config, budget, dedupe, CAS and circuit
 * are the ledger's own methods; only the wall clock and the DSH host transport are injected.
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
  heartbeatMessageId, heartbeatWindowDedupeKey, resolveHeartbeatPort,
} from '../src/a2a/async-todo-heartbeat.js';
import { JobLedger } from '../src/execution/ledger.js';
import { SessionDeliveryStore } from '../src/a2a/session-delivery.js';
import { todoStepId } from '../src/execution/async-todo.js';
import {
  compileAsyncTodosToStepWorkflow, normalizeQueueTodoInputs,
} from '../src/execution/async-todo-compiler.js';
import {
  advanceStepJob, prepareStepWorkflow,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult,
  type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';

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
async function eventually(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(done => setTimeout(done, 20));
  }
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'a2a-heartbeat-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户', requestTimeoutMinutes: 120 },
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
  assert.ok(resolveHeartbeatPort(ledger), 'execution phase-1 contract must be present on this ledger');
  return {
    base, gateway, ledger, host, stateDirectory, clock, store,
    async invoke(method, params) {
      const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    },
    async reconcile() { await gateway.reconcile(); },
  };
}

async function bindOwner(f: Fixture, origin = ORIGIN, sessionId = 'owner-session') {
  const bound = await f.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
}
async function configure(f: Fixture, heartbeat: Record<string, unknown>, origin = ORIGIN) {
  const result = await f.invoke('async_todo_watchdog_configure', { originSessionId: origin, heartbeat });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const heartbeats = (f: Fixture, origin = ORIGIN) => f.store.listDeliveriesByOrigin(origin)
  .filter(entry => entry.messageId.startsWith('async-todo-heartbeat:'));
const heartbeatBodies = (f: Fixture) => f.host.delivered
  .filter(entry => entry.sessionId === 'owner-session' && entry.text.includes('会话心跳'))
  .map(entry => entry.text);
const expectedHeartbeatId = (f: Fixture, origin = ORIGIN) => {
  const view = f.ledger.getHeartbeatState(origin);
  assert.ok(view.state, 'an enabled heartbeat must have a window state');
  return heartbeatMessageId(f.ledger.sourceId, origin, heartbeatWindowDedupeKey(view.state.windowStart));
};
function armOwnerHead(f: Fixture, status: 'dispatching' | 'retrying' | 'unknown' | 'rejected', origin = ORIGIN) {
  const now = new Date().toISOString();
  f.store.insertDelivery({
    originSessionId: origin, host: 'dsh', sessionId: 'owner-session', hostFingerprint: 'fixture',
    messageId: `fixture-head-${status}`, text: 'head', createdAt: now, updatedAt: now, attempts: 1, status,
    ...(status === 'retrying' ? { nextAttemptAt: new Date(f.clock.value + IDLE).toISOString() } : {}),
  });
}

/** A trivial executor turn, so a step job can be driven to a real gate state. */
class FakeAdapter implements StepDriverAdapter {
  async runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
    return { status: 'completed', sessionId: `sess-${input.role}`, outputText: `完成 ${input.stepId}` };
  }
  async runScriptGate(_input: StepScriptGateInput): Promise<StepScriptGateResult> {
    return { passed: true, artifacts: [] };
  }
}

/**
 * Seed one REAL step job (steps, gates and a Job/Attempt) exactly as the queue compiler does, so a
 * test can reach a genuine `awaiting_approval` / `blocked` step state.
 */
function seedStepJob(f: Fixture, todoId: string, overrides: Record<string, unknown> = {}): { jobId: string; stepId: string } {
  const inputs = normalizeQueueTodoInputs([{ todoId, title: `步骤 ${todoId}`, goal: `完成 ${todoId}`, ...overrides }]);
  const compiled = compileAsyncTodosToStepWorkflow(inputs, {});
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
  const prepared = f.ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, stepId: todoStepId(todoId) };
}

/** Accept the backend run so the attempt is observable, then park it in a chosen execution status. */
function parkJob(f: Fixture, jobId: string, executionStatus: 'working' | 'input_required' | 'auth_required' | 'completed') {
  const job = f.ledger.get(ORIGIN, jobId);
  const attemptId = job.currentAttemptId!;
  const attempt = f.ledger.getAttempt(attemptId);
  if (attempt.submissionStatus === 'prepared') {
    f.ledger.markDispatching(attemptId);
    f.ledger.accept(attemptId, { taskId: `task-${jobId}`, sessionId: `sess-${jobId}` }, { executionStatus: 'working' });
  }
  f.ledger.observe(attemptId, { executionStatus });
  return attemptId;
}

// =================================================================================================

test('默认关闭：未配置 / enabled=false 时 reconcile 不产生心跳，也不写 todo items', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'unconfigured origin is silent');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).config.enabled, false);
  await configure(f, { enabled: false });
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'explicit opt-out is silent');
  assert.deepEqual(f.ledger.getAsyncTodoBoard(ORIGIN)!.items, {}, 'no business todo was created');
});

test('空 items heartbeat board：满足静默条件时经真实 ledger 发一条「检查进度」提示，确定性 messageId 且预算独立', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  const sent = heartbeats(f);
  assert.equal(sent.length, 1, 'one heartbeat after the quiet window');
  assert.equal(sent[0]!.messageId, expectedHeartbeatId(f), 'deterministic slot id from persisted window');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 1, 'heartbeat budget moved');
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.nudgesInEpoch, 0, 'todo watchdog budget untouched');
  assert.deepEqual(f.ledger.getAsyncTodoBoard(ORIGIN)!.items, {}, 'board items stay empty');
  await eventually(() => heartbeatBodies(f).length >= 1, 'the heartbeat body');
  assert.match(heartbeatBodies(f)[0]!, /检查进度/);
  // Second pass: ledger dedupe + hasDelivery => no double send.
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1);
});

test('活跃抑制：阻塞 FIFO 队头 / 运行中的 job / 未绑定 owner 都不发心跳', async t => {
  for (const status of ['dispatching', 'unknown', 'rejected'] as const) {
    const f = await fixture(t);
    await bindOwner(f);
    await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
    armOwnerHead(f, status);
    f.clock.value = Date.now() + GRACE * 10;
    await f.reconcile();
    assert.equal(heartbeats(f).length, 0, `a ${status} FIFO head must suppress the heartbeat`);
    assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0, 'budget must not move');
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

  const unbound = await fixture(t);
  await configure(unbound, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  unbound.clock.value = Date.now() + GRACE * 10;
  await unbound.reconcile();
  assert.equal(heartbeats(unbound).length, 0, 'no binding => no heartbeat');
});

test('配置 RPC：鉴权拒绝 person、schema 校验、READ 与 disable（真实 ledger）', async t => {
  const f = await fixture(t);
  const denied = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true }, decidedBy: { kind: 'person' } });
  assert.equal(denied.status, 403, 'a person claim over /invoke is refused');
  const bad = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true, quietGraceMs: 1 } });
  assert.equal(bad.status, 400, 'out-of-range quietGraceMs is a schema error');
  const badInterval = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true, intervalMs: 8 * 24 * 60 * 60 * 1000 } });
  assert.equal(badInterval.status, 400, 'intervalMs over 24h is refused');
  const read = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.equal(read.status, 200);
  assert.equal(read.body.heartbeat.enabled, false, 'never configured => default off');
  const configured = await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  assert.equal(configured.heartbeat.enabled, true);
  assert.equal(configured.state.windowStart, new Date(f.clock.value).toISOString(), 'configured at the injected clock');
  const read2 = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.equal(read2.body.heartbeat.quietGraceMs, GRACE);
  await configure(f, { enabled: false });
  const read3 = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN });
  assert.equal(read3.body.heartbeat.enabled, false);
});

test('配置 RPC：expectedBoardRevision 与 expectedWindowStart CAS 均返回 409', async t => {
  const f = await fixture(t);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const staleBoard = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: false }, expectedBoardRevision: 999 });
  assert.equal(staleBoard.status, 409, 'stale boardRevision is refused');
  const staleWindow = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: false }, expectedWindowStart: '2000-01-01T00:00:00.000Z' });
  assert.equal(staleWindow.status, 409, 'stale heartbeat window is refused');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).config.enabled, true, 'config unchanged after CAS failures');
});

test('多 origin 隔离：一个来源的心跳配置与预算不影响另一个', async t => {
  const f = await fixture(t);
  await bindOwner(f, ORIGIN);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE }, ORIGIN);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f, ORIGIN).length, 1);
  assert.equal(heartbeats(f, OTHER).length, 0);
  assert.equal(f.ledger.getHeartbeatState(OTHER).config.enabled, false, 'other origin stays disabled');
});

test('熔断：心跳 circuit 打开后停止提醒，且 todo watchdog 的 circuit 不受影响', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  assert.equal(f.ledger.openHeartbeatCircuit(ORIGIN), true, 'collision opens the heartbeat circuit');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.circuitOpen, true);
  assert.equal(heartbeats(f).length, 0);
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.circuitOpen, undefined, 'todo circuit untouched');
});

test('到期重放：已 claim 未投递的 dedupe 键用同一 messageId 重发，不再花预算', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  const dedupeKey = heartbeatWindowDedupeKey(f.ledger.getHeartbeatState(ORIGIN).state!.windowStart);
  const claimed = f.ledger.recordHeartbeatNudge(ORIGIN, { now: new Date(f.clock.value).toISOString(), dedupeKey });
  assert.equal(claimed.outcome, 'recorded', 'simulate a crash after claim, before enqueue');
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'the claimed slot was healed');
  assert.equal(heartbeats(f)[0]!.messageId, heartbeatMessageId(f.ledger.sourceId, ORIGIN, dedupeKey));
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 1, 'budget not spent again');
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
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0, 'heartbeat budget intact');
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
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0);
});

test('静默与窗口独立：quiet 未过不发；越过 interval 后真实 ledger 推进窗口并可再发，todo 预算不动', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 2, intervalMs: IDLE });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'first heartbeat');
  f.clock.value += GRACE;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 1, 'quiet gate holds inside the window');
  // Cross the window boundary: the ledger advances the window lazily on the first claim, which
  // re-anchors quiet grace to the new window start and reuses the old dedupe key (already delivered).
  f.clock.value += IDLE;
  await f.reconcile();
  const afterAdvance = f.ledger.getHeartbeatState(ORIGIN).state!;
  assert.equal(afterAdvance.nudgesInWindow, 0, 'window advance reset the budget');
  // A fresh window needs its own full quiet wait before it can spend a new heartbeat.
  f.clock.value += GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 2, 'a fresh window can spend a new heartbeat');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 1);
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN)!.watchdog.nudgesInEpoch, 0, 'todo budget untouched');
});

test('重启持久化：配置/预算/去重随 board 落盘，重启后不重复提醒', async t => {
  const root = mkdtempSync(join(tmpdir(), 'a2a-heartbeat-restart-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户', requestTimeoutMinutes: 120 },
  };
  t.after(async () => { await stop(host.server); rmSync(root, { recursive: true, force: true }); });
  const serve = async () => {
    const served = await serveA2AGateway(config, { report: false, now: () => clock.value, workbenchEvents: { heartbeatMs: 60_000 } });
    const gateway = served.gateway as any;
    const store = (gateway.sessions as unknown as { store: SessionDeliveryStore }).store;
    const invoke = async (method: string, params: unknown) => {
      const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    };
    return { served, gateway, store, invoke };
  };
  const first = await serve();
  assert.equal((await first.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-session' })).status, 200);
  assert.equal((await first.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN,
    heartbeat: { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE } })).status, 200);
  clock.value = Date.now() + GRACE * 10;
  await first.gateway.reconcile();
  const count = (s: SessionDeliveryStore) =>
    s.listDeliveriesByOrigin(ORIGIN).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length;
  assert.equal(count(first.store), 1);
  await first.served.close();
  const second = await serve();
  t.after(async () => { try { await second.served.close(); } catch { /* already closed */ } });
  const view = (second.gateway.ledger as JobLedger).getHeartbeatState(ORIGIN);
  assert.equal(view.config.enabled, true, 'config survived restart');
  assert.equal(view.state!.nudgesInWindow, 1, 'budget survived restart');
  assert.ok(view.state!.nudgeDedupe && Object.keys(view.state!.nudgeDedupe).length === 1, 'dedupe survived restart');
  const before = count(second.store);
  await second.gateway.reconcile();
  assert.equal(count(second.store), before, 'no duplicate heartbeat after restart');
});

test('无 execution 契约时整条心跳链是 no-op（特性探测 fail-closed）', async t => {
  const f = await fixture(t);
  const ledger = f.ledger as any;
  // The methods live on JobLedger.prototype; shadow them on the instance with non-functions so the
  // gateway's feature detection sees a pre-phase-1 ledger.
  for (const key of ['configureHeartbeat', 'getHeartbeatState', 'recordHeartbeatNudge',
    'openHeartbeatCircuit', 'resetHeartbeatWindow']) ledger[key] = undefined;
  assert.equal(resolveHeartbeatPort(ledger), undefined);
  await bindOwner(f);
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0);
  const denied = await f.invoke('async_todo_watchdog_configure', { originSessionId: ORIGIN, heartbeat: { enabled: true } });
  assert.equal(denied.status, 409, 'configure refuses clearly when the contract is absent');
});

test('S2 独立语义：todo 的 nudgeWhenIdle=false 不抑制 session 心跳（真实 ledger + tick）', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN,
    items: [{ todoId: 'optout', title: '不参与 todo 轻推', goal: '推进一件明确的事',
      wakePolicy: { nudgeWhenIdle: false } }] });
  f.clock.value = Date.now() + GRACE * 20;
  await f.reconcile();
  const todoNudges = f.store.listDeliveriesByOrigin(ORIGIN).filter(entry => entry.messageId.startsWith('async-todo:'));
  assert.equal(todoNudges.length, 0, 'the todo watchdog honours nudgeWhenIdle=false');
  assert.equal(heartbeats(f).length, 1, 'the session heartbeat is enabled by heartbeat.enabled alone');
});

test('抑制分支（真实 ledger + gateway tick）：input_required / auth_required 的 job 不发心跳', async t => {
  for (const status of ['input_required', 'auth_required'] as const) {
    const f = await fixture(t);
    await bindOwner(f);
    await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
    const prepared = f.ledger.prepare({ originSessionId: ORIGIN, title: `job ${status}`,
      targetSnapshot: { targetId: 'fixture', provider: 'a2a' }, input: { prompt: 'p' } });
    parkJob(f, prepared.job.jobId, status);
    assert.equal(f.ledger.get(ORIGIN, prepared.job.jobId).executionStatus, status, 'the job really is in that state');
    f.clock.value = Date.now() + GRACE * 10;
    await f.reconcile();
    assert.equal(heartbeats(f).length, 0, `a ${status} job must suppress the heartbeat`);
    assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0, 'budget must not move');
  }
});

test('抑制分支（真实 ledger + gateway tick）：awaiting_approval 的 step 不发心跳', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const { jobId } = seedStepJob(f, 'approval', { advancePolicy: 'person' });
  await advanceStepJob(f.ledger, new FakeAdapter(), ORIGIN, jobId);
  const waiting = f.ledger.get(ORIGIN, jobId);
  assert.equal(waiting.steps![0]!.status, 'awaiting_approval', 'the step really waits for a person');
  // The ledger folds a waiting step into `input_required`, so the running-status guard fires as well;
  // the step guard is the belt-and-braces branch on top of it.
  assert.equal(waiting.executionStatus, 'input_required');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'an awaiting_approval step must suppress the heartbeat');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0);
});

test('抑制分支（真实 ledger + gateway tick）：blocked 的 step 不发心跳', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const { jobId } = seedStepJob(f, 'blocked');
  f.ledger.transitionJobStep(ORIGIN, jobId, todoStepId('blocked'),
    { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  const stuck = f.ledger.get(ORIGIN, jobId);
  assert.equal(stuck.steps![0]!.status, 'blocked', 'the step really is blocked');
  assert.equal(stuck.executionStatus, 'input_required', 'a blocked step folds into the waiting status');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'a blocked step must suppress the heartbeat');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0);
});

test('抑制分支（真实 ledger + gateway tick）：pending process request 不发心跳', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await configure(f, { enabled: true, quietGraceMs: GRACE, maxNudges: 1, intervalMs: IDLE });
  const prepared = f.ledger.prepare({ originSessionId: ORIGIN, title: 'question job',
    targetSnapshot: { targetId: 'fixture', provider: 'a2a' }, input: { prompt: 'p' } });
  const attemptId = parkJob(f, prepared.job.jobId, 'working');
  // A process request can only be opened while the task runs; the human question then outlives it.
  await f.gateway.openProcessRequest(prepared.job.jobId, {
    jobId: prepared.job.jobId, attemptId, sessionId: 'owner-session', kind: 'question',
    questions: [{ id: 'q1', question: '继续吗？' }],
  });
  parkJob(f, prepared.job.jobId, 'completed');
  assert.equal(f.ledger.get(ORIGIN, prepared.job.jobId).executionStatus, 'completed', 'the job itself is not running');
  const pending = (f.gateway as any).state.processRequests
    .filter((request: { jobId: string }) => request.jobId === prepared.job.jobId);
  assert.equal(pending.length, 1, 'the human question is still pending');
  assert.equal(pending[0].status, 'pending');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(heartbeats(f).length, 0, 'a pending human question must suppress the heartbeat');
  assert.equal(f.ledger.getHeartbeatState(ORIGIN).state!.nudgesInWindow, 0);
});

test('适配层单元断言（不计入端到端项数）：messageId 与窗口 dedupe 键是确定性的', () => {
  const first = heartbeatMessageId('source-1', ORIGIN, heartbeatWindowDedupeKey('2026-12-22T00:00:00.000Z'));
  const again = heartbeatMessageId('source-1', ORIGIN, heartbeatWindowDedupeKey('2026-12-22T00:00:00.000Z'));
  const otherWindow = heartbeatMessageId('source-1', ORIGIN, heartbeatWindowDedupeKey('2026-12-22T00:15:00.000Z'));
  const otherOrigin = heartbeatMessageId('source-1', OTHER, heartbeatWindowDedupeKey('2026-12-22T00:00:00.000Z'));
  assert.equal(first, again, 'the same window yields the same id');
  assert.notEqual(first, otherWindow, 'a new window yields a new id');
  assert.notEqual(first, otherOrigin, 'another origin yields another id');
  assert.match(first, /^async-todo-heartbeat:[a-f0-9]{64}$/);
  assert.equal(createHash('sha256').update(first, 'utf8').digest('hex').length, 64);
});
