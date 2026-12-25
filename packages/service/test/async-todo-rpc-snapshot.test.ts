/**
 * PR-C — Async Goal & Progressive Todo v1: the six private gateway RPCs, the horizontal
 * `todoId ⇄ jobId` binding and the owner-only `Todo Snapshot` wakeup frame.
 *
 * Every case drives the REAL modules over the REAL HTTP boundary: `serveA2AGateway` (so a rejection is
 * observed as its true 400/403/404/409 status), a real `createA2AServer` remote that accepts and finishes
 * tasks, and a real DSH session-host stub that records the exact prompt text the host receives. The only
 * injected boundaries are the model turn and the session host transport.
 *
 * Design: `docs/design/async-goal-and-progressive-todo-20261210.md` (§4.1–§4.3, §6.1–§6.4, §7.4, and
 * §7.7 A1, A2, A3, A27, A28, A29, A36, A37, A40).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildGatewayServiceManifest, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import { formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { AsyncTodoError, buildTodoSnapshot, redactTodoText, TODO_SNAPSHOT_MAX_BYTES, type TodoSnapshot } from '../src/execution/async-todo.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { formatMergedBatchText, MAX_BATCH_BYTES } from '../src/a2a/session-delivery.js';
import { stepWorkflowSchema } from '../src/rsi/engine.js';
import { testCapacity } from './capacity-fixture.js';

const ORIGIN = 'pr-c-owner';
const TOKEN = 'test-workbench-token';
const HOST_TOKEN = 'test-host-token';
const MANIFEST_BYTES = 252_716;
const MANIFEST_LIMIT = 257_964;

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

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

/** An A2A remote that parks every turn so the test controls when a round finishes. */
class RemoteBackend implements A2ABackend {
  readonly runs: { prompt: string; finish: (result: A2ARunResult) => void }[] = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `remote-${this.runs.length}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ prompt, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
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
async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean, label = 'condition'): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`PR-C test ${label} deadline exceeded`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'prc-gw-'));
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  const backend = new RemoteBackend();
  const remoteHost = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') a2a.cardHandler(req, res);
    else void a2a.handler(req, res);
  });
  const remoteUrl = await listen(remoteHost);
  const a2a = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl,
    stateDirectory: join(root, 'remote'), token: 'remote-token', defaultAgentPreset: 'coding' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json',
    remotes: { remote: { url: remoteUrl, token: 'remote-token' } },
    sessionHosts: {
      dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: `Bearer ${HOST_TOKEN}` }, timeoutMs: 2000 },
      tenant: { kind: 'dsh', url: hostUrl, timeoutMs: 2000 },
    },
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
    pollIntervalMs: 50,
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    await a2a.close();
    await Promise.all([stop(remoteHost), stop(host.server)]);
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${served.port}`;
  const invoke = async (method: string, params: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  const gateway = served.gateway as any;
  return { root, host, backend, config, gateway, base, invoke,
    reconcile: async () => { await gateway.reconcile(); },
    ledger: gateway.ledger as JobLedger,
    notices: () => (gateway.state.notices as { notice: RemoteAgentNotice }[]),
  };
}

const todoItem = (todoId: string, overrides: Record<string, unknown> = {}) => ({
  todoId, title: `步骤 ${todoId}`, goal: `完成步骤 ${todoId} 的完整实现与验收`, ...overrides,
});

/**
 * Drive one job to a terminal status.
 *
 * A single-todo job is a ONE-STEP workflow, and the gateway's step funnel may ask the executor for a
 * follow-up turn before it can grade the step — so a test cannot assume exactly one remote turn. This
 * helper finishes whatever the remote has parked and reconciles, until the job settles.
 */
async function driveToTerminal(f: Awaited<ReturnType<typeof fixture>>, jobId: string, text = '完成') {
  const finished = new WeakSet<object>();
  return until(async () => {
    await f.reconcile();
    for (const run of f.backend.runs) {
      if (finished.has(run)) continue;
      finished.add(run);
      run.finish({ outcome: 'completed', text });
    }
    await f.reconcile();
    const view = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
    return view.body?.executionStatus as string;
  }, status => ['completed', 'failed', 'canceled', 'rejected'].includes(status), `job ${jobId} terminal`);
}

/** Dispatch one existing board todo to the legacy remote and wait until the remote parked the turn. */
async function dispatchOne(f: Awaited<ReturnType<typeof fixture>>, todoId: string, extra: Record<string, unknown> = {}) {
  const dispatched = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, todoId, targetId: 'host:remote', cwd: f.root, ...extra,
  });
  return dispatched;
}

// -------------------------------------------------------------------------------------------------
// A36 — the private RPCs never reach the public method table
// -------------------------------------------------------------------------------------------------

test('A36: the six Todo RPCs stay private and /manifest is still exactly 252,716 bytes', async t => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.equal(bytes, MANIFEST_BYTES, 'PR-C adds no public method and changes no descriptor');
  assert.ok(bytes <= MANIFEST_LIMIT);

  const manifest = buildGatewayServiceManifest(36814) as unknown as Record<string, unknown>;
  const serialized = JSON.stringify(manifest);
  for (const method of ['async_todo_upsert', 'async_todo_list', 'async_todo_get', 'async_todo_delete', 'async_todo_dispatch', 'async_todo_review']) {
    assert.equal(serialized.includes(method), false, `${method} must never be published`);
  }
  assert.deepEqual(Object.keys(manifest.metadata as Record<string, unknown>).includes('async_todo'), false);

  // The same six ARE reachable through /invoke (they are private, not absent).
  const f = await fixture(t);
  const listed = await f.invoke('async_todo_list', { originSessionId: ORIGIN });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.total, 0);
  assert.equal(listed.body.boardRevision, 0);
});

// -------------------------------------------------------------------------------------------------
// The six RPCs: create / read / delete + CAS + provenance guards
// -------------------------------------------------------------------------------------------------

