/**
 * PR-D — Workbench read-only Todo REST/SSE, the Async Todo Watchdog and `on_wave_all` settlement.
 *
 * Every case drives the REAL modules over the REAL HTTP boundary (`serveA2AGateway`), against a real
 * JSON ledger and a real DSH session-host stub. The only injected boundaries are the wall clock and the
 * host transport, so what is asserted is what an operator would observe.
 *
 * Design: `docs/design/async-goal-and-progressive-todo-20261210.md` (§4.2, §4.4, §6.5, §7.5, §7.7
 * A23–A26, A30, A31, A36).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  asyncTodoBoardJobId, asyncTodoNudgeMessageId, asyncTodoNudgeSlotKey, projectTodoLifecycle,
  todoItemInputSchema, todoNudgeDedupeKey, todoSnapshotReadiness, todoWaveDedupeKey, todoWaveTerminalStatus,
} from '../src/execution/async-todo.js';
import { JobLedger, type LedgerJob, type LedgerState } from '../src/execution/ledger.js';
import { SessionDelivery, type SessionDeliveryStore } from '../src/a2a/session-delivery.js';
import { WorkbenchEventHub } from '../src/a2a/workbench-events.js';
import { SqliteGatewayStorage } from '../src/a2a/gateway-storage-sqlite.js';
import { workbenchTodoReadiness } from '../src/execution/workbench.js';

const TOKEN = '{{SECRET_2bf3xh4d}}';
const ORIGIN = 'coach-a';
const OTHER = 'coach-b';
/** A goal body that must never reach a projection: a secret key, an absolute path and a marker. */
const SECRET_GOAL = '完成登录页 api_key={{SECRET_2yaa7b54}} 读取 /Users/scott/private/plan.md 后交付 TODO_SECRET_MARKER';
const GRACE = 900_000; // the default quietGraceMs (15 minutes)

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

interface SseFrame { event: string; data: Record<string, unknown> }
interface SseStream {
  status: number;
  frames: SseFrame[];
  waitForEvent: (name: string, timeoutMs?: number) => Promise<SseFrame>;
  close: () => void;
}

function parseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const chunk of text.split('\n\n')) {
    const lines = chunk.split('\n').filter(Boolean);
    const event = lines.find(line => line.startsWith('event: '))?.slice(7);
    const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n');
    if (!event || !data) continue;
    frames.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return frames;
}

function openEvents(base: string, query = ''): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(`/workbench/events${query}`, base),
      { method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } }, (res: IncomingMessage) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        resolve({
          status: res.statusCode ?? 0,
          get frames() { return parseFrames(body); },
          async waitForEvent(name, timeoutMs = 5000) {
            const deadline = Date.now() + timeoutMs;
            for (;;) {
              const found = parseFrames(body).find(frame => frame.event === name);
              if (found) return found;
              if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}; got ${body}`);
              await new Promise(done => setTimeout(done, 20));
            }
          },
          close() { req.destroy(); },
        });
      });
    req.on('error', reject);
    req.end();
  });
}

/** Poll until a predicate holds; used only where a delivery reaches the host asynchronously. */
async function eventually(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(done => setTimeout(done, 20));
  }
}

/** The bodies the owner host actually received (a body is dropped from the store once admitted). */
const deliveredBodies = (f: Fixture) => f.host.delivered.filter(entry => entry.sessionId === 'owner-session').map(entry => entry.text);

/** A DSH session host stub: records every delivered prompt and answers `accepted`. */
function sessionHostStub() {
  const delivered: { sessionId: string; text: string; messageId: string }[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.method !== 'POST' || req.url !== '/api/session/prompt') { res.writeHead(404); res.end(); return; }
      const body = JSON.parse(raw) as { rpcId: string; payload?: { args?: { request?: { sessionId?: string; content?: { text?: string }[] } } } };
      delivered.push({ sessionId: String(body.payload?.args?.request?.sessionId ?? ''), text: String(body.payload?.args?.request?.content?.[0]?.text ?? ''), messageId: body.rpcId });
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

interface Fixture {
  base: string;
  gateway: any;
  ledger: JobLedger;
  host: ReturnType<typeof sessionHostStub>;
  stateDirectory: string;
  /** The injected clock; every Watchdog time-based decision reads it. */
  clock: { value: number };
  invoke: (method: string, params: unknown) => Promise<{ status: number; body: any }>;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  reconcile: () => Promise<void>;
  board: (origin?: string) => ReturnType<JobLedger['getAsyncTodoBoard']>;
  ownerDeliveries: (origin?: string) => ReturnType<SessionDeliveryStore['listDeliveriesByOrigin']>;
  store: SessionDeliveryStore;
}

async function fixture(t: TestContext, options: { allowedOrigins?: string[]; sessionsDir?: string } = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'prd-todo-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
    ...(options.sessionsDir ? { sessionTimeline: { sessionsDir: options.sessionsDir } } : {}),
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户',
      ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}) },
  };
  const served = await serveA2AGateway(config, { report: false, now: () => clock.value,
    workbenchEvents: { heartbeatMs: 60_000 } });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    await stop(host.server);
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${served.port}`;
  const gateway = served.gateway as any;
  const ledger = gateway.ledger as JobLedger;
  const store = (gateway.sessions as unknown as { store: SessionDeliveryStore }).store;
  return {
    base, gateway, ledger, host, stateDirectory, clock, store,
    async invoke(method, params) {
      const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    },
    request(path, init = {}) {
      return fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) } });
    },
    async reconcile() { await gateway.reconcile(); },
    board: (origin = ORIGIN) => ledger.getAsyncTodoBoard(origin),
    ownerDeliveries: (origin = ORIGIN) => store.listDeliveriesByOrigin(origin),
  };
}

const todoItem = (todoId: string, overrides: Record<string, unknown> = {}) => ({
  todoId, title: `待办 ${todoId}`, goal: SECRET_GOAL, ...overrides,
});

