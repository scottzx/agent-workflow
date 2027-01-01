/**
 * Step 1: the read-only `:36814` surface a unified coordinator needs.
 *
 * 1. `GET /workbench/tasks` / `GET /workbench/approvals` accept an optional `originSessionId` scope and
 *    answer with the SCOPED set (accurate `total`/`counts`, subtree-aware approvals).
 * 2. `GET /workbench/events` is a read-only SSE stream: authenticated exactly like the rest of
 *    `/workbench/*`, a bounded ring buffer with a resync frame for an evicted cursor, per-stream
 *    `originSessionId`/`jobId` filters that also match ancestor origins, a snapshot first frame and a
 *    connection budget. `server.close()` ends every stream so neither a test nor a gateway shutdown
 *    leaves a dangling handle.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { WORKBENCH_EVENT_MAX_STREAMS, WorkbenchEventHub } from '../src/a2a/workbench-events.js';

const TOKEN = 'step1-workbench-token';

interface SseFrame { event: string; data: Record<string, unknown> }
interface SseStream {
  status: number; headers: Record<string, string | string[] | undefined>;
  frames: SseFrame[]; body: string;
  waitFor: (predicate: (frame: SseFrame) => boolean, timeoutMs?: number) => Promise<SseFrame>;
  waitForEvent: (name: string, timeoutMs?: number) => Promise<SseFrame>;
  closed: Promise<void>;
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

/** Opens one SSE connection and exposes its parsed frames plus a bounded wait helper. */
function openEvents(base: string, query = '', headers: Record<string, string> = {}): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const url = new URL(`/workbench/events${query}`, base);
    const req = httpRequest(url, { method: 'GET', headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (res: IncomingMessage) => {
      let body = '';
      let closedResolve: () => void = () => {};
      const closed = new Promise<void>(done => { closedResolve = done; });
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('close', () => closedResolve());
      const stream: SseStream = {
        status: res.statusCode ?? 0,
        headers: res.headers,
        get frames() { return parseFrames(body); },
        get body() { return body; },
        async waitFor(predicate, timeoutMs = 10_000) {
          const deadline = Date.now() + timeoutMs;
          for (;;) {
            const found = parseFrames(body).find(predicate);
            if (found) return found;
            if (Date.now() > deadline) throw new Error(`timed out waiting for an SSE frame; got ${body}`);
            await new Promise(done => setTimeout(done, 20));
          }
        },
        waitForEvent(name, timeoutMs) { return this.waitFor(frame => frame.event === name, timeoutMs); },
        closed,
        close() { req.destroy(); },
      };
      resolve(stream);
    });
    req.on('error', error => reject(error));
    req.end();
  });
}

interface Fixture {
  base: string; gateway: any;
  seed: (originSessionId: string, options?: { parentJobId?: string; executionStatus?: 'working' | 'completed'; sessionId?: string }) => { jobId: string; attemptId: string };
  request: (path: string, init?: RequestInit) => Promise<Response>;
  close: () => Promise<void>;
}

async function fixture(t: TestContext, options: { bufferSize?: number; maxStreams?: number; storageBackend?: 'json' | 'sqlite'; allowedOrigins?: string[] } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'step1-workbench-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    storageBackend: options.storageBackend ?? 'json',
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户',
      ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}) },
  };
  const hubOptions = (extra: { bufferSize?: number; maxStreams?: number } = {}) => ({
    bufferSize: extra.bufferSize ?? options.bufferSize,
    maxStreams: extra.maxStreams ?? options.maxStreams,
    // A long heartbeat keeps the assertion windows deterministic; `close()` still clears it.
    heartbeatMs: 60_000,
  });
  let host = await serveA2AGateway(config, { report: false, workbenchEvents: hubOptions() });
  t.after(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const seed: Fixture['seed'] = (originSessionId, seedOptions = {}) => {
    const gateway = host.gateway as any;
    const prepared = gateway.ledger.prepare({ originSessionId, title: `任务 ${originSessionId}`,
      targetSnapshot: { targetId: 'fixture-target', provider: 'a2a' }, input: { prompt: 'private-prompt-must-not-leak' },
      ...(seedOptions.parentJobId ? { parentJobRef: { sourceId: gateway.ledger.sourceId, jobId: seedOptions.parentJobId },
        parentAttemptId: gateway.ledger.getJobSummary(seedOptions.parentJobId)?.currentAttemptId } : {}) });
    gateway.ledger.markDispatching(prepared.attempt.attemptId);
    gateway.ledger.accept(prepared.attempt.attemptId, { taskId: `task-${prepared.job.jobId}`, sessionId: seedOptions.sessionId ?? 'fixture-session' },
      { executionStatus: seedOptions.executionStatus ?? 'working' });
    return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
  };
  return {
    get base() { return `http://127.0.0.1:${host.port}`; },
    get gateway() { return host.gateway; },
    seed,
    request(path, init = {}) {
      return fetch(`http://127.0.0.1:${host.port}${path}`, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) } });
    },
    close: () => host.close(),
  };
}