test('async_todo_upsert: CAS 409 carries the latest boardRevision, replay is idempotent, person is 403', async t => {
  const f = await fixture(t);
  const created = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.boardRevision, 1);
  assert.equal(created.body.replayed, false);
  assert.equal(created.body.items.length, 1);
  assert.equal(created.body.items[0].lifecycle, 'active');

  // A CAS miss answers 409 WITH the current revision, so the caller can retry without re-reading.
  const stale = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('b')], expectedBoardRevision: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'conflict');
  assert.equal(stale.body.boardRevision, 1);
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'b' })).status, 404, 'a rejected batch wrote nothing');

  // The same clientRequestId changes nothing the second time.
  const keyed = { originSessionId: ORIGIN, items: [todoItem('c')], clientRequestId: 'prc-key-1' };
  const first = await f.invoke('async_todo_upsert', keyed);
  assert.equal(first.body.replayed, false);
  const revision = first.body.boardRevision;
  const replay = await f.invoke('async_todo_upsert', keyed);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.boardRevision, revision, 'a replay never advances the board');
  // A different payload under a used key is a conflict, not a silent replay.
  const conflicting = await f.invoke('async_todo_upsert', { ...keyed, items: [todoItem('c', { goal: '另一个目标' })] });
  assert.equal(conflicting.status, 409);

  // A person claim over RPC is refused at the provenance boundary.
  for (const decidedBy of [{ kind: 'person' }, { kind: 'coach', via: 'page' }]) {
    const denied = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('d')], decidedBy });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.error, 'forbidden');
  }
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'd' })).status, 404);

  // A LEGAL coach actor is audited on the board event instead of being validated and dropped.
  const audited = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('e')],
    decidedBy: { kind: 'coach', agent: 'coordinator', sessionId: 's-1' } });
  assert.equal(audited.status, 200, JSON.stringify(audited.body));
  const boardEvents = f.ledger.events(ORIGIN, `async-todo:${ORIGIN}`);
  const event = boardEvents.filter(entry => entry.type === 'async_todo.upserted').at(-1)!;
  assert.deepEqual((event.data as { decidedBy?: unknown }).decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 's-1' });
});

test('async_todo_list / async_todo_get are origin-scoped and project the native Job facts', async t => {
  const f = await fixture(t);
  for (const todoId of ['a', 'b', 'c']) await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem(todoId)] });
  const page = await f.invoke('async_todo_list', { originSessionId: ORIGIN, limit: 2, offset: 1 });
  assert.equal(page.status, 200);
  assert.equal(page.body.total, 3, 'total is the filtered count, not the page size');
  assert.equal(page.body.offset, 1);
  assert.equal(page.body.limit, 2);
  assert.deepEqual(page.body.items.map((item: { todoId: string }) => item.todoId), ['b', 'c']);

  // Another origin can never read them.
  const foreign = await f.invoke('async_todo_get', { originSessionId: 'pr-c-stranger', todoId: 'a' });
  assert.equal(foreign.status, 404);
  assert.deepEqual((await f.invoke('async_todo_list', { originSessionId: 'pr-c-stranger' })).body.items, []);

  // Dispatch one so the projection has real native facts, then read it back.
  const dispatched = await dispatchOne(f, 'a');
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  const jobId = dispatched.body.jobId as string;
  assert.deepEqual(dispatched.body.todoBindings, [{ todoId: 'a', jobId, stepId: 'todo-a' }]);
  const got = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(got.status, 200);
  assert.equal(got.body.item.jobs.length, 1);
  assert.equal(got.body.item.jobs[0].jobId, jobId);
  assert.equal(got.body.item.jobs[0].active, true);
  assert.deepEqual(got.body.item.jobs[0].steps.map((step: { stepId: string }) => step.stepId), ['todo-a']);
  assert.equal(typeof got.body.item.jobs[0].executionStatus, 'string', 'the native execution status is projected');
  assert.deepEqual(got.body.item.jobs[0].acceptanceHistory, []);
});

test('A37: a todo with an active Job cannot be deleted; a terminal one is tombstoned with its history', async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  const dispatched = await dispatchOne(f, 'a');
  const jobId = dispatched.body.jobId as string;
  const blocked = await f.invoke('async_todo_delete', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.match(blocked.body.message, /unfinished bound job/);
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' })).status, 200);

  // Finish the round and accept it through the coach review, so the todo becomes terminal.
  assert.equal(await driveToTerminal(f, jobId), 'completed');

  const acceptedAt = await f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId: 'a', jobId, reviewStatus: 'accepted', note: 'ok' });
  assert.equal(acceptedAt.status, 200, JSON.stringify(acceptedAt.body));
  assert.equal(acceptedAt.body.review.reviewStatus, 'accepted');
  assert.equal(acceptedAt.body.acceptance.reviewStatus, 'accepted');
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' })).body.item.lifecycle, 'terminal');

  const deleted = await f.invoke('async_todo_delete', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.deleted, true);
  assert.equal(deleted.body.todoId, 'a');
  assert.equal(deleted.body.item.todoId, 'a', 'the deleted record is reported, never silently dropped');
  assert.equal(deleted.body.item.terminalReason, 'accepted');
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' })).status, 404);
  // The tombstone is bounded history, but the JOB (and its acceptance) stays readable forever.
  const historyJob = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  assert.equal(historyJob.status, 200);
  assert.equal(historyJob.body.executionStatus, 'completed');
  assert.equal(historyJob.body.acceptanceHistory.length, 1);
  // A deleted id can never be re-created.
  const revive = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  assert.equal(revive.status, 409);
});

// -------------------------------------------------------------------------------------------------
// A2 / A3 — one Job per todo, one Job per clientRequestId
// -------------------------------------------------------------------------------------------------

test('A2: two dispatchers of ONE todo produce exactly one Job and one 409', async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  const [first, second] = await Promise.all([dispatchOne(f, 'a'), dispatchOne(f, 'a')]);
  const statuses = [first.status, second.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], `exactly one dispatch wins (got ${JSON.stringify([first.body, second.body])})`);
  const winner = first.status === 200 ? first : second;
  const loser = first.status === 200 ? second : first;
  assert.equal(loser.body.error, 'conflict');
  assert.equal(typeof loser.body.boardRevision, 'number', 'the 409 names the board revision to retry against');

  // Zero orphan Jobs: the origin owns exactly ONE job, and it is the winner's.
  const jobs = Object.values(f.ledger.readonlyState().jobs).filter(job => job.originSessionId === ORIGIN);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.jobId, winner.body.jobId);
  assert.equal(jobs[0]!.asyncTodoId, 'a');
  const board = f.ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.deepEqual(board.items['a']!.jobs.map(link => link.jobId), [winner.body.jobId]);
});