/** Create/plan one todo through the real private RPC (business activity: it advances the quiet epoch). */
async function seedTodo(f: Fixture, todoId: string, overrides: Record<string, unknown> = {}, origin = ORIGIN) {
  const created = await f.invoke('async_todo_upsert', { originSessionId: origin, items: [todoItem(todoId, overrides)] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body as { boardRevision: number };
}

/** Give one origin an owner FIFO; every Watchdog test needs a bound session to be meaningful. */
async function bindOwner(f: Fixture, origin = ORIGIN, sessionId = 'owner-session') {
  const bound = await f.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
}

interface BoundJob { jobId: string; attemptId: string; submissionStatus?: string }

/**
 * Bind a REAL legacy job to one board todo. The job has no steps, so its execution status is exactly
 * the attempt's — which is what makes "completed but not accepted" (A23) expressible here.
 */
function bindJob(f: Fixture, todoId: string, origin = ORIGIN): BoundJob {
  const prepared = f.ledger.prepare({
    originSessionId: origin, title: `job ${todoId}`,
    targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'private-prompt-must-not-leak' },
  });
  f.ledger.bindJobToAsyncTodo(origin, todoId, prepared.job.jobId, { stepId: `step-${todoId}` });
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

/**
 * Drive one bound job to a chosen execution status through the real ledger paths: the first call
 * accepts the backend run, later calls are ordinary observations (a second `markDispatching` would be
 * refused, exactly as in production).
 */
function setJobStatus(f: Fixture, bound: BoundJob, executionStatus: 'working' | 'completed' | 'failed' | 'canceled' | 'rejected' | 'unknown') {
  const attempt = f.ledger.getAttempt(bound.attemptId);
  if (attempt.submissionStatus === 'prepared') {
    f.ledger.markDispatching(bound.attemptId);
    f.ledger.accept(bound.attemptId, { taskId: `task-${bound.jobId}`, sessionId: `sess-${bound.jobId}` }, { executionStatus });
    return;
  }
  f.ledger.observe(bound.attemptId, { executionStatus });
}

const asyncTodoDeliveries = (f: Fixture, origin = ORIGIN) =>
  f.ownerDeliveries(origin).filter(entry => entry.messageId.startsWith('async-todo:'));

/** A minimal-but-valid owner delivery row, used to arm the real FIFO head into a chosen state. */
function armOwnerHead(f: Fixture, status: 'dispatching' | 'retrying' | 'unknown' | 'rejected',
  options: { nextAttemptAt?: string } = {}, origin = ORIGIN) {
  const now = new Date().toISOString();
  f.store.insertDelivery({
    originSessionId: origin, host: 'dsh', sessionId: 'owner-session', hostFingerprint: 'fixture',
    messageId: `fixture-head-${status}`, text: 'head', createdAt: now, updatedAt: now, attempts: 1, status,
    ...(options.nextAttemptAt ? { nextAttemptAt: options.nextAttemptAt } : {}),
  });
}

// =================================================================================================
// 1. §6.5 — `GET /workbench/todos` and `GET /workbench/todos/:todoId`
// =================================================================================================

test('§6.5: GET /workbench/todos scopes, filters, paginates and exposes no goal body', async t => {
  const f = await fixture(t);
  await seedTodo(f, 'todo-a1');
  await seedTodo(f, 'todo-a2');
  await seedTodo(f, 'todo-a3');
  await seedTodo(f, 'todo-b1', {}, OTHER);

  assert.equal((await fetch(`${f.base}/workbench/todos`)).status, 401, 'no bearer token, no read');
  assert.equal((await f.request('/workbench/todos', { method: 'POST' })).status, 405);

  const all = await (await f.request('/workbench/todos')).json() as {
    total: number; items: { originSessionId: string }[]; boardRevision: number; counts: Record<string, number>;
  };
  assert.equal(all.total, 4, 'an unscoped read still respects the (unconfigured) allow-list');

  const scoped = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as typeof all;
  assert.equal(scoped.total, 3);
  assert.equal(scoped.items.every(item => item.originSessionId === ORIGIN), true);
  assert.equal(scoped.counts.active, 3);
  assert.ok(scoped.boardRevision >= 3);

  // The lifecycle filter narrows the page but NOT the counts (a UI needs "3 active" while showing one).
  const actives = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&lifecycle=active`)).json() as typeof all;
  assert.equal(actives.total, 3);
  assert.equal(actives.counts.active, 3);
  const terminals = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&lifecycle=terminal`)).json() as typeof all;
  assert.equal(terminals.total, 0);
  assert.equal(terminals.counts.active, 3, 'counts describe the scoped set, not the filtered page');

  const page = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&limit=2&offset=2`)).json() as typeof all;
  assert.equal(page.total, 3);
  assert.equal(page.items.length, 1);

  // An unauthorized or unknown origin is an EMPTY page, never a fallback to everything.
  const hidden = await (await f.request('/workbench/todos?originSessionId=coach-z')).json() as typeof all;
  assert.equal(hidden.total, 0);
  assert.deepEqual(hidden.items, []);
  assert.equal(hidden.boardRevision, 0);

  // Strict query: an unknown key, a bogus lifecycle and an out-of-range limit are all 400.
  assert.equal((await f.request('/workbench/todos?originSession=x')).status, 400);
  assert.equal((await f.request('/workbench/todos?lifecycle=bogus')).status, 400);
  assert.equal((await f.request('/workbench/todos?limit=0')).status, 400);
  assert.equal((await f.request('/workbench/todos?limit=201')).status, 400);
  assert.equal((await f.request('/workbench/todos?originSessionId=')).status, 400);

  // A27 for the read path: the row names a redacted preview, never the stored goal or its secrets.
  const row = scoped.items[0] as unknown as Record<string, unknown>;
  assert.equal(Object.hasOwn(row, 'goal'), false, 'the full goal is never projected');
  assert.equal(Object.hasOwn(row, 'acceptance'), false, 'acceptance criteria are never projected');
  assert.equal(Object.hasOwn(row, 'prompt'), false);
  const serialized = JSON.stringify(scoped);
  for (const leak of ['{{SECRET_2yaa7b54}}', '/Users/scott/private', 'private-prompt-must-not-leak']) {
    assert.equal(serialized.includes(leak), false, `the projection leaked ${leak}`);
  }
  // The preview is a CLIPPED, redacted hint of the goal — it may keep ordinary words, never the body.
  assert.notEqual(row.goalPreview, SECRET_GOAL);
  assert.equal(String(row.goalPreview).length <= 240, true);
});

test('§6.5: GET /workbench/todos/:todoId answers 404 for hidden, foreign and absent ids alike', async t => {
  const f = await fixture(t);
  await seedTodo(f, 'todo-a1');
  const bound = bindJob(f, 'todo-a1');
  setJobStatus(f, bound, 'completed');

  const detail = await (await f.request(`/workbench/todos/todo-a1?originSessionId=${ORIGIN}`)).json() as {
    todoId: string; lifecycle: string; readiness: string; boardRevision: number;
    jobs: { jobId: string; executionStatus?: string; steps: unknown[]; taskHref: string }[];
  };
  assert.equal(detail.todoId, 'todo-a1');
  assert.equal(detail.jobs.length, 1);
  assert.equal(detail.jobs[0]!.jobId, bound.jobId);
  assert.equal(detail.jobs[0]!.executionStatus, 'completed');
  assert.deepEqual(detail.jobs[0]!.steps, [], 'a legacy job has no steps and none are invented');
  assert.equal(detail.jobs[0]!.taskHref, `#acp/tasks/${encodeURIComponent(bound.jobId)}`);
  assert.equal(detail.readiness, 'awaiting_acceptance');
  assert.equal(detail.lifecycle, 'active');

  // A todo that belongs to another origin, an id that never existed and a hidden origin are ONE answer.
  assert.equal((await f.request(`/workbench/todos/todo-a1?originSessionId=${OTHER}`)).status, 404);
  assert.equal((await f.request('/workbench/todos/todo-missing')).status, 404);
  assert.equal((await f.request('/workbench/todos/todo-a1?originSessionId=coach-z')).status, 404);
  assert.equal((await f.request('/workbench/todos/todo-a1?nope=1')).status, 400, 'strict query, not a route fallback');
  assert.equal((await f.request('/workbench/todos/todo-a1', { method: 'POST' })).status, 405);
  // Nothing about the hidden todo is echoed back.
  const missing = JSON.stringify(await (await f.request('/workbench/todos/todo-a1?originSessionId=coach-z')).json());
  assert.equal(missing.includes('待办'), false);
});

test('A30: allowedOrigins: [] hides every Todo from BOTH routes instead of meaning "no restriction"', async t => {
  const f = await fixture(t, { allowedOrigins: [] });
  await seedTodo(f, 'todo-a1');
  await seedTodo(f, 'todo-b1', {}, OTHER);

  const list = await (await f.request('/workbench/todos')).json() as { total: number; items: unknown[] };
  assert.equal(list.total, 0);
  assert.deepEqual(list.items, []);
  const scoped = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as { total: number };
  assert.equal(scoped.total, 0);
  assert.equal((await f.request('/workbench/todos/todo-a1')).status, 404);
  assert.equal((await f.request(`/workbench/todos/todo-a1?originSessionId=${ORIGIN}`)).status, 404);
});

test('§6.5: a configured allow-list exposes exactly its origins and nothing else', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  await seedTodo(f, 'todo-a1');
  await seedTodo(f, 'todo-b1', {}, OTHER);

  const list = await (await f.request('/workbench/todos')).json() as { total: number; items: { originSessionId: string }[] };
  assert.equal(list.total, 1);
  assert.equal(list.items[0]!.originSessionId, ORIGIN);
  const otherScoped = await (await f.request(`/workbench/todos?originSessionId=${OTHER}`)).json() as { total: number };
  assert.equal(otherScoped.total, 0);
  assert.equal((await f.request('/workbench/todos/todo-b1')).status, 404);
});

// =================================================================================================
// 2. §6.5/A30/A31 — SSE `todo_updated`
// =================================================================================================

test('A30: SSE publishes todo_updated for an allowed board and never widens a hidden origin', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  const stream = await openEvents(f.base, `?originSessionId=${ORIGIN}&includeSnapshot=0`);
  assert.equal(stream.status, 200);

  await seedTodo(f, 'todo-a1');
  const frame = await stream.waitForEvent('todo_updated');
  assert.equal(frame.data.originSessionId, ORIGIN);
  assert.equal(frame.data.todoId, 'todo-a1');
  assert.equal(frame.data.lifecycle, 'active');
  assert.equal(frame.data.readiness, 'dispatchable');
  assert.equal(typeof frame.data.boardRevision, 'number');
  assert.deepEqual(frame.data.counts, { active: 1, parked_waiting: 0, blocked_human: 0, terminal: 0 });
  // The frame is ids and counts only: no goal body, no prompt, no credential, and no fake task id.
  const serialized = JSON.stringify(stream.frames);
  for (const leak of ['TODO_SECRET_MARKER', '{{SECRET_2yaa7b54}}', '/Users/scott/private', 'private-prompt-must-not-leak', '"goal"', '"prompt"']) {
    assert.equal(serialized.includes(leak), false, `the SSE payload leaked ${leak}`);
  }
  assert.equal(frame.data.jobId, undefined, 'a plan-only board has no bound job to name');

  // A hidden origin's write publishes NOTHING (an allowed ancestor never widens the whitelist).
  const before = stream.frames.filter(entry => entry.event === 'todo_updated').length;
  await seedTodo(f, 'todo-b1', {}, OTHER);
  await new Promise(done => setTimeout(done, 150));
  assert.equal(stream.frames.filter(entry => entry.event === 'todo_updated').length, before,
    'a hidden origin must never produce a Todo frame');
  stream.close();

  // A hidden origin's own subscription also sees nothing.
  const hiddenStream = await openEvents(f.base, `?originSessionId=${OTHER}&includeSnapshot=0`);
  await seedTodo(f, 'todo-b2', {}, OTHER);
  await new Promise(done => setTimeout(done, 150));
  assert.equal(hiddenStream.frames.filter(entry => entry.event === 'todo_updated').length, 0);
  hiddenStream.close();
});

test('A30: allowedOrigins: [] publishes no Todo frame at all', async t => {
  const f = await fixture(t, { allowedOrigins: [] });
  const stream = await openEvents(f.base, '?includeSnapshot=0');
  await seedTodo(f, 'todo-a1');
  await new Promise(done => setTimeout(done, 150));
  assert.equal(stream.frames.filter(entry => entry.event === 'todo_updated').length, 0);
  // The ring buffer stays empty for this frame name too, so a later resubscribe cannot replay it.
  assert.equal(f.gateway.workbenchEvents.snapshotBuffer().filter((event: { name: string }) => event.name === 'todo_updated').length, 0);
  stream.close();
});

test('A31: the bounded ring buffer and the resync decision are unchanged by the new event name', () => {
  const hub = new WorkbenchEventHub({ bufferSize: 2, heartbeatMs: 60_000 });
  try {
    for (let index = 0; index < 4; index += 1) {
      hub.publish({ name: 'todo_updated', jobId: asyncTodoBoardJobId(ORIGIN), originSessionId: ORIGIN, data: { boardRevision: index } });
    }
    assert.equal(hub.snapshotBuffer().length, 2, 'the ring buffer keeps exactly its budget');
    assert.equal(hub.snapshotBuffer()[0]!.data.boardRevision, 2);
    assert.equal(hub.cursorExpired(1), true, 'a cursor older than the oldest kept frame expired');
    assert.equal(hub.cursorExpired(3), false);
  } finally {
    hub.close();
  }
});