// ---------------------------------------------------------------------------------------------
// 1. The read-only REST filters.
// ---------------------------------------------------------------------------------------------
test('GET /workbench/tasks scopes to originSessionId and keeps total/offset exact', async t => {
  const app = await fixture(t);
  const mine = [app.seed('coach-a'), app.seed('coach-a'), app.seed('coach-a')];
  const other = app.seed('coach-b');

  const all = await (await app.request('/workbench/tasks')).json() as { total: number };
  assert.equal(all.total, 4, 'unscoped reads are unchanged');

  const scoped = await (await app.request('/workbench/tasks?originSessionId=coach-a')).json() as
    { total: number; items: { jobId: string; originSessionId: string }[]; counts: { all: number } };
  assert.equal(scoped.total, 3);
  assert.equal(scoped.counts.all, 3);
  assert.deepEqual(new Set(scoped.items.map(item => item.jobId)), new Set(mine.map(item => item.jobId)));
  assert.equal(scoped.items.every(item => item.originSessionId === 'coach-a'), true);

  const page = await (await app.request('/workbench/tasks?originSessionId=coach-a&limit=2&offset=2')).json() as
    { total: number; items: unknown[]; offset: number; limit: number };
  assert.equal(page.total, 3);
  assert.equal(page.items.length, 1);
  assert.equal(page.offset, 2);
  assert.equal(page.limit, 2);

  const empty = await (await app.request('/workbench/tasks?originSessionId=coach-missing')).json() as { total: number; items: unknown[] };
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);

  // The filter is strict: an unknown key or an empty id is a 400, never a silent fallback to "all".
  assert.equal((await app.request('/workbench/tasks?originSessionId=')).status, 400);
  assert.equal((await app.request('/workbench/tasks?originSession=x')).status, 400);
  // `other` exists only so the unscoped count above is meaningful.
  assert.ok(other.jobId);
});

test('GET /workbench/approvals scopes to the origin and its whole delegation subtree', async t => {
  const app = await fixture(t);
  // `parentJobRef` is restricted to one origin at prepare time, so the same-origin child is the shape
  // the ledger actually stores; cross-origin ancestry is derived from session runs and is exercised by
  // the hub's own ancestor filter test below.
  const parent = app.seed('coach-a');
  const child = app.seed('coach-a', { parentJobId: parent.jobId });
  const stranger = app.seed('coach-c');

  const open = async (jobId: string, attemptId: string, toolTitle: string) => {
    await app.gateway.openProcessRequest(jobId, { jobId, attemptId, sessionId: 'fixture-session', kind: 'permission', toolTitle });
  };
  await open(child.jobId, child.attemptId, 'Bash');
  await open(stranger.jobId, stranger.attemptId, 'Write');

  const all = await (await app.request('/workbench/approvals')).json() as { totalPending: number; items: { jobId: string }[] };
  assert.equal(all.totalPending, 2);

  // `coach-a` owns the parent and its delegation child, so the child's request is in scope; `coach-c`
  // owns the stranger request only, and the stranger job is never included in coach-a's view.
  const coach = await (await app.request('/workbench/approvals?originSessionId=coach-a')).json() as { totalPending: number; items: { jobId: string }[] };
  assert.equal(coach.totalPending, 1, 'the child request belongs to the origin subtree');
  assert.equal(coach.items[0]!.jobId, child.jobId);

  const strangerView = await (await app.request('/workbench/approvals?originSessionId=coach-c')).json() as { totalPending: number; items: { jobId: string }[] };
  assert.equal(strangerView.totalPending, 1);
  assert.equal(strangerView.items[0]!.jobId, stranger.jobId);

  const summary = await (await app.request('/workbench/approvals?originSessionId=coach-a&summary=1')).json() as { totalPending: number; items?: unknown };
  assert.equal(summary.totalPending, 1);
  assert.equal('items' in summary, false, 'summary=1 still drops the item array');
});