test('A3: a replayed clientRequestId returns the same Job/Attempt and never advances the board', async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  const request = { originSessionId: ORIGIN, todoId: 'a', targetId: 'host:remote', cwd: f.root, clientRequestId: 'prc-dispatch-1' };
  const first = await f.invoke('async_todo_dispatch', request);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const revision = first.body.boardRevision as number;
  const replay = await f.invoke('async_todo_dispatch', request);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.jobId, first.body.jobId, 'a replay answers with the SAME job');
  assert.equal(replay.body.boardRevision, revision, 'a replay never bumps the board revision');

  // The identity a replay must reproduce is the DISPATCH round (`operation: 'submit'`), not the view's
  // "current attempt": the step funnel may already have opened a `step_turn` on the same job, and that is
  // an execution detail, never a second dispatch.
  const state = f.ledger.readonlyState();
  const submits = Object.values(state.attempts).filter(attempt => attempt.jobId === first.body.jobId && attempt.operation === 'submit');
  assert.equal(submits.length, 1, 'exactly one submit round exists for this job');
  assert.equal(replay.body.requestedAttempt.attemptId, submits[0]!.attemptId, 'the replay returns the recorded dispatch attempt');
  const requestRecords = Object.values(state.requests ?? {}).filter(record => record.jobId === first.body.jobId);
  assert.equal(requestRecords.length, 1, 'one idempotency key owns the job');
  assert.equal(requestRecords[0]!.attemptId, submits[0]!.attemptId);
  const board = f.ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.items['a']!.jobs.length, 1, 'a replay never creates a second binding');
  assert.equal(Object.values(state.jobs).filter(job => job.originSessionId === ORIGIN).length, 1, 'a replay never creates a second job');
});

// -------------------------------------------------------------------------------------------------
// Round 1 CR: M1 — the dispatch dependency gate is ORDERED, not membership-based
// -------------------------------------------------------------------------------------------------

test('M1: a self-dependency and a reversed todoIds order are 400 with zero Jobs', async t => {
  const f = await fixture(t);
  const jobs = () => Object.values(f.ledger.readonlyState().jobs).filter(job => job.originSessionId === ORIGIN);

  // 1) An INLINE todo that names itself. The single form has NO in-batch predecessor, so this is a 400 —
  //    previously it slipped through as "same batch, already satisfied" and created a self-dependent Job.
  const selfDependent = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, targetId: 'host:remote', cwd: f.root,
    todo: { todoId: 'solo', title: 'T', goal: '完成自依赖边界测试的独立任务目标', dependsOn: ['solo'] },
  });
  assert.equal(selfDependent.status, 400, JSON.stringify(selfDependent.body));
  assert.match(selfDependent.body.message, /itself/);
  assert.equal(jobs().length, 0, 'a rejected self-dependency leaves zero Jobs');
  assert.equal(f.ledger.getAsyncTodoBoard(ORIGIN), undefined, 'and not even a board');
  assert.equal((await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'solo' })).status, 404);

  // 2) A reversed queue: `b` depends on `a`, but is declared FIRST. The compiled chain would run `b` as
  //    step 1 before its own dependency — refused instead of silently reordered.
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [
    { todoId: 'a', title: 'A', goal: '完成队列第一步核心模块实现与单测' },
    { todoId: 'b', title: 'B', goal: '完成队列第二步联调验证与文档更新', dependsOn: ['a'] },
  ] });
  const reversed = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, targetId: 'host:remote', cwd: f.root, todoIds: ['b', 'a'],
  });
  assert.equal(reversed.status, 400, JSON.stringify(reversed.body));
  assert.match(reversed.body.message, /declared later/);
  assert.equal(jobs().length, 0, 'the reversed batch leaves zero Jobs');
  const board = f.ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.deepEqual(board.items['a']!.jobs, [], 'and binds nothing');
  assert.deepEqual(board.items['b']!.jobs, []);

  // 3) The legal forward order compiles: `b` may depend on the item that precedes it in the batch.
  const forward = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, targetId: 'host:remote', cwd: f.root, todoIds: ['a', 'b'],
  });
  assert.equal(forward.status, 200, JSON.stringify(forward.body));
  assert.equal(jobs().length, 1);
  assert.deepEqual(forward.body.todoBindings.map((binding: { todoId: string }) => binding.todoId), ['a', 'b']);
});

// -------------------------------------------------------------------------------------------------
// Round 1 CR: M2 — one result version owns exactly one BusinessAcceptance
// -------------------------------------------------------------------------------------------------

test('M2: a horizontal todo job cannot write a second acceptance for the same result version', async t => {
  const f = await fixture(t);
  const review = async (todoId: string, jobId: string, reviewStatus: 'accepted' | 'changes_requested') =>
    f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId, jobId, reviewStatus, note: reviewStatus, decidedBy: { kind: 'coach' } });

  // (a) changes_requested → accepted must NOT append a second record.
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a')] });
  const first = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'a', targetId: 'host:remote', cwd: f.root });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const jobA = first.body.jobId as string;
  assert.equal(await driveToTerminal(f, jobA), 'completed');
  const returned = await review('a', jobA, 'changes_requested');
  assert.equal(returned.status, 200, JSON.stringify(returned.body));
  const afterReturn = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(afterReturn.body.item.lifecycle, 'active', 'a returned contract is not terminal');
  assert.equal(afterReturn.body.item.terminalReason, undefined);
  const secondAttempt = await review('a', jobA, 'accepted');
  assert.equal(secondAttempt.status, 409, JSON.stringify(secondAttempt.body));
  assert.match(secondAttempt.body.message, /already changes_requested/);
  const viewA = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: jobA });
  assert.equal(viewA.body.acceptanceHistory.length, 1, 'exactly one acceptance for the version');
  assert.equal(viewA.body.acceptanceHistory[0].reviewStatus, 'changes_requested');
  const stillReturned = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(stillReturned.body.item.terminalReason, undefined, 'no contradictory terminalReason appears');
  assert.equal(stillReturned.body.item.reviews.length, 1, 'and no second board review was recorded');

  // (b) accepted → changes_requested must NOT overwrite the verdict either.
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('b')] });
  const acceptedDispatch = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'b', targetId: 'host:remote', cwd: f.root });
  const jobB = acceptedDispatch.body.jobId as string;
  assert.equal(await driveToTerminal(f, jobB), 'completed');
  assert.equal((await review('b', jobB, 'accepted')).status, 200);
  const flip = await review('b', jobB, 'changes_requested');
  assert.equal(flip.status, 409, JSON.stringify(flip.body));
  const repeat = await review('b', jobB, 'accepted');
  assert.equal(repeat.status, 409, JSON.stringify(repeat.body));
  const viewB = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: jobB });
  assert.equal(viewB.body.acceptanceHistory.length, 1);
  assert.equal(viewB.body.acceptanceHistory[0].reviewStatus, 'accepted');
  const acceptedTodo = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'b' });
  assert.equal(acceptedTodo.body.item.lifecycle, 'terminal');
  assert.equal(acceptedTodo.body.item.terminalReason, 'accepted', 'the terminal reason stays consistent');
});