test('§6.5: ledger.events() marks board events kind=todo and keeps real-job queries job-scoped', async t => {
  const f = await fixture(t);
  await seedTodo(f, 'todo-a1');
  const bound = bindJob(f, 'todo-a1');

  const boardId = asyncTodoBoardJobId(ORIGIN);
  const originScoped = f.ledger.events(ORIGIN);
  const boardEvents = originScoped.filter(event => event.jobId === boardId);
  assert.ok(boardEvents.length >= 2, 'the board audit trail is part of the origin-scoped read');
  assert.equal(boardEvents.every(event => event.kind === 'todo'), true, 'every board event is marked kind=todo');
  assert.equal(originScoped.filter(event => event.jobId === bound.jobId).every(event => event.kind === undefined), true,
    'a real job event is never marked as a board event');
  assert.equal(f.ledger.events(ORIGIN, boardId).every(event => event.kind === 'todo'), true);

  // A query naming a REAL job answers only that job's events — the pseudo id never leaks into it.
  const jobScoped = f.ledger.events(ORIGIN, bound.jobId);
  assert.ok(jobScoped.length >= 1);
  assert.equal(jobScoped.every(event => event.jobId === bound.jobId && event.kind === undefined), true);
});

// =================================================================================================
// 3. §4.4 — the Watchdog's preconditions, nudges and durability
// =================================================================================================

test('§4.4: ownerQueueHeadState covers all four suppress states (A24)', () => {
  // The method only reads one row list, so a prototype host with a stub store exercises it exactly.
  const headState = (rows: { status: string; nextAttemptAt?: string; processedAt?: string }[], nowMs = 1_000) => {
    const delivery = Object.create(SessionDelivery.prototype) as SessionDelivery;
    (delivery as unknown as { store: unknown }).store = { listDeliveriesByOrigin: () => rows };
    return delivery.ownerQueueHeadState(ORIGIN, nowMs);
  };
  assert.deepEqual(headState([]), { blocked: false }, 'an empty FIFO is pushable');
  assert.deepEqual(headState([{ status: 'pending' }]), { blocked: false, status: 'pending' }, 'a pending head is pushable');
  assert.equal(headState([{ status: 'dispatching' }]).reason, 'dispatching');
  assert.equal(headState([{ status: 'unknown' }]).reason, 'unknown');
  assert.equal(headState([{ status: 'rejected' }]).reason, 'rejected');
  assert.equal(headState([{ status: 'retrying', nextAttemptAt: new Date(2_000).toISOString() }], 1_000).reason, 'retrying',
    'an UNDUE retry head suppresses');
  assert.equal(headState([{ status: 'retrying', nextAttemptAt: new Date(1_000).toISOString() }], 2_000).blocked, false,
    'a DUE retry head is pushable');
  // History never blocks: an accepted or already-processed row is not a queue head at all.
  assert.deepEqual(headState([{ status: 'accepted', processedAt: new Date(1).toISOString() }, { status: 'pending' }]),
    { blocked: false, status: 'pending' });
  assert.deepEqual(headState([{ status: 'accepted' }, { status: 'accepted', processedAt: new Date(1).toISOString() }]), { blocked: false });
});

test('A23: a RUNNING bound job suppresses the nudge; a completed-but-unaccepted one does not', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-run');
  const bound = bindJob(f, 'todo-run');
  setJobStatus(f, bound, 'working');

  // Jump far past the grace window so ONLY the "something is running" rule can be the reason.
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'a working Job must never be nudged (A23)');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 0, 'and the counter must not move either');

  setJobStatus(f, bound, 'completed');
  f.clock.value = Date.now() + GRACE * 20;
  await f.reconcile();
  const nudges = asyncTodoDeliveries(f);
  assert.equal(nudges.length, 1, 'a completed-but-not-accepted Job is NOT "running" (A23)');
  assert.equal((nudges[0] as unknown as { mode?: string }).mode, 'queue', 'a nudge waits in the FIFO; it never preempts a host turn');
});

test('A24: dispatching / undue retrying / unknown / rejected FIFO heads each suppress the nudge', async t => {
  for (const status of ['dispatching', 'unknown', 'rejected'] as const) {
    const scenario = await fixture(t);
    await bindOwner(scenario);
    await seedTodo(scenario, 'todo-idle');
    armOwnerHead(scenario, status);
    scenario.clock.value = Date.now() + GRACE * 10;
    await scenario.reconcile();
    assert.equal(asyncTodoDeliveries(scenario).length, 0, `a ${status} head must suppress the nudge`);
  }
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-idle');
  armOwnerHead(f, 'retrying', { nextAttemptAt: new Date(f.clock.value + GRACE * 30).toISOString() });
  f.clock.value += GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'an UNDUE retry head must suppress the nudge');
});

test('A24/A26: the same slot with different bytes opens the epoch breaker, and no further nudge is sent', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-idle');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1);

  const board = f.board()!;
  const epoch = board.watchdog.epoch;
  assert.deepEqual(Object.keys(board.watchdog.nudgeSlots), [asyncTodoNudgeSlotKey(epoch, 1)]);
  // Reusing the exact slot with DIFFERENT bytes is the conflict §4.4/A24 describes.
  const conflict = f.ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 1, boardRevision: board.boardRevision, generatedAt: new Date(f.clock.value).toISOString(),
    textSha256: 'a'.repeat(64), signature: 'other-signature', messageId: 'async-todo:other',
  });
  assert.equal(conflict.outcome, 'conflict');
  assert.equal(conflict.circuitOpen, true);
  assert.equal(f.board()!.watchdog.circuitOpen, true);

  // With the breaker open, even a long silence produces nothing.
  f.clock.value = Date.now() + GRACE * 30;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'an open breaker is not retried every tick');

  // A REAL business fact opens the next epoch, which clears the breaker and the counter together.
  await seedTodo(f, 'todo-new');
  const advanced = f.board()!;
  assert.equal(advanced.watchdog.circuitOpen, false);
  assert.equal(advanced.watchdog.nudgesInEpoch, 0);
  assert.deepEqual(advanced.watchdog.nudgeSlots, {});
  assert.ok(advanced.watchdog.epoch > epoch);
  f.clock.value = Date.now() + GRACE * 40;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 2, 'a new epoch may nudge again');
});

test('A25/A26: an idle origin gets ONE queue nudge with a Snapshot, deterministic id and persisted slot', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-idle');
  const quietAnchor = f.board()!.updatedAt;

  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  const nudges = asyncTodoDeliveries(f) as unknown as { messageId: string; mode?: string }[];
  assert.equal(nudges.length, 1, 'exactly one aggregated nudge for the origin');
  const nudge = nudges[0]!;
  await eventually(() => deliveredBodies(f).some(body => body.includes('Async Todo 轻推')), 'the nudge body');
  const body = deliveredBodies(f).find(text => text.includes('Async Todo 轻推'))!;
  assert.match(body, /Async Todo Snapshot/);
  assert.match(body, /todo-idle/);
  assert.match(body, /不会自动派单/, 'the nudge never claims to have dispatched anything');
  assert.equal(body.includes('{{SECRET_2yaa7b54}}'), false, 'the Snapshot is redacted');
  assert.equal(body.includes('/Users/scott/private'), false, 'and absolute paths are erased');

  const board = f.board()!;
  const epoch = board.watchdog.epoch;
  assert.equal(board.watchdog.nudgesInEpoch, 1);
  assert.equal(board.watchdog.circuitOpen, false);
  assert.equal(board.updatedAt, quietAnchor, 'a nudge MUST NOT move the quiet clock (it would silence itself)');
  assert.ok(board.watchdog.lastNudgeAt);
  assert.ok(board.watchdog.quietSince);
  // §4.4: the message id is derived from stable facts, not from a random UUID.
  const expected = asyncTodoNudgeMessageId(f.ledger.sourceId, ORIGIN, epoch, board.watchdog.lastSignature!, 1);
  assert.equal(nudge.messageId, expected);
  assert.equal(nudge.mode, 'queue');

  // A26 across a restart: a fresh ledger instance reads the SAME persisted bytes back. `flush()` is the
  // gateway's own durable barrier, so this reads the file a restarted process would read.
  f.gateway.flush();
  const persisted = JSON.parse(readFileSync(join(f.stateDirectory, 'gateway.json'), 'utf8')) as { ledger: LedgerState };
  const restarted = new JobLedger(persisted.ledger, () => {});
  const restored = restarted.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(restored.watchdog.epoch, board.watchdog.epoch);
  assert.equal(restored.watchdog.nudgesInEpoch, board.watchdog.nudgesInEpoch, 'maxNudges is never reset by a restart');
  assert.deepEqual(restored.watchdog.nudgeSlots, board.watchdog.nudgeSlots);
  assert.equal(restored.watchdog.lastSignature, board.watchdog.lastSignature);

  // No second nudge inside the grace window. The default budget is ONE nudge (maxNudges=1), and the
  // persisted per-task dedupe key keeps the same task state silent across all later windows.
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'the same quiet window is not nudged twice');
  for (let round = 0; round < 4; round += 1) {
    f.clock.value += GRACE * 10;
    await f.reconcile();
  }
  assert.equal(asyncTodoDeliveries(f).length, 1, 'maxNudges (1 by default) allows only one reminder');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 1);
});

test('§4.4: a nudge publishes no SSE todo_updated frame (no self-generated board noise)', async t => {
  const f = await fixture(t);
  const stream = await openEvents(f.base, '?includeSnapshot=0');
  await bindOwner(f);
  await seedTodo(f, 'todo-idle');
  await stream.waitForEvent('todo_updated'); // the board write itself
  const before = stream.frames.filter(frame => frame.event === 'todo_updated').length;

  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'the nudge really was queued');
  await new Promise(done => setTimeout(done, 150));
  assert.equal(stream.frames.filter(frame => frame.event === 'todo_updated').length, before,
    'a Watchdog write-back must never look like a board change');
  stream.close();
});

test('§4.4: nudgeWhenIdle=false and maxNudges=0 opt an origin out entirely', async t => {
  const quiet = await fixture(t);
  await bindOwner(quiet);
  await seedTodo(quiet, 'todo-quiet', { wakePolicy: { nudgeWhenIdle: false } });
  quiet.clock.value = Date.now() + GRACE * 10;
  await quiet.reconcile();
  assert.equal(asyncTodoDeliveries(quiet).length, 0);

  const capped = await fixture(t);
  await bindOwner(capped);
  await seedTodo(capped, 'todo-capped', { wakePolicy: { maxNudges: 0 } });
  capped.clock.value = Date.now() + GRACE * 10;
  await capped.reconcile();
  assert.equal(asyncTodoDeliveries(capped).length, 0);
});

