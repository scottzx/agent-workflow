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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest, createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  asyncTodoBoardJobId, asyncTodoNudgeMessageId, asyncTodoNudgeSlotKey,
} from '../src/execution/async-todo.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { SessionDelivery, type SessionDeliveryStore } from '../src/a2a/session-delivery.js';
import { WorkbenchEventHub } from '../src/a2a/workbench-events.js';

const TOKEN = '{{SECRET_2bf3xh4d}}';
const ORIGIN = 'coach-a';
const OTHER = 'coach-b';
/** A goal body that must never reach a projection: a secret key, an absolute path and a marker. */
const SECRET_GOAL = '完成登录页 api_key={{SECRET_2yaa7b54}} 读取 /Users/scott/private/plan.md 后交付 TODO_SECRET_MARKER';
const GRACE = 120_000;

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

async function fixture(t: TestContext, options: { allowedOrigins?: string[] } = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'prd-todo-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const stateDirectory = join(root, 'gateway');
  const clock = { value: Date.now() };
  const config: A2AGatewayConfig = {
    stateDirectory, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-token' }, timeoutMs: 2000 } },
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
function setJobStatus(f: Fixture, bound: BoundJob, executionStatus: 'working' | 'completed' | 'failed' | 'canceled' | 'unknown') {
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
    textSha256: 'a'.repeat(64), signature: 'other-signature',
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

  // No second nudge inside the grace window, and the recorded budget caps the epoch at 3.
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1, 'the same quiet window is not nudged twice');
  for (let round = 0; round < 4; round += 1) {
    f.clock.value += GRACE * 10;
    await f.reconcile();
  }
  assert.equal(asyncTodoDeliveries(f).length, 3, 'maxNudges (3 by default) caps the epoch');
  assert.equal(f.board()!.watchdog.nudgesInEpoch, 3);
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
  await eventually(() => deliveredBodies(f).some(body => body.includes('波次结算')), 'the wave wake body');
  const wake = deliveredBodies(f).find(body => body.includes('波次结算'))!;
  for (const word of ['completed', 'failed', 'canceled']) assert.ok(wake.includes(word), `the wake names ${word}`);
  assert.equal(Object.keys(f.board()!.waveSettlements ?? {}).length, 1, 'the dedupe key is persisted');

  // Replaying the same terminal set must not wake again.
  await f.reconcile();
  await f.reconcile();
  assert.equal(asyncTodoDeliveries(f).length, 1);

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
// 5. A36 — the new surface adds no public method and no manifest byte
// =================================================================================================

test('A36: PR-D adds no public method; /manifest stays exactly 251,804 bytes', async t => {
  const f = await fixture(t);
  const raw = await (await fetch(`${f.base}/manifest`)).text();
  const bytes = Buffer.byteLength(raw, 'utf8');
  assert.equal(bytes, 251_804, 'PR-D adds zero manifest bytes');
  assert.ok(bytes <= 251_808);
  assert.equal(raw.includes('async_todo'), false);
  assert.equal(raw.includes('workbench/todos'), false);
});