// -------------------------------------------------------------------------------------------------
// Round 1 CR: S3 — `on_failure_only` is exactly failed / canceled / unknown (§4.2)
// -------------------------------------------------------------------------------------------------

test('S3: on_failure_only wakes on a failed/canceled terminal and stays silent on success', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [
    todoItem('ok', { wakePolicy: { scope: 'on_failure_only' } }),
    todoItem('cancel', { wakePolicy: { scope: 'on_failure_only' } }),
  ] });

  // A normally completed job must NOT carry the frame.
  const okDispatch = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'ok', targetId: 'host:remote', cwd: f.root });
  const okJob = okDispatch.body.jobId as string;
  assert.equal(await driveToTerminal(f, okJob), 'completed');
  assert.equal(f.notices().some(entry => entry.notice.asyncTodoSnapshot !== undefined), false,
    'a completed terminal never borrows the on_failure_only wake');

  // A canceled terminal DOES carry it.
  const cancelDispatch = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'cancel', targetId: 'host:remote', cwd: f.root });
  const cancelJob = cancelDispatch.body.jobId as string;
  const cancelled = await f.invoke('execution_cancel', { originSessionId: ORIGIN, jobId: cancelJob });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  const cancelNotice = (await until(async () => {
    await f.reconcile();
    return f.notices().find(entry => entry.notice.asyncTodoSnapshot !== undefined);
  }, Boolean, 'on_failure_only snapshot after cancel'))!;
  assert.equal(cancelNotice.notice.state, 'TASK_STATE_CANCELED');
  assert.equal(cancelNotice.notice.asyncTodoSnapshot!.boardRevision, 3, 'r3 = two upserts… one binding batch');
});

// -------------------------------------------------------------------------------------------------
// Round 1 CR: S4 — an optional batch prompt rides along as supplementary context
// -------------------------------------------------------------------------------------------------

test('S4: a Todo dispatch accepts an optional prompt and folds it into the step context', async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a', { title: '实现登录页', goal: '完成登录页表单交互与鉴权联调' })] });
  const dispatched = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, todoId: 'a', targetId: 'host:remote', cwd: f.root, prompt: '批次补充：全部输出使用中文',
  });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  const run = await until(async () => f.backend.runs[0], Boolean, 'remote turn');
  assert.ok(run!.prompt.includes('【批次补充上下文】'), 'the supplement reaches the executor');
  assert.ok(run!.prompt.includes('批次补充：全部输出使用中文'));
  assert.ok(run!.prompt.includes('完成登录页'), 'the per-item goal is still the instruction');
  // The plan itself is untouched: only the DERIVED step prompt carried the supplement.
  const todo = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' });
  assert.equal(todo.body.item.goal, '完成登录页表单交互与鉴权联调');
  // Without a prompt the frame is absent (no empty section).
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('b')] });
  const plain = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'b', targetId: 'host:remote', cwd: f.root });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  // Identify the second job's own turn by its goal: job A may legitimately open a follow-up step turn,
  // so an index-based assertion would compare the wrong run.
  const plainRuns = await until(async () => f.backend.runs.filter(run => run.prompt.includes('完成步骤 b')),
    runs => runs.length > 0, 'second job turn');
  assert.equal(plainRuns.every(run => !run.prompt.includes('【批次补充上下文】')), true,
    'a dispatch without a prompt carries no empty supplement section');

  // The frozen workflow must stay schema-valid even with the LONGEST accepted supplement: a step goal is
  // capped at 4000 characters and the gateway re-parses the workflow on a later append/reload.
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('c', { goal: '目标'.repeat(1500) })] });
  const longest = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId: 'c', targetId: 'host:remote',
    cwd: f.root, prompt: '补'.repeat(4000) });
  assert.equal(longest.status, 200, JSON.stringify(longest.body));
  const persisted = f.ledger.get(ORIGIN, longest.body.jobId as string);
  assert.doesNotThrow(() => stepWorkflowSchema.parse(persisted.stepWorkflow), 'the frozen workflow still validates');
  assert.ok((persisted.stepWorkflow!.steps[0]!.goal ?? '').length <= 4000);
});

// -------------------------------------------------------------------------------------------------
// A1 / A27 — the owner wakeup frame, its sanitizer and the subscriber boundary
// -------------------------------------------------------------------------------------------------