test('§4.4: a pending process request suppresses the nudge', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-waiting');
  const bound = bindJob(f, 'todo-waiting');
  setJobStatus(f, bound, 'working');
  await f.gateway.openProcessRequest(bound.jobId, {
    jobId: bound.jobId, attemptId: bound.attemptId, sessionId: 'owner-session', kind: 'question',
    questions: [{ id: 'q1', question: '继续吗？' }],
  });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'a pending human question is never "idle"');
});

// =================================================================================================
// 4. §4.2/A26 — `on_wave_all` settlement
// =================================================================================================

test('A26: an on_wave_all wave settles once for its whole terminal set — failed/canceled/unknown included', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  for (const todoId of ['todo-w1', 'todo-w2', 'todo-w3']) {
    await seedTodo(f, todoId, { waveId: 'wave-1', wakePolicy: { scope: 'on_wave_all' } });
  }
  const jobs = new Map(['todo-w1', 'todo-w2', 'todo-w3'].map(todoId => [todoId, bindJob(f, todoId)]));

  // Members freeze the wave at dispatch time.
  for (const todoId of ['todo-w1', 'todo-w2', 'todo-w3']) {
    assert.equal(f.board()!.items[todoId]!.waveKey, 'wave:wave-1');
  }

  setJobStatus(f, jobs.get('todo-w1')!, 'completed');
  setJobStatus(f, jobs.get('todo-w2')!, 'failed');
  setJobStatus(f, jobs.get('todo-w3')!, 'canceled');
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'the wave settles exactly once');
  const waveWakeAt = f.board()!.watchdog.lastOwnerWakeAt;
  assert.ok(waveWakeAt, 'S4: the wave-settlement wake is an owner wake and records lastOwnerWakeAt');
  await eventually(() => deliveredBodies(f).some(body => body.includes('波次结算')), 'the wave wake body');
  const wake = deliveredBodies(f).find(body => body.includes('波次结算'))!;
  for (const word of ['completed', 'failed', 'canceled']) assert.ok(wake.includes(word), `the wake names ${word}`);
  assert.equal(Object.keys(f.board()!.waveSettlements ?? {}).length, 1, 'the dedupe key is persisted');

  // Replaying the same terminal set must not wake again (nor re-stamp the owner wake anchor).
  // Move the clock first so a re-stamp would be distinguishable (still below quietGraceMs, so no nudge).
  f.clock.value += 1_000;
  await f.reconcile();
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1);
  assert.equal(f.board()!.watchdog.lastOwnerWakeAt, waveWakeAt, 'a settlement replay does not re-record the owner wake');

  // A NEW member joining the same wave produces a NEW terminal set, hence exactly one new wake.
  await seedTodo(f, 'todo-w4', { waveId: 'wave-1', wakePolicy: { scope: 'on_wave_all' } });
  setJobStatus(f, bindJob(f, 'todo-w4'), 'unknown');
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 2, 'a changed terminal set is a genuinely new fact');
  assert.equal(Object.keys(f.board()!.waveSettlements ?? {}).length, 2);
});

test('A26: a wave with a running member stays silent; failed and unknown members settle it', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-d1', { wakePolicy: { scope: 'on_wave_all' } });
  await seedTodo(f, 'todo-d2', { wakePolicy: { scope: 'on_wave_all' } });
  // No `waveId`: the wave is the normalized sorted `dependsOn` LAYER, i.e. both empty-dependency items.
  const first = bindJob(f, 'todo-d1');
  const second = bindJob(f, 'todo-d2');
  assert.equal(f.board()!.items['todo-d1']!.waveKey, 'depends:');
  assert.equal(f.board()!.items['todo-d2']!.waveKey, 'depends:');

  setJobStatus(f, first, 'completed');
  setJobStatus(f, second, 'working');
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'a running member keeps the wave open');

  // An `unknown` member is TERMINAL for the wave: silence here is the bug §4.2 forbids.
  setJobStatus(f, second, 'unknown');
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'completed + unknown settles the wave');
  await eventually(() => deliveredBodies(f).some(body => body.includes('波次结算')), 'the wave wake body');
});

test('A26: settlement state is per origin, so two origins settle independently', async t => {
  const f = await fixture(t);
  await bindOwner(f, ORIGIN);
  await bindOwner(f, OTHER, 'other-session');
  for (const origin of [ORIGIN, OTHER]) {
    await seedTodo(f, `${origin}-w`, { waveId: 'shared-wave', wakePolicy: { scope: 'on_wave_all' } }, origin);
    setJobStatus(f, bindJob(f, `${origin}-w`, origin), 'completed');
  }
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f, ORIGIN).length, 1);
  assert.equal(asyncTodoDeliveries(f, OTHER).length, 1);
});

// =================================================================================================
// 5. A36 — the new surface adds no public method; /manifest keeps the 257,960 byte baseline
// =================================================================================================

test('A36: PR-D adds no public method; /manifest stays exactly 257,960 bytes', async t => {
  const f = await fixture(t);
  const raw = await (await fetch(`${f.base}/manifest`)).text();
  const bytes = Buffer.byteLength(raw, 'utf8');
  assert.equal(bytes, 257_960, 'manifest baseline is 257960 after ticket_proposal_decide');
  assert.ok(bytes <= 257_964);
  assert.equal(raw.includes('async_todo'), false);
  assert.equal(raw.includes('workbench/todos'), false);
});

// =================================================================================================
// 6. PR-D Round 2 CR — live lifecycle projection, crash-window replay, cold archive, epoch arming
// =================================================================================================

/**
 * Drive one VERTICAL queue job of one `advancePolicy:'person'` todo to "every step passed, nobody has
 * written the whole-contract acceptance yet" — the A43 window. A person approves the single step, which
 * finalizes the aggregate delivery and folds the job to `completed` while
 * `queueDelivery.businessAcceptanceRecorded` stays `false`.
 */
function seedPersonQueueWindow(f: Fixture, todoId: string): { jobId: string; stepId: string } {
  const stepId = `qstep-${todoId}`;
  const input = todoItemInputSchema.parse({ todoId, title: `队列 ${todoId}`, goal: SECRET_GOAL, advancePolicy: 'person' });
  const prepared = f.ledger.prepare({
    originSessionId: ORIGIN, title: `queue ${todoId}`,
    targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'queue' },
    stepDefinitions: [{ stepId, title: '队列第一步', asyncTodoId: todoId, gates: { humanGate: true } }],
    asyncTodoQueue: { contracts: [{ input, stepId }] },
  });
  f.ledger.transitionJobStep(ORIGIN, prepared.job.jobId, stepId, {
    type: 'submit', resultRevision: 'r1', resultDigest: 'a'.repeat(64),
    frozenArtifacts: [{ path: 'out.md', digest: 'b'.repeat(64) }],
  });
  f.ledger.transitionJobStep(ORIGIN, prepared.job.jobId, stepId, {
    type: 'approve', decidedBy: { kind: 'person', id: 'local-owner' }, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
  });
  return { jobId: prepared.job.jobId, stepId };
}

const todoRow = async (f: Fixture, todoId: string, origin = ORIGIN) =>
  (await f.request(`/workbench/todos/${todoId}?originSessionId=${origin}`)).json() as
  Promise<{ lifecycle: string; readiness: string; jobs: { jobId: string; executionStatus?: string }[] }>;

test('M1: a person-gated todo whose Job finished is blocked_human — not nudged, and the page is told', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-person', { advancePolicy: 'person' });
  const bound = bindJob(f, 'todo-person');
  // Accept the backend run in `working`, then finish it through `observe` — NO board write in between.
  // The stream is opened AFTER `working`, so the frame asserted below is the one this transition emits.
  setJobStatus(f, bound, 'working');
  const stream = await openEvents(f.base, `?originSessionId=${ORIGIN}&includeSnapshot=0`);
  setJobStatus(f, bound, 'completed');

  // 1) The REST read re-projects the lifecycle from live facts: a person gate beats "awaiting acceptance".
  const row = await todoRow(f, 'todo-person');
  assert.equal(row.lifecycle, 'blocked_human', 'a person gate must never read as a plain awaiting_acceptance');
  assert.equal(row.readiness, 'human');

  // 2) SSE: the Job's own progress publishes a compact todo_updated for its origin.
  const frame = await stream.waitForEvent('todo_updated');
  assert.equal(frame.data.originSessionId, ORIGIN);
  assert.equal(frame.data.todoId, 'todo-person');
  assert.equal(frame.data.lifecycle, 'blocked_human');
  assert.equal(frame.data.readiness, 'human');
  stream.close();

  // 3) Watchdog: a human-gated todo is a §4.4 "pending human item", so the origin is never nudged.
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'a wait-for-person is not an idle nudge candidate');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 0);
});

test('M1: a running / input-blocked Job is never reported dispatchable', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-run2');
  const bound = bindJob(f, 'todo-run2');
  setJobStatus(f, bound, 'working');
  const running = await todoRow(f, 'todo-run2');
  assert.notEqual(running.readiness, 'dispatchable', 'a running Job owns this todo');
  assert.equal(running.readiness, 'in_progress');
  assert.equal(running.lifecycle, 'active');

  // `input_required` means the host waits on the person/input: a human gate, not "ready to dispatch".
  f.ledger.observe(bound.attemptId, { executionStatus: 'input_required' });
  const blocked = await todoRow(f, 'todo-run2');
  assert.notEqual(blocked.readiness, 'dispatchable');
  assert.equal(blocked.readiness, 'waiting_input');
  assert.equal(blocked.lifecycle, 'blocked_human');

  // And the Watchdog agrees: a blocked-human origin is suppressed even when nothing is "running".
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0);
});