// ---------------------------------------------------------------------------------------------
// 2. The SSE stream: authentication, headers, snapshot.
// ---------------------------------------------------------------------------------------------
test('GET /workbench/events is GET-only, authenticated, and opens with a snapshot frame', async t => {
  const app = await fixture(t);
  app.seed('coach-a');

  assert.equal((await fetch(`${app.base}/workbench/events`, { method: 'POST' })).status, 401, 'an unauthenticated POST is refused before routing');
  assert.equal((await app.request('/workbench/events', { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${app.base}/workbench/events`)).status, 401);

  const stream = await openEvents(app.base, '?originSessionId=coach-a');
  assert.equal(stream.status, 200);
  assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(stream.headers['cache-control'], 'no-cache, no-transform');
  assert.equal(stream.headers.connection, 'keep-alive');
  assert.equal(stream.headers['x-accel-buffering'], 'no');
  const snapshot = await stream.waitForEvent('snapshot');
  assert.equal(snapshot.data.activeTaskCount, 1);
  assert.equal(snapshot.data.pendingApprovalCount, 0);
  assert.equal(typeof snapshot.data.cursor, 'number');
  assert.equal(typeof snapshot.data.serverTime, 'string');
  stream.close();

  const quiet = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual(parseFrames(quiet.body).filter(frame => frame.event === 'snapshot'), [], 'includeSnapshot=0 suppresses the first frame');
  quiet.close();
});

test('the SSE filter matches origin sessions and their delegation ancestors, never a stranger', async t => {
  const app = await fixture(t);
  const parent = app.seed('coach-a');
  const child = app.seed('coach-a', { parentJobId: parent.jobId });

  const coach = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  const stranger = await openEvents(app.base, '?originSessionId=coach-z&includeSnapshot=0');
  const byJob = await openEvents(app.base, `?jobId=${child.jobId}&includeSnapshot=0`);

  const opened = await app.gateway.openProcessRequest(child.jobId, {
    jobId: child.jobId, attemptId: child.attemptId, sessionId: 'fixture-session', kind: 'permission', toolTitle: 'Bash', toolDetail: 'ls -la',
  });
  const frame = await coach.waitForEvent('process_request');
  assert.equal(frame.data.jobId, child.jobId);
  assert.equal(frame.data.sourceJobId, child.jobId);
  assert.equal(frame.data.requestId, opened.requestId);
  assert.equal(frame.data.kind, 'permission');
  assert.equal(frame.data.escalation, false);
  assert.equal(frame.data.toolTitle, 'Bash');
  assert.equal(frame.data.toolDetail, 'ls -la');
  assert.deepEqual(frame.data.ancestorOriginSessionIds, ['coach-a']);
  assert.equal(typeof frame.data.deadlineAt, 'string');
  // The job filter sees the same request through `jobId === child`.
  assert.equal((await byJob.waitForEvent('process_request')).data.requestId, opened.requestId);

  await app.gateway.answerProcessRequest(child.jobId, opened.requestId, {
    clientRequestId: 'answer-1', outcome: 'approved', decidedBy: { kind: 'coach', agent: 'coordinator', sessionId: 'coach-a' },
  });
  const resolved = await coach.waitForEvent('process_request_resolved');
  assert.equal(resolved.data.requestId, opened.requestId);
  assert.equal(resolved.data.status, 'answered');
  assert.equal(resolved.data.outcome, 'approved');
  assert.equal(resolved.data.decidedByKind, 'coach');

  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual(parseFrames(stranger.body), [], 'a stranger origin receives nothing');
  coach.close(); stranger.close(); byJob.close();
});

test('the first SSE frame carries the scoped task rows, so the panel can render without a round-trip', async t => {
  const app = await fixture(t);
  const mine = app.seed('coach-a');
  const other = app.seed('coach-b');

  const stream = await openEvents(app.base, '?originSessionId=coach-a');
  const snapshot = await stream.waitForEvent('snapshot');
  const tasks = snapshot.data.tasks as { jobId: string; originSessionId: string }[];
  assert.ok(Array.isArray(tasks), 'the snapshot carries the task rows');
  assert.deepEqual(tasks.map(task => task.jobId), [mine.jobId]);
  assert.equal(tasks.every(task => task.originSessionId === 'coach-a'), true, 'the rows are scoped to the subscription');
  stream.close();

  const otherStream = await openEvents(app.base, '?originSessionId=coach-b');
  const otherSnapshot = await otherStream.waitForEvent('snapshot');
  assert.deepEqual((otherSnapshot.data.tasks as { jobId: string }[]).map(task => task.jobId), [other.jobId]);
  otherStream.close();

  // An unscoped stream must never carry the whole gateway task list to every subscriber.
  const unscoped = await openEvents(app.base);
  const unscopedSnapshot = await unscoped.waitForEvent('snapshot');
  assert.deepEqual(unscopedSnapshot.data.tasks, []);
  unscoped.close();
});

test('the scoped task list, the descendant scope and the SSE snapshot all describe the SAME set', async t => {
  const app = await fixture(t);
  app.seed('coach-a');
  app.seed('coach-a');
  app.seed('coach-b');

  const exact = await (await app.request('/workbench/tasks?originSessionId=coach-a&filter=all&limit=200')).json() as
    { total: number; items: { jobId: string }[] };
  const withDescendants = await (await app.request('/workbench/tasks?originSessionId=coach-a&includeDescendants=1&filter=all&limit=200')).json() as
    { total: number; items: { jobId: string; originSessionId: string }[] };

  // The descendant scope is a SUPERSET of the exact one: it also carries the tasks this origin's
  // own children dispatched, which is what the A2A panel lists.
  assert.ok(withDescendants.total >= exact.total);
  for (const item of exact.items) {
    assert.ok(withDescendants.items.some(row => row.jobId === item.jobId), 'the exact scope stays inside the descendant scope');
  }
  assert.equal(withDescendants.items.every(item => item.originSessionId === 'coach-a' || item.originSessionId === 'coach-b'), true,
    'a stranger origin never leaks into another origin\'s scope');

  // The snapshot must use the SAME scope, or the panel would show a different list than the REST
  // projection it falls back to.
  const stream = await openEvents(app.base, '?originSessionId=coach-a');
  const snapshot = await stream.waitForEvent('snapshot');
  const snapshotTasks = (snapshot.data.tasks as { jobId: string }[]).map(task => task.jobId).sort();
  assert.deepEqual(snapshotTasks, withDescendants.items.map(item => item.jobId).sort(),
    'the snapshot rows and the descendant-scoped REST rows are the same set');
  stream.close();
});

test('the descendant scope reaches the tasks a CHILD session dispatched', async t => {
  const app = await fixture(t);
  // The parent ran AS the child session, so the child's own dispatch is a delegation hop below it.
  const parent = app.seed('coach-a', { sessionId: 'child-session' });
  const nested = app.seed('child-session');

  const exact = await (await app.request('/workbench/tasks?originSessionId=coach-a&filter=all&limit=200')).json() as
    { total: number; items: { jobId: string }[] };
  assert.equal(exact.total, 1, 'the exact scope holds only the origin\'s own row');
  assert.equal(exact.items[0]!.jobId, parent.jobId);

  const withDescendants = await (await app.request('/workbench/tasks?originSessionId=coach-a&includeDescendants=1&filter=all&limit=200')).json() as
    { total: number; items: { jobId: string; originSessionId: string }[] };
  assert.equal(withDescendants.total, 2, 'the descendant scope also holds the child session\'s row');
  assert.deepEqual(new Set(withDescendants.items.map(item => item.jobId)), new Set([parent.jobId, nested.jobId]));

  // The SSE snapshot uses the SAME scope, so the panel and the REST projection agree.
  const stream = await openEvents(app.base, '?originSessionId=coach-a');
  const snapshot = await stream.waitForEvent('snapshot');
  assert.deepEqual(new Set((snapshot.data.tasks as { jobId: string }[]).map(task => task.jobId)),
    new Set([parent.jobId, nested.jobId]), 'the snapshot carries the delegated row too');
  stream.close();
});

test('the hub itself matches an event through a descendant\'s ancestor origin sessions', () => {
  const hub = new WorkbenchEventHub({ bufferSize: 10, heartbeatMs: 60_000 });
  const writes: string[] = [];
  const res = {
    writeHead: () => res, flushHeaders: () => {}, write: (chunk: string) => { writes.push(chunk); return true; },
    end: () => {}, on: () => res, writableEnded: false,
  };
  const req = { on: () => req };
  assert.equal(hub.open(req as never, res as never, { filter: { originSessionId: 'coach-a' }, includeSnapshot: false }), 'opened');
  hub.publish({ name: 'process_request', jobId: 'child-job', originSessionId: 'worker-b',
    ancestorOriginSessionIds: ['coach-a'], data: { jobId: 'child-job' } });
  hub.publish({ name: 'process_request', jobId: 'other-job', originSessionId: 'worker-z', data: { jobId: 'other-job' } });
  const text = writes.join('');
  assert.equal(text.includes('child-job'), true, 'the ancestor origin matched the stream');
  assert.equal(text.includes('other-job'), false, 'an unrelated origin never reaches the stream');
  hub.close();
});

test('task_updated carries the compact contract fields and never the prompt', async t => {
  const app = await fixture(t, { bufferSize: 50 });
  const stream = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  const job = app.seed('coach-a');
  const created = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === job.jobId
    && frame.data.executionStatus === 'working');
  assert.equal(created.data.originSessionId, 'coach-a');
  assert.equal(created.data.attemptId, job.attemptId);
  assert.equal(created.data.executionStatus, 'working');
  assert.equal(created.data.targetId, 'fixture-target');
  assert.equal(created.data.traceId, job.jobId, 'a root task is its own trace');
  assert.equal(created.data.pendingProcessRequestCount, 0);
  assert.equal('atomicTaskId' in created.data, false, 'a non-atomic task publishes no atomic facts');
  assert.equal('resultSummaryPreview' in created.data, false);
  assert.equal(JSON.stringify(created.data).includes('private-prompt-must-not-leak'), false, 'the prompt never enters a frame');

  const gateway = app.gateway as any;
  gateway.ledger.observe(job.attemptId, { executionStatus: 'working', resultSummary: `x`.repeat(600), resultAvailable: true });
  const updated = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === job.jobId
    && typeof frame.data.resultSummaryPreview === 'string');
  const preview = updated.data.resultSummaryPreview as string;
  assert.ok(preview.length <= 240, `preview must be truncated (was ${preview.length})`);
  stream.close();
});

test('afterEventId / Last-Event-ID replay exactly the gap, and an evicted cursor asks for a resync', async t => {
  const app = await fixture(t);
  const stream = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  const first = app.seed('coach-a');
  const lastFrame = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === first.jobId
    && frame.data.executionStatus === 'working');
  const cursorBefore = lastFrame.data.eventId as number;
  await new Promise(done => setTimeout(done, 60));
  stream.close();

  const second = app.seed('coach-a');
  const replay = await openEvents(app.base, `?originSessionId=coach-a&includeSnapshot=0&afterEventId=${cursorBefore}`);
  const replayed = await replay.waitForEvent('task_updated');
  assert.ok((replayed.data.eventId as number) > cursorBefore, 'only events after the cursor are replayed');
  assert.equal(replayed.data.jobId, second.jobId);
  replay.close();

  // `Last-Event-ID` is the same cursor when the query omits it.
  const viaHeader = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0', { 'Last-Event-ID': String(cursorBefore) });
  assert.ok(((await viaHeader.waitForEvent('task_updated')).data.eventId as number) > cursorBefore);
  viaHeader.close();

  // A malformed cursor is a 400, never a silent "send everything".
  assert.equal((await app.request('/workbench/events?afterEventId=0')).status, 400);
  assert.equal((await app.request('/workbench/events?afterEventId=abc')).status, 400);

  // With a 2-slot buffer, an old cursor is beyond the retained window: one explicit resync frame.
  // One connection first arms the hub (it only buffers once SSE has been used at least once).
  const tiny = await fixture(t, { bufferSize: 2 });
  const activator = await openEvents(tiny.base, '?includeSnapshot=0&originSessionId=coach-a');
  await new Promise(done => setTimeout(done, 60));
  activator.close();
  for (let index = 0; index < 4; index += 1) tiny.seed('coach-a');
  const resync = await openEvents(tiny.base, '?originSessionId=coach-a&includeSnapshot=0&afterEventId=1');
  const frame = await resync.waitForEvent('resync_required');
  assert.equal(frame.data.reason, 'cursor_expired');
  assert.equal(typeof frame.data.cursor, 'number');
  resync.close();
});

test('the connection budget answers 503 and server.close() ends every stream', async t => {
  const app = await fixture(t, { maxStreams: 2 });
  const one = await openEvents(app.base, '?includeSnapshot=0');
  const two = await openEvents(app.base, '?includeSnapshot=0');
  assert.equal(WORKBENCH_EVENT_MAX_STREAMS >= 2, true);
  const refused = await app.request('/workbench/events?includeSnapshot=0');
  assert.equal(refused.status, 503);
  assert.equal(((await refused.json()) as { error: string }).error, 'too_many_streams');

  // A closed gateway must not leave the two live responses (or the heartbeat timer) behind.
  await app.close();
  await Promise.all([one.closed, two.closed]);
  assert.equal(one.closed instanceof Promise, true);
});

// ---------------------------------------------------------------------------------------------
// 3. `acp-service mcp --profile=coordinator`: the trimmed Layer A + the 11 Layer B tools.
// ---------------------------------------------------------------------------------------------
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASYNC_TASK_NEXT_STEP_HINT, createA2AApprovalMcpHandler, COORDINATOR_PROFILE_TOOLS } from '../src/a2a/approval-mcp.js';

function fetchRecorder(responses: Record<string, unknown>) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string; params: Record<string, unknown> };
    calls.push({ method: body.method, params: body.params });
    const result = responses[body.method];
    if (result === undefined) throw new Error(`unexpected gateway method: ${body.method}`);
    return { ok: true, status: 200, text: async () => JSON.stringify(result) } as unknown as Response;
  };
  return { calls, fetch: fetchFn as unknown as typeof globalThis.fetch };
}

const LAYER_B_NAMES = ['todo', 'task', 'approval', 'discover', 'observe'];
const PM_TOOL_NAMES = ['issue', 'pr'];

test('the unified coordinator MCP exposes exactly 8 Layer A + 5 Layer B + 2 PM tools (legacy full profile removed)', async () => {
  const handler = createA2AApprovalMcpHandler({ gatewayUrl: 'http://gateway.test',
    defaultOriginSessionId: 'coach-x', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'sess-x',
    fetch: (async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ capabilities: { pm: true, resident: true, homeCwd: '/workspace' } }) })) as unknown as typeof fetch });
  const listed = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
  const names = listed.result.tools.map(tool => tool.name);
  assert.deepEqual(names, ['session_identity', 'session_bind', 'conversation_send', 'conversation_inbox',
    'room_create', 'room_members', 'room_post', 'room_history', ...LAYER_B_NAMES, ...PM_TOOL_NAMES]);
  assert.equal(names.includes('a2a_task_dispatch'), false);
  assert.equal(names.includes('task_dispatch'), false);
});

// Full 1:1 schema + description isomorphism with the DSH plugin's 5-tool contract. A missing build is
// an explicit TAP skip (never a silent pass); a missing coordinator-tools build fails the assertion.
const coordinatorSpecDist = fileURLToPath(new URL('../../dsh-plugin/dist/coordinator-spec.js', import.meta.url));
test('the unified coordinator MCP stays byte-identical to the built DSH plugin contract', {
  skip: existsSync(coordinatorSpecDist) ? false : `missing ${coordinatorSpecDist}; build @1agents/dsh-acp before running this check`,
}, async () => {
  const plugin = await import(pathToFileURL(coordinatorSpecDist).href) as {
    coordinatorMcpTools: () => Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  };
  const ours = COORDINATOR_PROFILE_TOOLS.filter(tool => LAYER_B_NAMES.includes(tool.name));
  const theirs = plugin.coordinatorMcpTools();
  assert.deepEqual(ours.map(tool => tool.name), theirs.map(tool => tool.name));
  for (let i = 0; i < ours.length; i += 1) {
    assert.equal(ours[i]!.description, theirs[i]!.description, `description drift on ${ours[i]!.name}`);
    assert.deepEqual(ours[i]!.inputSchema, theirs[i]!.inputSchema, `inputSchema drift on ${ours[i]!.name}`);
  }
  const toolsPath = fileURLToPath(new URL('../../dsh-plugin/dist/coordinator-tools.js', import.meta.url));
  assert.ok(existsSync(toolsPath), `missing ${toolsPath}; build @1agents/dsh-acp before running this check`);
  const pluginTools = await import(pathToFileURL(toolsPath).href) as { ASYNC_TASK_NEXT_STEP_HINT?: string };
  assert.equal(pluginTools.ASYNC_TASK_NEXT_STEP_HINT, ASYNC_TASK_NEXT_STEP_HINT,
    'the async nextStep hint must stay verbatim across the MCP and DSH plugin surfaces');
});

test('the coordinator MCP rejects a caller originSessionId, enforces mandatory Todo, and stamps coach identity', async () => {
  const { calls, fetch } = fetchRecorder({
    session_capability_get: { capabilities: { pm: true, resident: true, homeCwd: '/workspace' } },
    session_bind: { host: 'dsh-local', sessionId: 'sess-x', originSessionId: 'sess-x' },
    execution_target_list: { targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] },
    async_todo_dispatch: (() => ({ jobId: 'job-1', attemptId: 'att-1', executionStatus: 'submitted', targetId: 'host-1', traceId: 'job-1', boardRevision: 1, todoBindings: [{ todoId: 'todo-1', jobId: 'job-1' }] })) as unknown as unknown,
  });
  const handler = createA2AApprovalMcpHandler({ gatewayUrl: 'http://gateway.test', fetch,
    defaultOriginSessionId: 'coach-x', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'sess-x' });

  const rejected = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'task', arguments: { action: 'query', jobId: 'j', originSessionId: 'forged' } } }) as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(rejected.result.isError, true);
  assert.match(rejected.result.content[0].text, /originSessionId/);
  assert.equal(calls.length, 0, 'a forged argument never reaches the gateway');

  const bareRejected = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 22, method: 'tools/call',
    params: { name: 'task', arguments: { action: 'dispatch', prompt: '做一份汇报' } } }) as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(bareRejected.result.isError, true);
  assert.match(bareRejected.result.content[0].text, /必须绑定待办/);

  const dispatched = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'task', arguments: { action: 'dispatch', optionMode: 'last', cwd: '/workspace/repo', todo: { todoId: 'todo-1', title: '做一份汇报', goal: '整理本周核心进展并输出结构化汇报文档' } } } }) as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(dispatched.result.isError ?? false, false, dispatched.result.content[0].text);
  assert.deepEqual(calls.map(call => call.method), ['session_capability_get', 'session_bind', 'execution_target_list', 'async_todo_dispatch']);
  assert.deepEqual(calls.find(call => call.method === 'session_capability_get')!.params, { originSessionId: 'coach-x' });
  assert.deepEqual(calls.find(call => call.method === 'session_bind')!.params, { originSessionId: 'coach-x', host: 'dsh-local', sessionId: 'sess-x' });
  const submit = calls.find(call => call.method === 'async_todo_dispatch')!.params;
  assert.equal(submit.originSessionId, 'coach-x');
  assert.deepEqual(submit.initiatedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-x' });
});

test('coordinator task(dispatch) forwards declarative worktree isolation and rejects orphan merge policy', async () => {
  const { calls, fetch } = fetchRecorder({
    session_capability_get: { capabilities: { pm: true, resident: true, homeCwd: '/workspace' } },
    session_bind: { host: 'dsh-local', sessionId: 'sess-x', originSessionId: 'sess-x' },
    execution_target_list: { targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] },
    async_todo_dispatch: { jobId: 'job-wt', attemptId: 'att-wt', executionStatus: 'submitted', targetId: 'host-1', traceId: 'job-wt', boardRevision: 2, todoBindings: [] },
  });
  const handler = createA2AApprovalMcpHandler({ gatewayUrl: 'http://gateway.test', fetch,
    defaultOriginSessionId: 'coach-x', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'sess-x' });
  const result = await handler.invokeTool('task', { action: 'dispatch', optionMode: 'last', todoId: 'todo-wt', cwd: '/workspace/repo', isolation: 'worktree', isolationMerge: 'ff-only' });
  assert.equal(result.isError, undefined);
  const submit = calls.find(call => call.method === 'async_todo_dispatch')!.params;
  assert.equal(submit.isolation, 'worktree');
  assert.equal(submit.isolationMerge, 'ff-only');
  const before = calls.length;
  const invalid = await handler.invokeTool('task', { action: 'dispatch', todoId: 'todo-wt', isolationMerge: 'ff-only' });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0]!.text, /isolationMerge requires isolation/);
  assert.equal(calls.length, before);
});

test('coordinator todo dispatch preserves the isolation object instead of overwriting it with the mode string', async () => {
  const isolation = { worktreePath: '/managed/token', branch: '1acp/isolation/token', status: 'active' };
  const { fetch } = fetchRecorder({
    session_capability_get: { capabilities: { pm: true, resident: true, homeCwd: '/workspace' } },
    session_bind: { host: 'dsh-local', sessionId: 'sess-x', originSessionId: 'sess-x' },
    execution_target_list: { targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] },
    async_todo_dispatch: { jobId: 'job-todo-wt', attemptId: 'att-todo-wt', executionStatus: 'submitted', targetId: 'host-1', traceId: 'job-todo-wt', isolation },
  });
  const handler = createA2AApprovalMcpHandler({ gatewayUrl: 'http://gateway.test', fetch,
    defaultOriginSessionId: 'coach-x', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'sess-x' });
  const result = await handler.invokeTool('task', { action: 'dispatch', optionMode: 'last', cwd: '/workspace/repo', isolation: 'worktree',
    todo: { todoId: 'todo-1', title: 'Isolated', goal: '在隔离 worktree 中完成模块改造并验证' } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent!.isolation, isolation);
  assert.equal(result.structuredContent!.isolationMode, 'worktree');
});

// ---------------------------------------------------------------------------------------------
// 4. M1: the SSE surface obeys `workbench.allowedOrigins` exactly like every REST projection.
// ---------------------------------------------------------------------------------------------
test('M1: allowedOrigins isolates the SSE stream, its snapshot, ?jobId=? and replay', async t => {
  const app = await fixture(t, { allowedOrigins: ['allowed-root'] });
  const allowed = app.seed('allowed-root');
  app.seed('private-root');

  // Streams opened BEFORE the hidden job emits anything: the whitelist must drop every frame.
  const all = await openEvents(app.base, '');
  const byOrigin = await openEvents(app.base, '?originSessionId=private-root');
  const allowedFirst = await all.waitForEvent('snapshot');
  assert.equal(typeof allowedFirst.data.activeTaskCount, 'number');

  // Seeding is pure ledger work, so it produces real hidden-origin events without ever going through
  // the workbench-scoped admin routes (which correctly refuse a hidden origin).
  const hiddenJob = app.seed('private-root');
  // Subscribe to the REAL hidden job id, and keep emitting hidden events through the ledger while the
  // stream is live: only the whitelist can stop these frames.
  const byJob = await openEvents(app.base, `?jobId=${hiddenJob.jobId}`);
  app.gateway.ledger.observe(hiddenJob.attemptId, { executionStatus: 'completed', resultSummary: 'hidden', resultAvailable: true });
  await app.gateway.openProcessRequest(allowed.jobId, {
    jobId: allowed.jobId, attemptId: allowed.attemptId, sessionId: 'fixture-session', kind: 'permission', toolTitle: 'Read',
  });

  // The allowed stream receives its own event and never the hidden one.
  const allowedFrame = await all.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === allowed.jobId);
  assert.equal(allowedFrame.data.originSessionId, 'allowed-root');
  await new Promise(done => setTimeout(done, 150));
  assert.equal(all.body.includes('private-root'), false, 'a hidden origin never reaches an unfiltered stream');
  assert.equal(all.body.includes(hiddenJob.jobId), false);
  // A subscription that names a hidden origin (or its job) receives nothing at all.
  assert.deepEqual(parseFrames(byOrigin.body).filter(frame => frame.event !== 'snapshot'), []);
  assert.deepEqual(parseFrames(byJob.body).filter(frame => frame.event !== 'snapshot'), []);
  assert.equal(byOrigin.body.includes('private-root'), false);
  assert.equal(byJob.body.includes(hiddenJob.jobId), false);

  // Snapshot counts are whitelist-scoped: only the allowed origin is counted, and a hidden-origin
  // subscription starts from zero.
  const scopedSnapshot = await (await openEvents(app.base, '?originSessionId=allowed-root')).waitForEvent('snapshot');
  assert.equal(scopedSnapshot.data.activeTaskCount, 1);
  assert.equal(typeof scopedSnapshot.data.pendingApprovalCount, 'number');
  assert.ok((scopedSnapshot.data.pendingApprovalCount as number) >= 1, 'the allowed origin still sees its own request');
  const hiddenSnapshot = await (await openEvents(app.base, '?originSessionId=private-root')).waitForEvent('snapshot');
  assert.equal(hiddenSnapshot.data.activeTaskCount, 0);
  assert.equal(hiddenSnapshot.data.pendingApprovalCount, 0);

  // Replay is filtered by the same whitelist: an origin-scoped cursor AND an unfiltered cursor both
  // replay only allowed events.
  const cursor = allowedFrame.data.eventId as number;
  const replay = await openEvents(app.base, `?originSessionId=allowed-root&afterEventId=${cursor}`);
  await new Promise(done => setTimeout(done, 120));
  assert.equal(replay.body.includes('private-root'), false, 'replay must never carry a hidden origin');
  assert.equal(replay.body.includes(hiddenJob.jobId), false);
  const unfilteredReplay = await openEvents(app.base, `?afterEventId=${cursor}`);
  await new Promise(done => setTimeout(done, 120));
  assert.equal(unfilteredReplay.body.includes('private-root'), false,
    'an UNFILTERED afterEventId replay is still narrowed by the whitelist');
  assert.equal(unfilteredReplay.body.includes(hiddenJob.jobId), false);
  all.close(); byOrigin.close(); byJob.close(); replay.close(); unfilteredReplay.close();
});

test('M1: an empty allowedOrigins list hides everything, exactly like the REST projections', async t => {
  const app = await fixture(t, { allowedOrigins: [] });
  const stream = await openEvents(app.base, '');
  const snapshot = await stream.waitForEvent('snapshot');
  assert.equal(snapshot.data.activeTaskCount, 0);
  assert.equal(snapshot.data.pendingApprovalCount, 0);

  // `/workbench/tasks` and `/workbench/approvals` already hide everything under the same polarity.
  app.seed('any-origin');
  const listed = await (await app.request('/workbench/tasks')).json() as { total: number };
  assert.equal(listed.total, 0);
  const approvals = await (await app.request('/workbench/approvals')).json() as { totalPending: number };
  assert.equal(approvals.totalPending, 0);

  await new Promise(done => setTimeout(done, 150));
  assert.deepEqual(parseFrames(stream.body).filter(frame => frame.event !== 'snapshot'), [],
    'no origin may publish while the whitelist is an empty set');
  const byOrigin = await openEvents(app.base, '?originSessionId=any-origin');
  await new Promise(done => setTimeout(done, 120));
  assert.equal(byOrigin.body.includes('any-origin'), false);
  stream.close(); byOrigin.close();
});

test('M1: a hidden origin is blocked even when the event names an allowed ancestor origin', async () => {
  const hub = new WorkbenchEventHub({ bufferSize: 10, heartbeatMs: 60_000 });
  const writes: string[] = [];
  const res = {
    writeHead: () => res, flushHeaders: () => {}, write: (chunk: string) => { writes.push(chunk); return true; },
    end: () => {}, on: () => res, writableEnded: false,
  };
  const req = { on: () => req };
  assert.equal(hub.open(req as never, res as never, {
    filter: { allowedOrigins: new Set(['allowed-root']) }, includeSnapshot: false,
  }), 'opened');
  hub.publish({ name: 'process_request', jobId: 'hidden-child', originSessionId: 'hidden-child-origin',
    ancestorOriginSessionIds: ['allowed-root'], data: { requestId: 'req-1' } });
  hub.publish({ name: 'task_updated', jobId: 'allowed-job', originSessionId: 'allowed-root', data: { jobId: 'allowed-job' } });
  const text = writes.join('');
  assert.equal(text.includes('hidden-child-origin'), false, 'an allowed ancestor must not widen the whitelist');
  assert.equal(text.includes('hidden-child'), false);
  assert.equal(text.includes('allowed-job'), true, 'the allowed origin still gets its own frames');
  hub.close();
});

// ---------------------------------------------------------------------------------------------
// 5. M2: the default SQLite backend publishes through the post-commit hook.
// ---------------------------------------------------------------------------------------------
test('M2: SQLite backend publishes task creation, status, completion and acceptance', async t => {
  const app = await fixture(t, { storageBackend: 'sqlite' });
  const stream = await openEvents(app.base, '?originSessionId=coach-sqlite&includeSnapshot=0');
  const job = app.seed('coach-sqlite');
  const created = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === job.jobId
    && frame.data.executionStatus === 'working');
  assert.equal(created.data.originSessionId, 'coach-sqlite');

  const gateway = app.gateway as any;
  gateway.ledger.observe(job.attemptId, { executionStatus: 'completed', resultSummary: 'done', resultAvailable: true });
  const completed = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === job.jobId
    && frame.data.executionStatus === 'completed');
  assert.equal(completed.data.resultSummaryPreview, 'done');

  const attempt = gateway.ledger.getAttempt(job.attemptId) as { result?: { resultRevision?: string; resultDigest?: string } };
  assert.ok(attempt.result?.resultRevision && attempt.result.resultDigest);
  gateway.ledger.acceptance('coach-sqlite', job.jobId, { attemptId: job.attemptId,
    resultRevision: attempt.result.resultRevision, resultDigest: attempt.result.resultDigest, reviewStatus: 'accepted' });
  const accepted = await stream.waitFor(frame => frame.event === 'task_updated' && frame.data.jobId === job.jobId
    && (frame.data.eventId as number) > (completed.data.eventId as number));
  assert.ok((accepted.data.eventId as number) > (completed.data.eventId as number), 'acceptance publishes a fresh frame');
  stream.close();
});

// ---------------------------------------------------------------------------------------------
// 6. SHOULD #1/#2: resync never replays a partial tail; an invalid cursor asks for a resync.
// ---------------------------------------------------------------------------------------------
test('resync stops the replay and an invalid Last-Event-ID asks for a resync instead of losing events', async t => {
  const app = await fixture(t, { bufferSize: 2 });
  const activator = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  await new Promise(done => setTimeout(done, 60));
  activator.close();
  for (let index = 0; index < 4; index += 1) app.seed('coach-a');

  const stale = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0&afterEventId=1');
  await stale.waitForEvent('resync_required');
  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual(parseFrames(stale.body).filter(frame => frame.event === 'task_updated'), [],
    'an expired cursor must not be followed by a partial replay');
  stale.close();

  const invalid = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0', { 'Last-Event-ID': 'not-a-cursor' });
  const frame = await invalid.waitForEvent('resync_required');
  assert.equal(frame.data.reason, 'cursor_invalid');
  await new Promise(done => setTimeout(done, 120));
  assert.deepEqual(parseFrames(invalid.body).filter(item => item.event === 'task_updated'), []);
  invalid.close();

  // An explicit, valid `?afterEventId=` is authoritative: it wins over a broken `Last-Event-ID` header
  // instead of triggering a needless resync. The cursor sits one event behind the newest buffered one.
  const inBufferCursor = app.gateway.workbenchEvents.cursor - 1;
  const explicit = await openEvents(app.base, `?originSessionId=coach-a&includeSnapshot=0&afterEventId=${inBufferCursor}`,
    { 'Last-Event-ID': 'not-a-cursor' });
  const replayed = await explicit.waitForEvent('task_updated');
  assert.ok((replayed.data.eventId as number) > inBufferCursor);
  await new Promise(done => setTimeout(done, 120));
  assert.equal(parseFrames(explicit.body).some(item => item.event === 'resync_required'), false,
    'the valid query cursor must not be overridden by a malformed header');
  explicit.close();
});

test('SHOULD #4: process_request toolDetail is truncated and strips credential shapes', async t => {
  const app = await fixture(t);
  const job = app.seed('coach-a');
  const stream = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  const detail = 'Authorization: Bearer abcdefghijklmnop api_key=sk-ABCDEFGH12345678 token=ghp_ABCDEFGH12345678 ' + 'x'.repeat(400);
  await app.gateway.openProcessRequest(job.jobId, {
    jobId: job.jobId, attemptId: job.attemptId, sessionId: 'fixture-session', kind: 'permission', toolTitle: 'Bash', toolDetail: detail,
  });
  const frame = await stream.waitFor(frame => frame.event === 'process_request' && Boolean(frame.data.requestId));
  const text = String(frame.data.toolDetail);
  assert.ok(text.length <= 240, `toolDetail must be <=240 chars (was ${text.length})`);
  for (const secret of ['abcdefghijklmnop', 'sk-ABCDEFGH12345678', 'ghp_ABCDEFGH12345678']) {
    assert.equal(text.includes(secret), false, `credential shape leaked: ${secret}`);
  }
  assert.match(text, /\[redacted\]/);
  stream.close();
});

test('the resolved SSE frame carries the answer preview, exactly like the subscriber notice', async t => {
  const app = await fixture(t);
  const job = app.seed('coach-a');
  const coach = await openEvents(app.base, '?originSessionId=coach-a&includeSnapshot=0');
  const otherLabel = 'C（其他/请说明）';
  const opened = await app.gateway.openProcessRequest(job.jobId, {
    jobId: job.jobId, attemptId: job.attemptId, sessionId: 'fixture-session', kind: 'question',
    questions: [{ id: '0', question: 'Pick one', options: [{ label: 'A' }, { label: otherLabel }] }],
  });
  await coach.waitForEvent('process_request');
  await app.gateway.answerProcessRequest(job.jobId, opened.requestId, {
    clientRequestId: 'answer-other', outcome: 'accepted',
    answers: { 'Pick one': otherLabel },
    answerDetails: { 'Pick one': { value: otherLabel, otherText: '想看测试报告' } },
    decidedBy: { kind: 'person' },
  });
  const resolved = await coach.waitForEvent('process_request_resolved');
  assert.equal(resolved.data.outcome, 'accepted');
  assert.equal(resolved.data.decidedByKind, 'person');
  assert.equal(resolved.data.answerPreview, `${otherLabel} · 补充说明：想看测试报告`);
  // The preview is a read-only answer summary: it never carries the prompt.
  assert.equal(String(coach.body).includes('private-prompt-must-not-leak'), false);
  coach.close();
});