test('A1 + A27: the owner wakeup frame reaches the idle host, sanitized, and never reaches a subscriber', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const secretGoal = '完成登录页；token=sk-live-abcdefgh1234，文件 /Users/scott/secret/app.ts，api_key=XYZ987';
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN,
    items: [todoItem('a', { title: '实现登录页', goal: secretGoal, wakePolicy: { scope: 'on_each', notifyOnTerminal: true } })] });
  // The owner is bound to an idle DSH session; a SECOND session subscribes read-only to the same job.
  await f.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-session' });
  const dispatched = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, todoId: 'a', targetId: 'host:remote', cwd: f.root,
    notifySessions: [{ scope: 'job', target: { host: 'tenant', sessionId: 'watcher-session' }, role: 'observer', events: ['terminal'] }],
  });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));

  assert.equal(await driveToTerminal(f, dispatched.body.jobId as string, '登录页已完成'), 'completed');
  const record = (await until(async () => {
    await f.reconcile();
    return f.notices().find(entry => entry.notice.asyncTodoSnapshot !== undefined);
  }, Boolean, 'owner notice with snapshot'))!;

  const snapshot = record.notice.asyncTodoSnapshot!;
  // r1 = the upsert, r2 = the dispatch binding: the frame describes the board AFTER the binding.
  assert.equal(snapshot.boardRevision, 2);
  assert.equal(snapshot.originSessionId, ORIGIN);
  assert.equal(snapshot.items.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot), 'utf8') <= TODO_SNAPSHOT_MAX_BYTES);

  // A27: the sanitizer removed every secret shape BEFORE the codepoint budget was applied.
  const serialized = JSON.stringify(snapshot);
  for (const leak of ['sk-live-abcdefgh1234', 'XYZ987', '/Users/scott/secret/app.ts', 'sk-live']) {
    assert.equal(serialized.includes(leak), false, `the snapshot must not carry ${leak}`);
  }
  assert.ok(snapshot.items[0]!.goalPreview.includes('<path>'), 'an absolute path becomes <path>');
  assert.ok(snapshot.items[0]!.goalPreview.includes('<redacted>'), 'a secret key/value becomes <redacted>');
  const ownerText = formatNotice(record.notice);
  assert.ok(ownerText.includes('[Async Todo Snapshot · board r2]'), 'the owner frame is rendered');
  assert.equal(ownerText.includes('sk-live-abcdefgh1234'), false);

  // The owner's host really received the frame in its delivered prompt.
  const ownerDelivery = await until(async () => f.host.delivered.find(entry => entry.sessionId === 'owner-session'), Boolean, 'owner delivery');
  assert.ok(ownerDelivery!.text.includes('[Async Todo Snapshot · board r2]'));
  assert.equal(ownerDelivery!.text.includes('sk-live-abcdefgh1234'), false);

  // A27: the subscriber copy is its own payload and NEVER carries the owner's snapshot.
  const watcherDelivery = await until(async () => f.host.delivered.find(entry => entry.sessionId === 'watcher-session'), Boolean, 'subscriber delivery');
  assert.equal(watcherDelivery!.text.includes('[Async Todo Snapshot'), false, 'a subscriber never receives the owner plan');
  assert.equal(watcherDelivery!.text.includes('<path>'), false, 'the sanitized plan body never reaches a subscriber');
  assert.equal(watcherDelivery!.text.includes('token='), false);
  assert.ok(watcherDelivery!.text.includes('只读订阅通知'));

  // A40: the delivered+acked notice does NOT accept anything — the todo still waits for the coach.
  const ack = await f.invoke('remote_agent_ack', { originSessionId: ORIGIN, noticeId: record.notice.noticeId });
  assert.equal(ack.status, 200, JSON.stringify(ack.body));
  const still = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'a' });
  assert.notEqual(still.body.item.lifecycle, 'terminal', 'ack is not acceptance');
  assert.deepEqual(still.body.item.reviews, []);
  assert.deepEqual(still.body.item.jobs[0].acceptanceHistory, []);
});

test('wakePolicy gates the snapshot: notifyOnTerminal=false and on_failure_only both suppress it', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [
    todoItem('quiet', { wakePolicy: { notifyOnTerminal: false } }),
    todoItem('failonly', { wakePolicy: { scope: 'on_failure_only' } }),
  ] });
  for (const todoId of ['quiet', 'failonly']) {
    const dispatched = await f.invoke('async_todo_dispatch', { originSessionId: ORIGIN, todoId, targetId: 'host:remote', cwd: f.root });
    assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  }
  // Both rounds complete normally → neither todo asks for a snapshot.
  const jobIds = Object.values(f.ledger.readonlyState().jobs).filter(job => job.originSessionId === ORIGIN).map(job => job.jobId);
  assert.equal(jobIds.length, 2);
  for (const jobId of jobIds) assert.equal(await driveToTerminal(f, jobId), 'completed');
  assert.equal(f.notices().some(entry => entry.notice.asyncTodoSnapshot !== undefined), false,
    'a suppressed snapshot is an addition that never ships; the terminal notice itself still does');
  assert.ok(f.notices().length >= 2, 'both terminal notices were still produced');
});

// -------------------------------------------------------------------------------------------------
// A28 / A29 — the two byte budgets
// -------------------------------------------------------------------------------------------------

test('A28: 200 todos project into <= 12KiB with at most 20 items and an exact omittedCount', async t => {
  const f = await fixture(t);
  const items = Array.from({ length: 200 }, (_value, index) => todoItem(`t${index}`, {
    title: `第 ${index} 项待办`,
    goal: '把这一步的具体目标写清楚，并覆盖验收标准；' + '细节'.repeat(60),
  }));
  // 200 legal todos: batch them 50 at a time.
  for (let index = 0; index < items.length; index += 50) {
    const batch = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: items.slice(index, index + 50) });
    assert.equal(batch.status, 200, JSON.stringify(batch.body));
  }
  const board = f.ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(Object.keys(board.items).length, 200);
  const snapshot = buildTodoSnapshot(board, f.ledger.asyncTodoFactsLookup(ORIGIN), { generatedAt: '2026-12-10T00:00:00.000Z' });
  const bytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  assert.ok(bytes <= TODO_SNAPSHOT_MAX_BYTES, `snapshot is ${bytes} bytes`);
  assert.ok(snapshot.items.length <= 20);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.omittedCount, 200 - snapshot.items.length);
  assert.deepEqual(snapshot.totals, { active: 200, parked_waiting: 0, blocked_human: 0, terminal: 0 });
  assert.ok(snapshot.items.every(item => Array.from(item.title).length <= 80 && Array.from(item.goalPreview).length <= 160));
  // The 201st write is refused outright.
  const over = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('overflow')] });
  assert.equal(over.status, 413, JSON.stringify(over.body));
});