test('M1 (A43): a queue that passed every step but awaits the person is blocked_human and never nudged', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  const { jobId } = seedPersonQueueWindow(f, 'todo-q43');
  const view = f.ledger.getAsyncTodo(ORIGIN, 'todo-q43')!;
  assert.equal(view.jobs[0]!.jobId, jobId);
  assert.equal(f.ledger.readonlyState().jobs[jobId]!.executionStatus, 'completed', 'every step passed and folded');

  const row = await todoRow(f, 'todo-q43');
  assert.equal(row.lifecycle, 'blocked_human', 'the A43 window waits on the person, not on the coach');
  assert.equal(row.readiness, 'human');

  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'the A43 window must never be nudged');
});

test('S1: a claimed-but-undelivered nudge slot is re-sent with its frozen bytes, not burnt', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  // `maxNudges = 1` is the boundary the CR names: the budget is ALREADY spent by the claim, so a replay
  // that ran after the budget check would lose this wake forever.
  await seedTodo(f, 'todo-crash', { wakePolicy: { maxNudges: 1 } });
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  const first = asyncTodoDeliveries(f) as unknown as { messageId: string }[];
  assert.equal(first.length, 1);
  const claimed = first[0]!;
  const epoch = f.board()!.watchdog.epoch;
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 1);

  // Simulate the crash window: the slot is on disk but the message never reached the host queue.
  assert.equal(f.store.deleteDelivery(ORIGIN, claimed.messageId), true);
  assert.equal(asyncTodoDeliveries(f).length, 0);

  // The next pass must heal THAT slot (same id, same frozen bytes) instead of spending slot 2.
  f.clock.value += GRACE * 10;
  await f.reconcile();
  const healed = asyncTodoDeliveries(f) as unknown as { messageId: string }[];
  assert.equal(healed.length, 1, 'the lost nudge is re-sent');
  assert.equal(healed[0]!.messageId, claimed.messageId, 'replayed under the SAME deterministic id');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 1, 'healing must not burn a second nudge slot');
  assert.equal(f.board()!.watchdog.epoch, epoch);
  await eventually(() => deliveredBodies(f).filter(body => body.includes('Async Todo 轻推')).length === 2,
    'the healed nudge really reached the host');
  const [before, after] = deliveredBodies(f).filter(body => body.includes('Async Todo 轻推'));
  assert.equal(after, before, 'the replay rebuilds byte-identical text from the frozen slot');
});

test('S2: a cold-archived wave member settles as completed, and rejected keeps its own dedupe label', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  for (const todoId of ['todo-cold1', 'todo-cold2']) {
    await seedTodo(f, todoId, { waveId: 'cold-wave', wakePolicy: { scope: 'on_wave_all' } });
  }
  const jobs = new Map(['todo-cold1', 'todo-cold2'].map(todoId => [todoId, bindJob(f, todoId)]));
  setJobStatus(f, jobs.get('todo-cold1')!, 'completed');
  setJobStatus(f, jobs.get('todo-cold2')!, 'completed');

  // Propagate both terminal Jobs to the cold archive, then drop them from hot state.
  const plan = f.ledger.planColdArchive(new Date(Date.now() + 3_600_000).toISOString());
  assert.equal(plan.jobIds.length, 2, 'both completed Jobs left the hot ledger');
  f.ledger.setArchivedLedgerSource(() => plan);
  f.ledger.commitColdArchive(plan.jobIds);

  await f.reconcile();
  const settlements = f.board()!.waveSettlements ?? {};
  const expected = todoWaveDedupeKey('wave:cold-wave', [...jobs.values()].map(job => ({ jobId: job.jobId, terminalStatus: 'completed' })));
  assert.equal(Object.hasOwn(settlements, expected), true,
    'an archived completed Job must settle as completed, never as unknown');
  await eventually(() => deliveredBodies(f).some(body => body.includes('completed')), 'the wave wake names completed');

  // `rejected` is terminal for the wave AND keeps its own label, so it can never reuse a `failed` digest.
  assert.equal(todoWaveTerminalStatus({ jobId: 'j', executionStatus: 'rejected' }), 'rejected');
  assert.equal(todoWaveTerminalStatus({ jobId: 'j', executionStatus: 'failed' }), 'failed');
  assert.notEqual(todoWaveDedupeKey('wave:x', [{ jobId: 'j', terminalStatus: 'rejected' }]),
    todoWaveDedupeKey('wave:x', [{ jobId: 'j', terminalStatus: 'failed' }]));

  const rejected = await fixture(t);
  await bindOwner(rejected);
  for (const todoId of ['todo-r1', 'todo-r2']) {
    await seedTodo(rejected, todoId, { waveId: 'rej-wave', wakePolicy: { scope: 'on_wave_all' } });
  }
  setJobStatus(rejected, bindJob(rejected, 'todo-r1'), 'completed');
  setJobStatus(rejected, bindJob(rejected, 'todo-r2'), 'rejected');
  await rejected.reconcile();
  assert.equal(asyncTodoDeliveries(rejected).length, 1, 'a rejected member still settles its wave');
  await eventually(() => deliveredBodies(rejected).some(body => body.includes('rejected')), 'the wake names rejected');
});

test('S3: a result-only change re-projects the lifecycle and re-arms the quiet epoch', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-result');
  const bound = bindJob(f, 'todo-result');
  setJobStatus(f, bound, 'completed');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1);
  // Open the breaker and spend the budget, then prove a RESULT change re-arms both.
  f.ledger.openAsyncTodoWatchdogCircuit(ORIGIN);
  assert.equal(f.board()!.watchdog.circuitOpen, true);
  const epochBefore = f.board()!.watchdog.epoch;

  // The status stays `completed`; only the result version/digest move.
  f.ledger.observe(bound.attemptId, {
    executionStatus: 'completed', resultSummary: '第二版结果', resultRevision: 'r2', resultDigest: 'c'.repeat(64),
  });
  const board = f.board()!;
  assert.ok(board.watchdog.epoch > epochBefore, 'a new result version opens a new quiet epoch');
  assert.equal(board.watchdog.nudgesInEpoch, 0);
  assert.equal(board.watchdog.circuitOpen, false);
  assert.deepEqual(board.watchdog.nudgeSlots, {});
  f.clock.value += GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 2, 'the re-armed epoch may nudge again');
});

test('P0: completion anchors quietGraceMs at quietSince — 0 at the instant, 1 after the full grace, result-only re-anchors', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-completion-anchor');
  const bound = bindJob(f, 'todo-completion-anchor');
  setJobStatus(f, bound, 'working');
  // Make board.updatedAt stale: the OLD gate (`now - board.updatedAt`) would nudge immediately after the
  // completion below. The completion must still wait a full quietGraceMs.
  const staleAt = new Date(Date.now() - GRACE * 3).toISOString();
  f.ledger.readonlyState().asyncTodos![ORIGIN]!.updatedAt = staleAt;

  setJobStatus(f, bound, 'completed');
  const completedBoard = f.board()!;
  assert.equal(completedBoard.updatedAt, staleAt, 'a Job completion does not move board.updatedAt');
  assert.ok(completedBoard.watchdog.quietSince, 'the completion anchors watchdog.quietSince');
  const completedAt = Date.parse(completedBoard.watchdog.quietSince!);
  assert.ok(completedAt > Date.parse(staleAt));

  f.clock.value = completedAt;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'P0: the completion instant must not nudge');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 0, 'and no nudge slot is claimed');

  f.clock.value = completedAt + GRACE - 1;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'one ms before the full grace is still quiet');

  f.clock.value = completedAt + GRACE;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'exactly one nudge when the full grace after completion elapses');

  // --- result-only change, on a fresh origin state so lastNudgeAt cannot mask the assertion. ---
  const g = await fixture(t);
  await bindOwner(g);
  await seedTodo(g, 'todo-result-anchor');
  const resultBound = bindJob(g, 'todo-result-anchor');
  setJobStatus(g, resultBound, 'working');
  g.ledger.readonlyState().asyncTodos![ORIGIN]!.updatedAt = new Date(Date.now() - GRACE * 3).toISOString();
  setJobStatus(g, resultBound, 'completed');
  const epochBefore = g.board()!.watchdog.epoch;
  const quietBefore = Date.parse(g.board()!.watchdog.quietSince!);
  // The execution status stays `completed`; ONLY the result revision/digest move.
  g.ledger.observe(resultBound.attemptId, {
    executionStatus: 'completed', resultSummary: '第二版结果', resultRevision: 'r2', resultDigest: 'c'.repeat(64),
  });
  const resultBoard = g.board()!;
  assert.ok(resultBoard.watchdog.epoch > epochBefore, 'a result-only change opens a new quiet epoch');
  const resetAt = Date.parse(resultBoard.watchdog.quietSince!);
  assert.ok(resetAt >= quietBefore, 'the result-only change re-anchors quietSince');

  g.clock.value = resetAt + 1;
  await g.reconcile();
  assert.equal(asyncTodoDeliveries(g).length, 0, 'a result-only change resets the wait instead of nudging instantly');
  g.clock.value = resetAt + GRACE - 1;
  await g.reconcile();
  assert.equal(asyncTodoDeliveries(g).length, 0, 'one ms before the re-anchored grace is still quiet');
  g.clock.value = resetAt + GRACE;
  await g.reconcile();
  assert.equal(asyncTodoDeliveries(g).length, 1, 'a new result version is nudged after its own full grace');
});