test('A29/S2: a REAL SessionDelivery merge splits at 200KiB and never cuts a locator block', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const snapshot = buildTodoSnapshot({
    schemaVersion: 1, originSessionId: ORIGIN, boardRevision: 9, items: Object.fromEntries(Array.from({ length: 20 }, (_value, index) => [
      `t${index}`, { todoId: `t${index}`, originSessionId: ORIGIN, title: `任务 ${index}`, goal: '目标'.repeat(80), dependsOn: [],
        advancePolicy: 'coordinator', submitMode: 'turn_end', gates: { humanGate: false },
        acceptance: { criteria: ['ok'], allowHumanOverride: false }, contractRevision: 1, contractDigest: 'd'.repeat(64),
        lifecycle: 'active', jobs: [], reviews: [], order: index, wakePolicy: { scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true, quietGraceMs: 120_000, maxNudges: 3 },
        todoRevision: 1, createdAt: 'c', updatedAt: 'u' },
    ])),
    orderCounter: 20, todoIdSeq: 20, watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} },
    createdAt: 'c', updatedAt: 'u',
  }, () => undefined, { generatedAt: '2026-12-10T00:00:00.000Z' });
  const notice = {
    noticeId: 'n1', originSessionId: ORIGIN, remote: 'remote', taskId: 't', contextId: 'c', cwd: '/w',
    state: 'TASK_STATE_COMPLETED', result: '完成\n' + '明细'.repeat(2800), asyncTodoSnapshot: snapshot, createdAt: '2026-12-10T00:00:00.000Z',
  };
  const text = formatNotice(notice);
  // The pure merge contract first: one entry is representable, and no segment may be cut mid-locator.
  const batch = Array.from({ length: 60 }, (_value, index) => ({ messageId: `a2a-notice:${index}`, notice: { form: 'notice' as const, summary: 's' }, createdAt: 'c', text }));
  assert.equal(noticeTextIntact(formatMergedBatchText([batch[0]!])), true);
  // Merging multiple snapshot notices keeps ONLY ONE snapshot block (highest boardRevision) at the end.
  const snapshotR10 = formatNotice({ ...notice, noticeId: 'n2', asyncTodoSnapshot: { ...snapshot, boardRevision: 10, items: [
    ...snapshot.items.slice(0, 1),
    { ...snapshot.items[0]!, todoId: 'done-1', title: '已完成任务', readiness: 'done' },
  ], totals: { active: 1, parked_waiting: 0, blocked_human: 0, terminal: 1 } } });
  assert.ok(!snapshotR10.includes('done-1'), 'done items are folded out of the rendered snapshot');
  assert.ok(snapshotR10.includes('已结束 1 项已折叠'), 'folded terminal count is summarized');
  assert.ok(!snapshotR10.includes('goalPreview'), 'goalPreview is omitted from the rendered snapshot');
  const deduped = formatMergedBatchText([
    { messageId: 'a2a-notice:n1', notice: { form: 'notice' as const, summary: 's1' }, createdAt: 'c', text },
    { messageId: 'a2a-notice:n2', notice: { form: 'notice' as const, summary: 's2' }, createdAt: 'c', text: snapshotR10 },
  ]);
  assert.equal((deduped.match(/\[Async Todo Snapshot · board r\d+\]/g) ?? []).length, 1, 'merged batch keeps only one snapshot');
  assert.ok(deduped.endsWith(snapshotR10.slice(snapshotR10.indexOf('[Async Todo Snapshot · board r10]'))), 'latest revision wins at the end');

  // Then the REAL path: enqueue padded snapshot notices on the owner FIFO and let
  // `SessionDelivery.reconcile()` → `collectBatch()` → `formatMergedBatchText()` deliver it to the host.
  // `collectBatch` is what enforces `MAX_BATCH_BYTES`; the assertion below is on what the host received.
  await f.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: 'owner-batch' });
  const queued = 40;
  const pad = '补齐批次体量的唯一内容。'.repeat(260);
  for (let index = 0; index < queued; index += 1) {
    const sent = await f.invoke('session_send', {
      originSessionId: ORIGIN, messageId: `prc-batch-${index}`,
      text: `${text}\n\n（批次序号 ${index}）${pad}`,
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  }
  const deliveries = await until(async () => {
    await f.reconcile();
    return f.host.delivered.filter(entry => entry.sessionId === 'owner-batch');
  }, entries => entries.length > 0 && entries.reduce((total, entry) => total + 1, 0) >= 1, 'merged deliveries');
  assert.ok(deliveries.length >= 2, `40 snapshot notices must split into several batches (got ${deliveries.length})`);
  for (const delivery of deliveries) {
    assert.ok(Buffer.byteLength(delivery.text, 'utf8') <= MAX_BATCH_BYTES,
      `one merged delivery is ${Buffer.byteLength(delivery.text, 'utf8')} bytes, over MAX_BATCH_BYTES`);
    assert.equal(noticeTextIntact(delivery.text), true, 'no merged segment is cut mid-locator');
    assert.ok((delivery.text.match(/\[Async Todo Snapshot · board r\d+\]/g) ?? []).length <= 1,
      'each merged batch renders at most one snapshot block');
  }
  const merged = deliveries.map(entry => entry.text).join('\n');
  assert.ok(Buffer.byteLength(merged, 'utf8') > MAX_BATCH_BYTES, 'the total really exceeded one batch');
  assert.ok(merged.includes('[Async Todo Snapshot · board r9]'));
});

/** Every `---` pure KV locator section of a merged batch must keep intact `key=value` lines including noticeId and state. */
function noticeTextIntact(text: string): boolean {
  const lines = text.split('\n');
  let found = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] !== '---') continue;
    const section: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor]!;
      if (!line || line.startsWith('[') || line.startsWith('——')) break;
      section.push(line);
    }
    if (section.length === 0) return false;
    if (!section.every(line => /^[A-Za-z][A-Za-z0-9_]*=.+/.test(line))) return false;
    if (!section.some(line => line.startsWith('noticeId=')) || !section.some(line => line.startsWith('state='))) return false;
    found += 1;
  }
  return found > 0;
}

// -------------------------------------------------------------------------------------------------
// A40 — ack and review are separate facts; the board-level review never double-writes
// -------------------------------------------------------------------------------------------------

test('A40: execution_review on a queue job is refused, async_todo_review is the only route, a repeat is 409', async t => {
  const f = await fixture(t);
  await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [todoItem('a'), todoItem('b')] });
  const dispatched = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, todoIds: ['a', 'b'], targetId: 'host:remote', cwd: f.root,
  });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  const jobId = dispatched.body.jobId as string;
  assert.deepEqual(dispatched.body.todoBindings.map((binding: { todoId: string }) => binding.todoId), ['a', 'b']);

  // Drive the queue to completion (PR-B's aggregate delivery) through the real reconcile loop.
  assert.equal(await driveToTerminal(f, jobId), 'completed');

  // The shared single-result acceptance cannot settle a queue item.
  const wrong = await f.invoke('execution_review', { originSessionId: ORIGIN, jobId, attemptId: 'x', resultRevision: 'r', resultDigest: 'a'.repeat(64),
    reviewStatus: 'accepted', note: 'n', decidedBy: { kind: 'coach' } });
  // PR-B's guard answers a domain conflict; `/invoke` reports a non-forbidden TicketError as 400.
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.match(wrong.body.error, /vertical Async Todo queue job/);

  // A person claim on a per-item review is refused.
  const personClaim = await f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId: 'a', jobId, reviewStatus: 'accepted', decidedBy: { kind: 'person' } });
  assert.equal(personClaim.status, 403);

  const first = await f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId: 'a', jobId, reviewStatus: 'accepted', note: 'ok', decidedBy: { kind: 'coach' } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.awaitingPerson, false);
  assert.equal(first.body.acceptance, undefined, 'one accepted item does not settle the whole contract');
  const second = await f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId: 'b', jobId, reviewStatus: 'accepted', note: 'ok', decidedBy: { kind: 'coach' } });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.acceptance.reviewStatus, 'accepted', 'the LAST accepted item writes the one whole-contract acceptance');
  assert.equal(JSON.stringify(second.body.acceptance.note ?? '').includes('asyncTodoId'), false);
  // Exactly ONE whole-contract acceptance exists for the aggregate revision.
  const view = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  assert.equal(view.body.acceptanceHistory.length, 1);
  // A repeat review of the same aggregate revision is refused, never double-written.
  const repeat = await f.invoke('async_todo_review', { originSessionId: ORIGIN, todoId: 'b', jobId, reviewStatus: 'accepted', note: 'ok again' });
  assert.equal(repeat.status, 409, JSON.stringify(repeat.body));
});

test('task(action=review) without todoId auto-routes a single inline Todo and reaches terminal accepted', async t => {
  const f = await fixture(t);
  const todoId = 'inline-review';
  const dispatched = await f.invoke('async_todo_dispatch', {
    originSessionId: ORIGIN, todo: todoItem(todoId, { acceptance: { criteria: ['完成'] } }), targetId: 'host:remote', cwd: f.root,
  });
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  const jobId = dispatched.body.jobId as string;
  assert.equal(await driveToTerminal(f, jobId), 'completed');

  // The coordinator review entry is the surface that used to fall through to execution_review when
  // the caller omitted todoId on a horizontal single-Todo job.
  await f.gateway.invoke('session_bind', { originSessionId: ORIGIN, host: 'dsh', sessionId: ORIGIN });
  await f.gateway.invoke('session_capability_declare', { originSessionId: ORIGIN, host: 'dsh', sessionId: ORIGIN,
    capabilities: { pm: true, resident: true, homeCwd: f.root } });
  const handler = createA2AApprovalMcpHandler({ profile: 'coordinator', gatewayUrl: f.base,
    defaultOriginSessionId: ORIGIN, defaultSessionHost: 'dsh', defaultHostSessionId: ORIGIN, autoBindDefaultSession: false });

  const reviewed = await handler.invokeTool('task', { action: 'review', jobId, reviewStatus: 'accepted', note: '验收通过' });
  assert.equal(reviewed.isError ?? false, false, JSON.stringify(reviewed.content));
  assert.equal(reviewed.structuredContent?.todoId, todoId, 'the unique asyncTodoId was filled in automatically');

  const listed = await handler.invokeTool('todo', {});
  assert.equal(listed.isError ?? false, false, JSON.stringify(listed.content));
  const row = (listed.structuredContent?.todos as Array<Record<string, unknown>>).find(item => item.todoId === todoId)!;
  assert.equal(row.lifecycle, 'terminal');
  assert.equal(row.terminalReason, 'accepted');
  assert.equal(row.reviewCount, 1);
  assert.equal((row.latestReview as Record<string, unknown> | undefined)?.reviewStatus, 'accepted');

  const got = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId });
  assert.equal(got.body.item.reviews.length, 1, 'todo.reviews is written');
});

// -------------------------------------------------------------------------------------------------
// The pure units: sanitizer + snapshot builder
// -------------------------------------------------------------------------------------------------

test('redactTodoText removes every documented shape and clipCodePoints never cuts a byte', () => {
  assert.equal(redactTodoText('deploy /Users/scott/app/main.ts then'), 'deploy <path> then');
  // S1: the redactor is root-agnostic — any two-or-more-segment absolute path, not just a fixed list.
  assert.equal(redactTodoText('open /Applications/Safari.app/Contents'), 'open <path>');
  assert.equal(redactTodoText('read /data/etl/job.py'), 'read <path>');
  assert.equal(redactTodoText('mount /srv/nfs/share'), 'mount <path>');
  assert.equal(redactTodoText('/etc/passwd'), '<path>');
  assert.equal(redactTodoText('relative a/b stays'), 'relative a/b stays', 'a relative path is not a host path');
  assert.equal(redactTodoText('see https://example.com/a/b'), 'see https://example.com/a/b', 'a URL path segment is never redacted as a host path');
  assert.equal(redactTodoText('C:\\Users\\scott\\app.ts'), '<path>');
  assert.equal(redactTodoText('api_key=abcd1234 token: xyz password="p a s s" secret=s3cr3t'),
    'api_key=<redacted> token: <redacted> password=<redacted> secret=<redacted>');
  assert.equal(redactTodoText('Authorization: Bearer abcdefghijkl'), 'Authorization: <redacted>');
  assert.equal(redactTodoText('Authorization=Bearer abcdefghijkl'), 'Authorization=<redacted>');
  assert.equal(redactTodoText('see https://user:pw@example.test/path?token=abc&ok=1'),
    'see https://example.test/path?token=<redacted>&ok=1');
  assert.equal(redactTodoText('zero\u200bwidth\u200dchars').replace(/\s+/g, ''), 'zerowidthchars');
  assert.equal(redactTodoText('line1\nline2\u0007'), 'line1 line2');
  assert.equal(redactTodoText('ghp_abcdefgh1234 and sk-abcdefgh1234'), '<redacted> and <redacted>');
  // A budget is applied to CODE POINTS after redaction, so an emoji or a CJK run cannot split a secret.
  assert.equal(Array.from(redactTodoText('秘密'.repeat(50))).length, 100);
});