test('P1: a terminal owner notice records lastOwnerWakeAt and cools the idle nudge for a full quietGraceMs', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  const todoId = 'todo-owner-wake';
  const stepId = `qstep-${todoId}`;
  const input = todoItemInputSchema.parse({ todoId, title: 'owner wake queue', goal: SECRET_GOAL });
  const prepared = f.ledger.prepare({
    originSessionId: ORIGIN, title: 'queue owner wake',
    targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'queue' },
    stepDefinitions: [{ stepId, title: '队列第一步', asyncTodoId: todoId, gates: { humanGate: false } }],
    asyncTodoQueue: { contracts: [{ input, stepId }] },
  });
  f.ledger.transitionJobStep(ORIGIN, prepared.job.jobId, stepId, { type: 'submit', resultRevision: 'r1', resultDigest: 'a'.repeat(64) });
  // The queue driver closes its own initial executor attempt; the bare ledger harness must do the same
  // so the Watchdog's "no in-flight attempt" precondition holds (as it does in the real gateway run).
  for (const attempt of Object.values(f.ledger.readonlyState().attempts)) {
    if (attempt.jobId === prepared.job.jobId && attempt.submissionStatus === 'prepared') {
      f.ledger.knownNotSubmitted(attempt.attemptId, { executionStatus: 'canceled' });
    }
  }
  assert.equal(f.ledger.readonlyState().jobs[prepared.job.jobId]!.executionStatus, 'completed', 'the queue step passed → job completed');
  assert.deepEqual(f.ledger.readonlyState().jobs[prepared.job.jobId]!.inFlightAttemptIds, [], 'no in-flight attempt is left');
  assert.equal(f.board()!.watchdog.lastOwnerWakeAt, undefined, 'no owner wake before the terminal notice');
  assert.equal(todoSnapshotReadiness(f.board()!.items[todoId]!, f.board()!, f.ledger.asyncTodoFactsLookup(ORIGIN)), 'awaiting_acceptance');

  f.clock.value = Date.now();
  (f.gateway as any).emitStepJobTerminalNoticeIfReady(ORIGIN, prepared.job.jobId);
  const wakeAtRaw = f.board()!.watchdog.lastOwnerWakeAt;
  assert.ok(wakeAtRaw, 'the terminal owner notice records lastOwnerWakeAt');
  const wakeAt = Date.parse(wakeAtRaw!);

  f.clock.value = wakeAt + 1000;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'within quietGraceMs of the owner wake: no nudge');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 0);

  f.clock.value = wakeAt + GRACE - 1;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 0, 'one ms before the post-wake grace is still quiet');

  f.clock.value = wakeAt + GRACE;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'one nudge after a FULL quietGraceMs since the owner wake');
});

test('P1: the persisted per-task dedupe key blocks re-reminding the same task state across epoch resets', async t => {
  const f = await fixture(t);
  await bindOwner(f);
  await seedTodo(f, 'todo-once');
  f.clock.value = Date.now() + GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'first reminder');
  const first = f.board()!;
  assert.equal(first.watchdog.nudgesInEpoch, 1);
  const dedupe = first.watchdog.nudgeDedupe ?? {};
  const firstKey = Object.keys(dedupe)[0]!;
  assert.equal(firstKey, todoNudgeDedupeKey({ todoId: 'todo-once', readiness: 'dispatchable' }),
    'the persisted key is the (todoId, jobId, resultRevision, resultDigest, readiness) tuple');
  assert.equal(Object.keys(dedupe).length, 1);

  // Real activity opens a new epoch: budget/slots reset but the dedupe key must NOT.
  await seedTodo(f, 'todo-opted-out', { wakePolicy: { nudgeWhenIdle: false } });
  const afterActivity = f.board()!.watchdog;
  assert.ok(afterActivity.epoch > first.watchdog.epoch);
  assert.equal(afterActivity.nudgesInEpoch, 0);
  assert.deepEqual(afterActivity.nudgeSlots, {});
  assert.equal(Object.hasOwn(afterActivity.nudgeDedupe ?? {}, firstKey), true, 'dedupe survives the epoch reset');

  f.clock.value += GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'the same task state is NOT nudged again after the epoch reset');

  // A NEW task state (a new todo) is a genuinely new reminder; the nudge records ONLY its fresh key.
  await seedTodo(f, 'todo-fresh');
  f.clock.value += GRACE * 10;
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 2, 'a new task state earns a new reminder');
  const dedupeAfter = f.board()!.watchdog.nudgeDedupe ?? {};
  assert.equal(Object.keys(dedupeAfter).length, 2);
  assert.equal(Object.hasOwn(dedupeAfter, firstKey), true);
  assert.equal(Object.hasOwn(dedupeAfter, todoNudgeDedupeKey({ todoId: 'todo-fresh', readiness: 'dispatchable' })), true);

  // Persisted: a restarted ledger reads the same map back.
  f.gateway.flush();
  const persisted = JSON.parse(readFileSync(join(f.stateDirectory, 'gateway.json'), 'utf8')) as { ledger: LedgerState };
  const restarted = new JobLedger(persisted.ledger, () => {});
  assert.deepEqual(restarted.getAsyncTodoBoard(ORIGIN)!.watchdog.nudgeDedupe, dedupeAfter, 'per-task dedupe survives a restart');
});

test('A26/S3: SQLite preserves nudgeSlots, nudgesInEpoch and waveSettlements across a restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'prd-sqlite-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initialState: LedgerState = {
    version: 1, sourceId: 'source-prd-sqlite', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 1, acceptances: {},
  };
  const first = new SqliteGatewayStorage(directory);
  const ledger = new JobLedger(initialState, () => { /* in-memory observer */ }, first.ledgerBackend);
  ledger.upsertAsyncTodos(ORIGIN, [todoItemInputSchema.parse({ todoId: 'todo-s', title: 'S', goal: 'G' })]);
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  const epoch = board.watchdog.epoch;
  const claim = ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 1, boardRevision: board.boardRevision, generatedAt: new Date().toISOString(),
    textSha256: 'd'.repeat(64), signature: 'sig-sqlite', messageId: 'async-todo:sqlite-1',
    dedupeKeys: ['sqlite-dedupe-key'],
  });
  assert.equal(claim.outcome, 'recorded');
  ledger.settleAsyncTodoWave(ORIGIN, {
    waveKey: 'wave:sqlite', dedupeKey: 'wave:sqlite#digest', jobIds: ['job-1'],
    terminalStatuses: { 'job-1': 'completed' }, settledAt: new Date().toISOString(),
  });
  const expected = ledger.getAsyncTodoBoard(ORIGIN)!;
  first.close();

  const second = new SqliteGatewayStorage(directory);
  try {
    const loaded = second.loadHotState().ledger as LedgerState;
    const restored = loaded.asyncTodos![ORIGIN]!;
    assert.equal(restored.watchdog.epoch, expected.watchdog.epoch);
    assert.equal(restored.watchdog.nudgesInEpoch, expected.watchdog.nudgesInEpoch, 'maxNudges survives a restart');
    assert.deepEqual(restored.watchdog.nudgeSlots, expected.watchdog.nudgeSlots);
    assert.equal(restored.watchdog.nudgeSlots[`${epoch}:1`]!.messageId, 'async-todo:sqlite-1');
    assert.deepEqual(restored.watchdog.nudgeDedupe, expected.watchdog.nudgeDedupe, 'per-task nudge dedupe survives SQLite round trips');
    assert.equal(Object.hasOwn(restored.watchdog.nudgeDedupe ?? {}, 'sqlite-dedupe-key'), true);
    assert.deepEqual(restored.waveSettlements, expected.waveSettlements, 'settled waves survive a restart');
  } finally {
    second.close();
  }
});

test('GET /workbench/todos projects deterministic summary buckets (superseded excluded from denominator), waves, milestones and redaction', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  await seedTodo(f, 't-done', { title: '完成接口', waveId: 'w1' });
  await seedTodo(f, 't-run', { title: '实现树形 UI', waveId: 'w1' });
  await seedTodo(f, 't-human', { title: '人工确认发布', advancePolicy: 'person', gates: { humanGate: true }, waveId: 'w2', dependsOn: ['t-done'] });
  await seedTodo(f, 't-fail', { title: '失败任务 /Users/scott/private/key.pem', waveId: 'w2' });
  await seedTodo(f, 't-old', { title: '旧版计划', waveId: 'w1' });
  await seedTodo(f, 't-wait', { title: '等待依赖任务', dependsOn: ['t-run'] });
  await seedTodo(f, 't-other', { title: '隐藏来源任务' }, OTHER);

  const doneJob = bindJob(f, 't-done');
  setJobStatus(f, doneJob, 'completed');
  const runJob = bindJob(f, 't-run');
  setJobStatus(f, runJob, 'working');
  const humanJob = bindJob(f, 't-human');
  setJobStatus(f, humanJob, 'completed');
  const failJob = bindJob(f, 't-fail');
  setJobStatus(f, failJob, 'failed');

  const board = f.ledger.readonlyState().asyncTodos![ORIGIN]!;
  board.items['t-done']!.lifecycle = 'terminal';
  board.items['t-done']!.terminalReason = 'accepted';
  board.items['t-done']!.terminalAt = '2026-12-15T08:00:00.000Z';
  board.items['t-done']!.reviews.push({
    reviewId: 'rev-1', attemptId: doneJob.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
    reviewStatus: 'accepted', note: 'secret note /Users/scott/private/note.txt', recordedAt: '2026-12-15T08:00:00.000Z',
  });
  board.items['t-fail']!.lifecycle = 'terminal';
  board.items['t-fail']!.terminalReason = 'failed';
  board.items['t-fail']!.terminalAt = '2026-12-15T08:10:00.000Z';
  board.items['t-old']!.lifecycle = 'terminal';
  board.items['t-old']!.terminalReason = 'superseded';
  board.items['t-old']!.terminalAt = '2026-12-15T07:50:00.000Z';
  f.ledger.settleAsyncTodoWave(ORIGIN, {
    waveKey: 'wave:w1', dedupeKey: 'wave:w1#abcd', jobIds: [doneJob.jobId],
    terminalStatuses: { [doneJob.jobId]: 'completed' }, settledAt: '2026-12-15T08:05:00.000Z',
  });
  const epoch = f.board()!.watchdog.epoch;
  f.ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 1, boardRevision: f.board()!.boardRevision, generatedAt: '2026-12-15T08:11:00.000Z',
    textSha256: 'e'.repeat(64), signature: 'sig-sum', messageId: 'async-todo:sum-1',
  });
  f.ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 2, boardRevision: f.board()!.boardRevision, generatedAt: '2026-12-15T08:12:00.000Z',
    textSha256: 'f'.repeat(64), signature: 'sig-sum', messageId: 'async-todo:sum-2',
  });
  f.ledger.openAsyncTodoWatchdogCircuit(ORIGIN);

  // Even when filtered to lifecycle=active & limit=1, `summary` reflects the full authorized scoped set.
  const res = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&lifecycle=active&limit=1&offset=0`)).json() as {
    total: number;
    items: unknown[];
    summary: {
      total: number;
      effectiveTotal: number;
      completionPercent: number;
      buckets: Record<string, number>;
      waves: { key: string; kind: string; label: string; total: number; status: string }[];
      attentionItems: { todoId: string; readiness: string }[];
      inFlightItems: { todoId: string }[];
      milestones: { kind: string; title: string; at: string }[];
      watchdog: { nudgedOrigins: number; totalNudgesInEpoch: number; circuitOpenOrigins: string[]; lastNudgeAt?: string };
      visibleOrigins: string[];
    };
  };

  assert.equal(res.items.length, 1);
  assert.equal(res.summary.total, 6);
  assert.equal(res.summary.buckets.completed, 1);
  assert.equal(res.summary.buckets.in_progress, 1);
  assert.equal(res.summary.buckets.attention, 1);
  assert.equal(res.summary.buckets.failed, 1);
  assert.equal(res.summary.buckets.pending, 1);
  assert.equal(res.summary.buckets.superseded, 1);
  assert.equal(res.summary.effectiveTotal, 5, 'superseded is excluded from effectiveTotal denominator');
  assert.equal(res.summary.completionPercent, 20, '1 / 5 = 20%');
  assert.deepEqual(res.summary.visibleOrigins, [ORIGIN], 'hidden origins never leak into visibleOrigins');
  assert.equal(res.summary.attentionItems[0]!.todoId, 't-human', 'human attention ranks ahead of failed');
  assert.equal(res.summary.attentionItems.some(item => item.todoId === 't-fail'), true);
  assert.deepEqual(res.summary.inFlightItems.map(item => item.todoId), ['t-run']);
  assert.equal(res.summary.waves.some(w => w.kind === 'wave' && w.label === 'w1'), true);
  assert.equal(res.summary.waves.some(w => w.kind === 'wave' && w.label === 'w2'), true);
  assert.equal(res.summary.waves.some(w => w.kind === 'layer'), true);
  assert.equal(res.summary.milestones.some(m => m.kind === 'todo_accepted'), true);
  assert.equal(res.summary.milestones.some(m => m.kind === 'wave_settled' && m.title === 'w1'), true);
  assert.equal(res.summary.watchdog.nudgedOrigins, 1);
  assert.equal(res.summary.watchdog.totalNudgesInEpoch, 2);
  assert.deepEqual(res.summary.watchdog.circuitOpenOrigins, [ORIGIN]);

  // Verify redaction on summary (never leak private paths or review notes).
  const serialized = JSON.stringify(res.summary);
  assert.equal(serialized.includes('/Users/scott/private'), false);
  assert.equal(serialized.includes('secret note'), false);
  assert.equal(serialized.includes('隐藏来源任务'), false);
});

test('CR M1/S3: GET /workbench/todos originMeta strictly respects allowedOrigins, covers paginated visibleOrigins, and clips long titles', async t => {
  const sessionsDir = mkdtempSync(join(tmpdir(), 'prd-todo-sessions-'));
  t.after(() => { rmSync(sessionsDir, { recursive: true, force: true }); });
  const writeSession = (sessionId: string, title: string, cwd: string) => {
    const dir = join(sessionsDir, 'workspace-a', `session-${sessionId.replace(/^session-/, '')}`);
    mkdirSync(dir, { recursive: true });
    const base = Date.parse('2026-12-16T00:00:00.000Z');
    const journal = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: base, cwd, agentPreset: 'standard' }),
      JSON.stringify({ type: 'session/title', seq: 1, time: base + 1, data: { title } }),
    ].join('\n') + '\n';
    writeFileSync(join(dir, 'session.v4.jsonl'), journal, 'utf8');
  };

  const longTitle = '😀'.repeat(130);
  writeSession(ORIGIN, longTitle, '/tmp/alpha-project');
  writeSession(OTHER, 'Secret Hidden Session', '/tmp/secret-project');

  // 1. Allow-list only ORIGIN: probing OTHER via ?originSessionId=OTHER must NOT leak originMeta.
  const restricted = await fixture(t, { allowedOrigins: [ORIGIN], sessionsDir });
  await seedTodo(restricted, 'todo-a1', {}, ORIGIN);
  await seedTodo(restricted, 'todo-b1', {}, OTHER);

  const probeHidden = await (await restricted.request(`/workbench/todos?originSessionId=${OTHER}`)).json() as {
    total: number; items: unknown[]; originMeta?: Record<string, { sessionTitle?: string; workspaceLabel?: string }>;
  };
  assert.equal(probeHidden.total, 0);
  assert.deepEqual(probeHidden.items, []);
  assert.equal(probeHidden.originMeta, undefined, 'hidden origin query must never leak originMeta');

  const allowedOnly = await (await restricted.request('/workbench/todos')).json() as typeof probeHidden;
  assert.ok(allowedOnly.originMeta?.[ORIGIN], 'allowed origin receives metadata');
  assert.equal(allowedOnly.originMeta?.[OTHER], undefined, 'hidden origin never appears in originMeta');
  assert.equal(Array.from(allowedOnly.originMeta?.[ORIGIN]?.sessionTitle ?? '').length, 120, 'overlong emoji sessionTitle is clipped to 120 code points without splitting surrogates');
  assert.equal(/[\uD800-\uDFFF]/.test((allowedOnly.originMeta?.[ORIGIN]?.sessionTitle ?? '').replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, 'no lone surrogate after clipping');
  assert.ok(allowedOnly.originMeta?.[ORIGIN]?.sessionTitle?.endsWith('…'));

  // 2. Empty allow-list: even querying a seeded origin returns no originMeta.
  const emptyScope = await fixture(t, { allowedOrigins: [], sessionsDir });
  await seedTodo(emptyScope, 'todo-a1', {}, ORIGIN);
  const emptyRes = await (await emptyScope.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as typeof probeHidden;
  assert.equal(emptyRes.total, 0);
  assert.equal(emptyRes.originMeta, undefined, 'allowedOrigins: [] must never leak originMeta');

  // 3. Multi-origin pagination: limit=1 still populates originMeta for all summary.visibleOrigins.
  const bothAllowed = await fixture(t, { allowedOrigins: [ORIGIN, OTHER], sessionsDir });
  await seedTodo(bothAllowed, 'todo-a1', {}, ORIGIN);
  await seedTodo(bothAllowed, 'todo-b1', {}, OTHER);
  const paged = await (await bothAllowed.request('/workbench/todos?limit=1')).json() as typeof probeHidden & {
    summary: { visibleOrigins: string[] };
  };
  assert.equal(paged.items.length, 1);
  assert.deepEqual(paged.summary.visibleOrigins, [ORIGIN, OTHER]);
    assert.ok(paged.originMeta?.[ORIGIN]?.sessionTitle, 'page-1 origin has metadata');
    assert.equal(paged.originMeta?.[OTHER]?.sessionTitle, 'Secret Hidden Session', 'paginated-out visibleOrigin still has metadata');
});

// =================================================================================================
// 7. Trace projection — deterministic, read-only Task-chain statistics folded into GET /workbench/todos
// =================================================================================================

interface TraceStatsJson {
  attemptCount: number;
  retryCount: number;
  durationMs: number | null;
  gatePassed: number;
  gateTotal: number;
  latestJobId: string | null;
  latestTraceId: string | null;
}

interface TraceProjectionJson {
  activeChains: number;
  gatePassed: number;
  gateTotal: number;
  reworkCount: number;
  completedMedianDurationMs: number | null;
  remainingCriticalPathSteps: number;
  estimatedRemainingMs: { medianMs: number; minMs: number; maxMs: number; sampleCount: number } | null;
}

/** Pin one attempt's write-once anchors so the measured duration is a known number. */
function setAttemptTiming(f: Fixture, attemptId: string, preparedAt: string, terminalAt: string) {
  f.ledger.readonlyState().attempts[attemptId]!.timing = { preparedAt, terminalAt };
}

test('traceStats: 单条 todo 的只读统计只聚合已绑定 jobs[] 的真实账本记录', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  await seedTodo(f, 'trace-a');
  await seedTodo(f, 'trace-idle');
  const first = bindJob(f, 'trace-a');
  setJobStatus(f, first, 'failed');
  const next = f.ledger.prepare({
    originSessionId: ORIGIN, title: 'trace retry',
    targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'retry' }, jobId: first.jobId,
  });
  assert.equal(next.attempt.previousAttemptId, first.attemptId, 'the continued round is a retry round');
  setJobStatus(f, { jobId: first.jobId, attemptId: next.attempt.attemptId }, 'working');
  f.ledger.observe(next.attempt.attemptId, { executionStatus: 'completed' });

  setAttemptTiming(f, first.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:01.000Z');
  setAttemptTiming(f, next.attempt.attemptId, '2026-12-16T00:00:02.000Z', '2026-12-16T00:00:05.000Z');
  f.ledger.readonlyState().jobs[first.jobId]!.traceId = 'trace-deep-dive';

  const detail = await (await f.request(`/workbench/todos/trace-a?originSessionId=${ORIGIN}`)).json() as { traceStats: TraceStatsJson };
  assert.deepEqual(detail.traceStats, {
    attemptCount: 2,
    retryCount: 2,
    durationMs: 4000,
    gatePassed: 0,
    gateTotal: 0,
    latestJobId: first.jobId,
    latestTraceId: 'trace-deep-dive',
  });

  const list = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as
    { items: { todoId: string; traceStats: TraceStatsJson }[] };
  assert.deepEqual(list.items.find(item => item.todoId === 'trace-a')!.traceStats, detail.traceStats,
    'the list row and the detail row expose the same traceStats');
  assert.deepEqual(list.items.find(item => item.todoId === 'trace-idle')!.traceStats, {
    attemptCount: 0, retryCount: 0, durationMs: null, gatePassed: 0, gateTotal: 0, latestJobId: null, latestTraceId: null,
  }, 'a never-bound todo has the zero shape — no invented numbers');
});

test('traceStats: gateReceipts 与 acceptance 聚合门禁通过数与总数', async t => {
  const f = await fixture(t);
  await seedTodo(f, 'trace-gate');
  const stepId = 'trace-gate-step';
  const prepared = f.ledger.prepare({
    originSessionId: ORIGIN, title: 'trace gate job',
    targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'gate' },
    stepDefinitions: [{ stepId, title: '门禁步骤', asyncTodoId: 'trace-gate', gates: { script: { checks: ['echo ok'] }, humanGate: true } }],
  });
  f.ledger.bindJobToAsyncTodo(ORIGIN, 'trace-gate', prepared.job.jobId, { stepId });

  const state = f.ledger.readonlyState();
  state.jobs[prepared.job.jobId]!.steps![0]!.gateReceipts = {
    script: { stage: 'script', outcome: 'pass', observedAt: '2026-12-16T00:00:01.000Z' },
    checklist: { stage: 'checklist', outcome: 'bounce', observedAt: '2026-12-16T00:00:02.000Z' },
    rubric: { stage: 'rubric', outcome: 'skipped', observedAt: '2026-12-16T00:00:03.000Z' },
    human: { decidedBy: { kind: 'person', id: 'local-owner' }, outcome: 'approved', observedAt: '2026-12-16T00:00:04.000Z' },
    rubricWarning: { stage: 'rubric', reason: 'observe', message: 'warn', observedAt: '2026-12-16T00:00:03.000Z' },
  };
  state.acceptances[prepared.job.jobId] = [
    { attemptId: prepared.attempt.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64), reviewStatus: 'accepted', recordedAt: '2026-12-16T00:00:05.000Z' },
    { attemptId: prepared.attempt.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64), reviewStatus: 'changes_requested', recordedAt: '2026-12-16T00:00:06.000Z' },
  ];

  const detail = await (await f.request(`/workbench/todos/trace-gate?originSessionId=${ORIGIN}`)).json() as { traceStats: TraceStatsJson };
  assert.equal(detail.traceStats.gatePassed, 3, 'script pass + human approved + accepted acceptance');
  assert.equal(detail.traceStats.gateTotal, 6, '4 step receipts + 2 acceptance records (rubricWarning is not a gate)');
});

test('summary.traceProjection: 聚合门禁覆盖、返工、中位耗时与剩余关键路径（确定性）', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  await seedTodo(f, 'tp-d1');
  await seedTodo(f, 'tp-d2');
  await seedTodo(f, 'tp-m1', { dependsOn: ['tp-d1'] });
  await seedTodo(f, 'tp-m2', { dependsOn: ['tp-m1'] });
  await seedTodo(f, 'tp-m3', { dependsOn: ['tp-m2'] });
  await seedTodo(f, 'tp-old');

  const d1 = bindJob(f, 'tp-d1');
  setJobStatus(f, d1, 'completed');
  const d2 = bindJob(f, 'tp-d2');
  setJobStatus(f, d2, 'completed');
  setAttemptTiming(f, d1.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:01.000Z');
  setAttemptTiming(f, d2.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:03.000Z');

  const board = f.ledger.readonlyState().asyncTodos![ORIGIN]!;
  for (const [todoId, bound] of [['tp-d1', d1], ['tp-d2', d2]] as const) {
    const item = board.items[todoId]!;
    item.lifecycle = 'terminal';
    item.terminalReason = 'accepted';
    item.terminalAt = '2026-12-16T00:01:00.000Z';
    item.reviews.push({
      reviewId: `rev-${todoId}`, attemptId: bound.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
      reviewStatus: 'accepted', recordedAt: '2026-12-16T00:01:00.000Z',
    });
  }
  // An accepted BusinessAcceptance record is a passed gate outcome in the aggregated coverage.
  f.ledger.readonlyState().acceptances[d1.jobId] = [{
    attemptId: d1.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64), reviewStatus: 'accepted',
    recordedAt: '2026-12-16T00:01:00.000Z',
  }];

  const m1 = bindJob(f, 'tp-m1');
  const m2 = bindJob(f, 'tp-m2');
  bindJob(f, 'tp-m3');
  f.ledger.readonlyState().jobs[m1.jobId]!.traceId = 'trace-shared';
  f.ledger.readonlyState().jobs[m2.jobId]!.traceId = 'trace-shared';
  // Every ledger call above clones the state: re-read the current board before editing it.
  const boardNow = f.ledger.readonlyState().asyncTodos![ORIGIN]!;
  boardNow.items['tp-m1']!.reviews.push({
    reviewId: 'rv-1', attemptId: m1.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
    reviewStatus: 'changes_requested', recordedAt: '2026-12-16T00:02:00.000Z',
  });
  boardNow.items['tp-old']!.lifecycle = 'terminal';
  boardNow.items['tp-old']!.terminalReason = 'superseded';
  boardNow.items['tp-old']!.terminalAt = '2026-12-16T00:00:30.000Z';

  const res = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as
    { summary: { traceProjection: TraceProjectionJson } };
  assert.deepEqual(res.summary.traceProjection, {
    activeChains: 2, // trace-shared (m1 + m2) plus m3's own trace — distinct task-chain identities
    gatePassed: 1,
    gateTotal: 1,
    reworkCount: 2, // one changes_requested rework + one superseded item
    completedMedianDurationMs: 2000,
    remainingCriticalPathSteps: 3,
    estimatedRemainingMs: { medianMs: 6000, minMs: 4500, maxMs: 7500, sampleCount: 2 },
  });
});

test('summary.traceProjection 与 traceStats: caseId / originSessionId / allowedOrigins 严格隔离，不泄漏隐藏来源', async t => {
  const f = await fixture(t, { allowedOrigins: [ORIGIN] });
  await seedTodo(f, 'iso-a1', { caseId: 'case-a' });
  await seedTodo(f, 'iso-a2', { caseId: 'case-a', dependsOn: ['iso-a1'] });
  await seedTodo(f, 'iso-b1', { caseId: 'case-b' });
  await seedTodo(f, 'iso-hidden', { caseId: 'case-a', title: '隐藏来源机密' }, OTHER);

  const a1 = bindJob(f, 'iso-a1');
  setJobStatus(f, a1, 'completed');
  const b1 = bindJob(f, 'iso-b1');
  setJobStatus(f, b1, 'completed');
  setAttemptTiming(f, a1.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:01.000Z');
  setAttemptTiming(f, b1.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:05.000Z');
  const hidden = bindJob(f, 'iso-hidden', OTHER);
  setJobStatus(f, hidden, 'completed');
  setAttemptTiming(f, hidden.attemptId, '2026-12-16T00:00:00.000Z', '2026-12-16T00:10:00.000Z');
  const isoBoard = f.ledger.readonlyState().asyncTodos![ORIGIN]!;
  for (const [todoId, bound] of [['iso-a1', a1], ['iso-b1', b1]] as const) {
    const item = isoBoard.items[todoId]!;
    item.lifecycle = 'terminal';
    item.terminalReason = 'accepted';
    item.terminalAt = '2026-12-16T00:01:00.000Z';
    item.reviews.push({
      reviewId: `rev-${todoId}`, attemptId: bound.attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
      reviewStatus: 'accepted', recordedAt: '2026-12-16T00:01:00.000Z',
    });
  }

  const caseA = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&caseId=case-a`)).json() as
    { total: number; summary: { traceProjection: TraceProjectionJson } };
  assert.equal(caseA.total, 2);
  assert.equal(caseA.summary.traceProjection.completedMedianDurationMs, 1000, 'caseId filter restricts the trace sample');
  assert.equal(caseA.summary.traceProjection.remainingCriticalPathSteps, 1);

  const caseB = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&caseId=case-b`)).json() as
    { total: number; summary: { traceProjection: TraceProjectionJson } };
  assert.equal(caseB.total, 1);
  assert.equal(caseB.summary.traceProjection.completedMedianDurationMs, 5000);
  assert.equal(caseB.summary.traceProjection.remainingCriticalPathSteps, 0);
  assert.equal(caseB.summary.traceProjection.estimatedRemainingMs, null, 'no remaining step ⇒ no estimate');

  const all = await (await f.request('/workbench/todos')).json() as
    { total: number; summary: { traceProjection: TraceProjectionJson } };
  assert.equal(all.total, 3, 'the allowed list still hides OTHER');
  assert.equal(all.summary.traceProjection.completedMedianDurationMs, 3000,
    'the invisible origin’s 10-minute sample never enters the median');
  assert.equal(JSON.stringify(all).includes('隐藏来源机密'), false);

  const hiddenScoped = await (await f.request(`/workbench/todos?originSessionId=${OTHER}`)).json() as
    { total: number; summary: { traceProjection: TraceProjectionJson } };
  assert.equal(hiddenScoped.total, 0);
  assert.deepEqual(hiddenScoped.summary.traceProjection, {
    activeChains: 0, gatePassed: 0, gateTotal: 0, reworkCount: 0,
    completedMedianDurationMs: null, remainingCriticalPathSteps: 0, estimatedRemainingMs: null,
  });
});

test('summary.traceProjection: 剩余关键路径在循环依赖上终止，并忽略悬空依赖', async t => {
  const f = await fixture(t);
  const created = await f.invoke('async_todo_upsert', {
    originSessionId: ORIGIN, items: [todoItem('cyc-a'), todoItem('cyc-b'), todoItem('cyc-self')],
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const board = f.ledger.readonlyState().asyncTodos![ORIGIN]!;
  board.items['cyc-a']!.dependsOn = ['cyc-b', 'ghost-missing'];
  board.items['cyc-b']!.dependsOn = ['cyc-a'];
  board.items['cyc-self']!.dependsOn = ['cyc-self'];
  const res = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}`)).json() as
    { summary: { traceProjection: TraceProjectionJson } };
    assert.equal(res.summary.traceProjection.remainingCriticalPathSteps, 2,
      'a cycle is cut (no infinite loop), a missing dependency and a self-edge are ignored');
});