test('buildTodoSnapshot is deterministic, ordered and reports an exact omittedCount', () => {
  const board = {
    schemaVersion: 1, originSessionId: ORIGIN, boardRevision: 3, orderCounter: 3, todoIdSeq: 3,
    watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} }, createdAt: 'c', updatedAt: 'u',
    items: {
      done: { todoId: 'done', originSessionId: ORIGIN, title: '完成项', goal: 'g', dependsOn: [], advancePolicy: 'coordinator',
        submitMode: 'turn_end', gates: { humanGate: false }, acceptance: { criteria: ['c'], allowHumanOverride: false },
        contractRevision: 1, contractDigest: 'd'.repeat(64), lifecycle: 'terminal', terminalReason: 'accepted',
        jobs: [], reviews: [], order: 0, wakePolicy: { scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true, quietGraceMs: 120_000, maxNudges: 3 },
        todoRevision: 1, createdAt: 'c', updatedAt: 'u1' },
      human: { todoId: 'human', originSessionId: ORIGIN, title: '待人工', goal: 'g', dependsOn: [], advancePolicy: 'person',
        submitMode: 'turn_end', gates: { humanGate: true }, acceptance: { criteria: ['c'], allowHumanOverride: false },
        contractRevision: 1, contractDigest: 'd'.repeat(64), lifecycle: 'blocked_human',
        jobs: [], reviews: [], order: 2, wakePolicy: { scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true, quietGraceMs: 120_000, maxNudges: 3 },
        todoRevision: 1, createdAt: 'c', updatedAt: 'u2' },
      parked: { todoId: 'parked', originSessionId: ORIGIN, title: '等依赖', goal: 'g', dependsOn: ['done'], advancePolicy: 'coordinator',
        submitMode: 'turn_end', gates: { humanGate: false }, acceptance: { criteria: ['c'], allowHumanOverride: false },
        contractRevision: 1, contractDigest: 'd'.repeat(64), lifecycle: 'parked_waiting',
        jobs: [], reviews: [], order: 1, wakePolicy: { scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true, quietGraceMs: 120_000, maxNudges: 3 },
        todoRevision: 1, createdAt: 'c', updatedAt: 'u3' },
    },
  } as unknown as Parameters<typeof buildTodoSnapshot>[0];
  const first = buildTodoSnapshot(board, () => undefined, { generatedAt: '2026-12-10T00:00:00.000Z' });
  const second = buildTodoSnapshot(board, () => undefined, { generatedAt: '2026-12-10T00:00:00.000Z' });
  assert.deepEqual(first, second, 'the same board and time reproduce the same bytes');
  assert.deepEqual(first.items.map(item => item.todoId), ['human', 'parked', 'done'],
    'blocked_human → waiting_dependency → done');
  assert.equal(first.truncated, false);
  assert.equal(first.omittedCount, 0);
  assert.deepEqual(first.totals, { active: 0, parked_waiting: 1, blocked_human: 1, terminal: 1 });
  // A tiny byte budget trims WHOLE items and reports them instead of cutting the JSON.
  const tight = buildTodoSnapshot(board, () => undefined, { generatedAt: '2026-12-10T00:00:00.000Z', maxBytes: 260 });
  assert.ok(Buffer.byteLength(JSON.stringify(tight), 'utf8') <= 260);
  assert.ok(tight.items.length < 3);
  assert.equal(tight.truncated, true);
  assert.equal(tight.omittedCount, 3 - tight.items.length);
  // A one-item cap keeps the highest priority row.
  const single = buildTodoSnapshot(board, () => undefined, { generatedAt: '2026-12-10T00:00:00.000Z', maxItems: 1 });
  assert.deepEqual(single.items.map(item => item.todoId), ['human']);
  assert.equal(single.omittedCount, 2);
});

test('a rejected recovery is a domain error, not a generic 500 (AsyncTodoError codes map to 400/404/409/413)', () => {
  const ledger = new JobLedger(undefined, (_next: LedgerState) => { /* in-memory only */ });
  /** The ledger re-parses every raw item, so a bare literal is the correct runtime shape. */
  const raw = (item: Record<string, unknown>) => item as unknown as Parameters<JobLedger['upsertAsyncTodos']>[1][number];
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, []), (error: unknown) => error instanceof AsyncTodoError && error.code === 'invalid');
  assert.equal(ledger.getAsyncTodo(ORIGIN, 'ghost'), undefined, 'an unknown origin reads as absent, never as a throw');
  assert.throws(() => ledger.softDeleteAsyncTodo(ORIGIN, 'ghost'),
    (error: unknown) => error instanceof AsyncTodoError && error.code === 'not_found');
  ledger.upsertAsyncTodos(ORIGIN, [raw({ todoId: 'a', title: 'A', goal: 'G' })]);
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [raw({ todoId: 'a', title: 'A', goal: 'G' })], { expectedBoardRevision: 99 }),
    (error: unknown) => error instanceof AsyncTodoError && error.code === 'conflict');
  // A delete that would orphan a dependency is refused, and the board is untouched.
  ledger.upsertAsyncTodos(ORIGIN, [raw({ todoId: 'b', title: 'B', goal: 'GB', dependsOn: ['a'] })]);
  assert.throws(() => ledger.softDeleteAsyncTodo(ORIGIN, 'a'),
    (error: unknown) => error instanceof AsyncTodoError && error.code === 'invalid');
  assert.ok(ledger.getAsyncTodo(ORIGIN, 'a'));
  assert.ok(ledger.getAsyncTodo(ORIGIN, 'b'));
  // The board survives a JSON round trip byte for byte (the storage contract of the whole feature).
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.deepEqual(JSON.parse(JSON.stringify(board)), board);
});

test('gateway dispatchAsyncTodo rejects placeholder/short goals and workbench.requireTodoForDispatch allows input.todos', async t => {
  const f = await fixture(t);
  const targetId = 'host:remote';
  const coach = { kind: 'coach' as const, agent: 'coordinator', sessionId: ORIGIN };
  await f.gateway.invoke('async_todo_upsert', {
    originSessionId: ORIGIN,
    items: [{ todoId: 'bad-goal', title: 'Short', goal: 'TODO' }],
    decidedBy: coach,
  });
  await assert.rejects(
    () => f.gateway.invoke('async_todo_dispatch', {
      originSessionId: ORIGIN,
      todoId: 'bad-goal',
      targetId,
      cwd: f.root,
      initiatedBy: coach,
    }),
    /占位词/,
  );

  // Enable requireTodoForDispatch: bare execution_submit is rejected, input.todos is accepted.
  f.gateway.config.workbench = {
    ...f.gateway.config.workbench,
    requireTodoForDispatch: true,
  };
  await assert.rejects(
    () => f.gateway.invoke('execution_submit', {
      originSessionId: ORIGIN,
      targetId,
      input: { prompt: 'bare prompt without todo', cwd: f.root },
      initiatedBy: coach,
    }),
    /Todo binding is required/,
  );
  const queued = await f.gateway.invoke('execution_submit', {
    originSessionId: ORIGIN,
    targetId,
    input: {
      prompt: 'supervisor queue context',
      cwd: f.root,
      todos: [
        { todoId: 'q-1', title: 'First step', goal: '完成第一阶段接口重构与测试验证' },
        { todoId: 'q-2', title: 'Second step', goal: '完成第二阶段文档同步与收口检查' },
      ],
    },
    initiatedBy: coach,
  }) as { jobId: string };
  assert.ok(queued.jobId);
  await driveToTerminal(f, queued.jobId, 'ok');
});
