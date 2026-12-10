/**
 * PR-T3: the read-only telemetry HTTP routes and the aggregation behind them.
 *
 * Every assertion here is falsifiable against the pre-PR-T3 tree: the three routes did not exist (404),
 * `summarizeTraceTopology` / `aggregateSessionSpectrum` did not exist, and an empty trace published
 * `totalCostUsd: 0` instead of omitting it (the PR-T2 CR S6 finding).
 *
 * The privacy assertions are the important half: the routes must expose identifiers, counts, money and
 * timestamps ONLY. A prompt, a tool argument, a cookie or a credential appearing anywhere in the JSON is
 * a failure, not a warning.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import {
  aggregateSessionSpectrum, compareTraceSummaryRecency, projectTraceTopology, sanitizeTopologyEdge,
  summarizeSessionSpectrum, summarizeTraceTopology,
  type SessionRoleProfile, type SessionSpectrum, type TraceSummary,
} from '../src/execution/topology-telemetry.js';
import type { LedgerAttempt, LedgerJob } from '../src/execution/ledger.js';

const token = '{{SECRET_pt3wbtok}}';

/** Money is summed as float dollars; compare at nanodollar precision instead of by bit equality. */
function assertUsd(actual: unknown, expected: number, message?: string): void {
  assert.equal(typeof actual, 'number', message ?? 'expected a USD number');
  assert.ok(Math.abs((actual as number) - expected) < 1e-9,
    `${message ?? 'USD mismatch'}: ${String(actual)} !== ${expected}`);
}

/** The privacy canaries: none of these may ever appear in a telemetry response body. */
const PROMPT_TEXT = 'PRIVATE-PROMPT-do-not-leak';
const TOOL_ARG = 'PRIVATE-TOOL-ARG-do-not-leak';
const COOKIE_VALUE = 'PRIVATE-COOKIE-do-not-leak';
const ENV_VALUE = 'PRIVATE-ENV-do-not-leak';
const BEARER = 'PRIVATE-BEARER-do-not-leak';

interface Fixture {
  request: (path: string, init?: RequestInit, credential?: string | null) => Promise<Response>;
  gateway: () => any;
  close: () => Promise<void>;
}

/**
 * A real gateway over a real HTTP socket, with jobs seeded straight into the ledger.
 *
 * The seeding deliberately records a hostile attempt `input` (prompt, tool args, cookie, env, bearer):
 * the routes read the ledger, so this is the strongest available proof that the projection never
 * reaches into `attempt.input`.
 *
 * `sessionTimeline.sessionsDir` is pinned to an EMPTY temp directory. Without it the projection's
 * display enrichment performs the reader's all-host search for every seeded session id, which walks
 * the host's real DSH/Claude/Codex stores — that made these route tests take seconds each and let a
 * developer's local session count decide whether they passed. Pinning it keeps the fixture hermetic and
 * makes the per-request work bound (edge reads, projection passes) the only variable under test.
 */
async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'telemetry-routes-'));
  const sessionsDirectory = join(root, 'sessions');
  await mkdir(sessionsDirectory, { recursive: true });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token, reviewerId: 'local-owner', reviewerName: '本机用户' },
    sessionTimeline: { sessionsDir: sessionsDirectory },
  };
  let host = await serveA2AGateway(config, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  return {
    request: (path, init = {}, credential = token) => fetch(`http://127.0.0.1:${host.port}${path}`, {
      ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
    }),
    gateway: () => host.gateway,
    close: async () => { await host.close(); },
  };
}

/** Record one completed attempt with a full clock and the hostile input payload. */
function seedAttempt(gateway: any, input: {
  originSessionId: string; title: string; traceId?: string; executorSession: string;
  startMs: number; endMs: number; tokens?: number; costUsd?: number; jobId?: string;
  parentJobId?: string; parentAttemptId?: string;
}): { jobId: string; attemptId: string } {
  const ledger = gateway.ledger;
  const prepared = ledger.prepare({
    originSessionId: input.originSessionId, title: input.title,
    targetSnapshot: { targetId: 'delivery', provider: 'resident_role', roleId: 'delivery' },
    // Everything below is an attempt to smuggle non-telemetry data into the projection.
    input: { prompt: PROMPT_TEXT, toolArguments: { command: TOOL_ARG }, cookie: COOKIE_VALUE,
      env: { SECRET: ENV_VALUE }, authorization: `Bearer ${BEARER}` },
    ...(input.traceId ? { traceId: input.traceId } : {}),
    ...(input.jobId ? { jobId: input.jobId } : {}),
    ...(input.parentJobId ? { parentJobRef: { sourceId: ledger.sourceId, jobId: input.parentJobId },
      ...(input.parentAttemptId ? { parentAttemptId: input.parentAttemptId } : {}) } : {}),
  });
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'resident_role', sessionId: input.executorSession,
    runId: attemptId }, { executionStatus: 'working', checkedAt: new Date(input.startMs).toISOString() });
  ledger.recordAttemptTiming(attemptId, { workingStartedAt: new Date(input.startMs).toISOString() });
  ledger.observe(attemptId, {
    executionStatus: 'completed', checkedAt: new Date(input.endMs).toISOString(),
    ...(input.tokens !== undefined || input.costUsd !== undefined ? { metrics: {
      ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
      ...(input.costUsd === undefined ? {} : { costUsd: input.costUsd }),
      sampledAt: new Date(input.endMs).toISOString(),
    } } : {}),
  });
  ledger.recordAttemptTiming(attemptId, { terminalAt: new Date(input.endMs).toISOString() });
  return { jobId: prepared.job.jobId, attemptId };
}

// -------------------------------------------------------------------------------------------------
// The three routes: 200 / 404 / 405, auth, and read-only behaviour
// -------------------------------------------------------------------------------------------------

test('PR-T3: GET /workbench/telemetry/traces lists recent trace summaries, newest activity first', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  // Anchor to the real clock: the ledger stamps `preparedAt` itself, so a fabricated past timestamp
  // would make the projected trace clock run backwards.
  const base = Date.now();
  // An older trace and a newer one, so ordering is a real assertion rather than a single-row tautology.
  const older = seedAttempt(gateway, { originSessionId: 'S_router', title: 'older', executorSession: 'S_exec_old',
    startMs: base, endMs: base + 4_000, tokens: 100, costUsd: 0.001 });
  const newer = seedAttempt(gateway, { originSessionId: 'S_router', title: 'newer', executorSession: 'S_exec_new',
    startMs: base + 60_000, endMs: base + 66_000, tokens: 250, costUsd: 0.0025 });

  const response = await f.request('/workbench/telemetry/traces');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.total, 2, 'both traces are known');
  assert.equal(body.limit, 50, 'the default limit is reported so the page can explain truncation');
  assert.deepEqual(body.traces.map((trace: any) => trace.traceId), [newer.jobId, older.jobId],
    'the newer trace leads');

  const newest = body.traces[0];
  assert.equal(newest.jobs, 1);
  assert.equal(newest.attempts, 1);
  assert.equal(newest.maxConcurrency, 1);
  assert.equal(newest.shape, 'single_hop');
  assert.equal(newest.totalTokens, 250);
  assert.equal(newest.totalCostUsd, 0.0025);
  // Two sessions take part: the origin that dispatched and the executor that ran it.
  assert.equal(newest.sessions, 2);
  assert.equal(newest.openAttempts, 0);
  // The list row is the projection's own numbers, not a second computation: assert that agreement
  // rather than re-deriving the clock from the seed (the ledger stamps preparedAt itself).
  const expected = summarizeTraceTopology(await gateway.projectTraceTopology(newer.jobId));
  assert.deepEqual(newest, JSON.parse(JSON.stringify(expected)),
    'the list row must equal summarizeTraceTopology(projectTraceTopology(traceId))');
  assert.ok(Date.parse(newest.startedAt) <= Date.parse(newest.endedAt), 'the trace clock is ordered');
  assert.ok(newest.traceWallMs !== undefined && newest.traceWallMs >= 0, 'a closed trace has a non-negative wall clock');
  // A single-hop trace routed nothing out: the summary must not invent a speedup.
  assert.equal('parallelSpeedup' in newest, false);
  assert.equal('costSpeedup' in newest, false);
});

/**
 * PR-T5 regression: `?limit` must rank by the trace's own business activity, never by `job.updatedAt`.
 *
 * The defect: `telemetryTraceActivity` used `job.updatedAt`, which the background reconcile poll bumps
 * every time it re-observes a task — including a task that has not moved for an hour. An old, still-open
 * `single_hop` job whose `updatedAt` had just been refreshed therefore outranked a genuinely newer
 * multi-hop trace, so `?limit=8` (the real workbench page) hid the newest work and the list contradicted
 * `compareTraceSummaryRecency`, which orders on `endedAt → lastEdgeAt → startedAt`.
 *
 * Falsifiability: the old implementation ranks `trace-old` first (its `updatedAt` is the LATEST value in
 * the ledger) and projects only that one trace, so `?limit=1` returns `trace-old`. This test asserts the
 * opposite, so it fails on the pre-fix tree and passes only when the ranking reads the write-once attempt
 * anchors instead.
 */
test('PR-T5: a reconcile-polluted job.updatedAt cannot outrank a genuinely newer trace', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  // An OLD single-hop trace that finished over an hour ago.
  const stale = seedAttempt(gateway, { originSessionId: 'S_router', title: 'stale-single-hop', executorSession: 'S_exec',
    startMs: base - 3_600_000, endMs: base - 3_540_000 });
  // A GENUINELY newer multi-hop trace: a coordinator that fanned out to two workers a minute ago.
  const parent = seedAttempt(gateway, { originSessionId: 'S_pm', title: 'fresh-parent', executorSession: 'S_pm_exec',
    startMs: base - 120_000, endMs: base - 90_000 });
  seedAttempt(gateway, { originSessionId: 'S_pm', title: 'fresh-child-a', executorSession: 'S_worker_a',
    startMs: base - 100_000, endMs: base - 60_000, traceId: parent.jobId, parentJobId: parent.jobId, parentAttemptId: parent.attemptId });
  seedAttempt(gateway, { originSessionId: 'S_pm', title: 'fresh-child-b', executorSession: 'S_worker_b',
    startMs: base - 100_000, endMs: base - 70_000, traceId: parent.jobId, parentJobId: parent.jobId, parentAttemptId: parent.attemptId });

  // The reconcile poll: re-observing the STALE job records an event, which is exactly what bumps
  // `job.updatedAt` (see `JobLedger.event`). No attempt timing, status or result changes.
  const staleAttempt = gateway.ledger.getAttempt(stale.attemptId);
  assert.equal(staleAttempt.executionStatus, 'completed');
  const updatedBefore = gateway.ledger.readonlyState().jobs[stale.jobId].updatedAt;
  gateway.ledger.processEvent(stale.jobId, stale.attemptId, 'attempt.reconciled', { observedAt: new Date(base).toISOString() });
  const updatedAfter = gateway.ledger.readonlyState().jobs[stale.jobId].updatedAt;
  assert.notEqual(updatedAfter, updatedBefore, 'the reconcile path really does move job.updatedAt');
  // Pin the pollution deterministically instead of racing the wall clock: the point of the fixture is a
  // stale job whose `updatedAt` is LATER than the fresh trace's, which is what a long-running open task
  // looks like after a few reconcile rounds. `readonlyState()` is the live ledger object.
  gateway.ledger.readonlyState().jobs[stale.jobId]!.updatedAt = new Date(base + 3_600_000).toISOString();
  const staleUpdatedAt = gateway.ledger.readonlyState().jobs[stale.jobId].updatedAt;
  const freshUpdatedAt = gateway.ledger.readonlyState().jobs[parent.jobId].updatedAt;
  assert.ok(Date.parse(staleUpdatedAt) > Date.parse(freshUpdatedAt),
    'precondition: the stale job is the most recently UPDATED job in the ledger');
  // And its own business clock is genuinely older: the ranking must read THAT, not `updatedAt`.
  const staleProjection = summarizeTraceTopology(await gateway.projectTraceTopology(stale.jobId));
  const freshProjection = summarizeTraceTopology(await gateway.projectTraceTopology(parent.jobId));
  assert.ok(Date.parse(staleProjection.endedAt!) < Date.parse(freshProjection.endedAt!),
    'precondition: the stale trace really did end earlier than the fresh one');

  const response = await f.request('/workbench/telemetry/traces?limit=1');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.total, 2, 'both traces are still known');
  assert.deepEqual(body.traces.map((trace: any) => trace.traceId), [parent.jobId],
    'the newest trace wins the single slot, not the reconcile-refreshed old one');
  assert.notEqual(body.traces[0].traceId, stale.jobId, 'the stale single_hop must not be the one returned');

  // And the ranking agrees with the projection order: a wider page is sorted by the same口径.
  const wider = await f.request('/workbench/telemetry/traces?limit=2');
  const widerBody = await wider.json() as any;
  assert.deepEqual(widerBody.traces.map((trace: any) => trace.traceId), [parent.jobId, stale.jobId],
    'the list is newest-activity first, matching compareTraceSummaryRecency');
  assert.equal(widerBody.traces[1].shape, 'single_hop');
  assert.notEqual(widerBody.traces[0].shape, 'single_hop', 'the leading row is the multi-hop trace');
});

test('PR-T3: GET /workbench/telemetry/traces/:traceId returns the full projection and 404s on an unknown id', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  const seeded = seedAttempt(gateway, { originSessionId: 'S_router', title: 'detail', executorSession: 'S_exec',
    startMs: base, endMs: base + 5_000, tokens: 42, costUsd: 0.0005 });

  const response = await f.request(`/workbench/telemetry/traces/${encodeURIComponent(seeded.jobId)}`);
  assert.equal(response.status, 200);
  const detail = await response.json() as any;
  // Same shape as the in-process projection: the route adds nothing and removes nothing.
  const inProcess = await gateway.projectTraceTopology(seeded.jobId);
  assert.deepEqual(detail, JSON.parse(JSON.stringify(inProcess)), 'the HTTP answer IS the projection');
  assert.equal(detail.traceId, seeded.jobId);
  assert.equal(detail.nodes.length, 1);
  assert.equal(detail.nodes[0].attempts.length, 1);
  assert.equal(detail.nodes[0].attempts[0].metrics.tokens, 42);
  assert.equal(detail.nodes[0].attempts[0].durations.executionMs, 5_000, 'the five-segment clock is projected');
  assert.equal(detail.totalTokens, 42);
  assert.equal(detail.totalCostUsd, 0.0005);

  const missing = await f.request('/workbench/telemetry/traces/trace-that-never-existed');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as any).error, 'trace_not_found');

  // A nested path is not a trace route at all.
  assert.equal((await f.request(`/workbench/telemetry/traces/${seeded.jobId}/extra`)).status, 404);
});

test('PR-T3: GET /workbench/telemetry/sessions aggregates the cross-trace role spectrum', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  // One fan-out trace: a coordinator whose own dispatch is executed elsewhere, plus two workers. The
  // coordinator therefore executes NOTHING itself — F5's pure-coordinator boundary — while still being
  // the origin of all three jobs.
  const parent = seedAttempt(gateway, { originSessionId: 'S_coord', title: 'parent', executorSession: 'S_exec_p',
    startMs: base, endMs: base + 10_000, tokens: 100, costUsd: 0.001 });
  const child1 = seedAttempt(gateway, { originSessionId: 'S_coord', title: 'child-1', executorSession: 'S_worker_1',
    startMs: base + 1_000, endMs: base + 11_000, tokens: 300, costUsd: 0.003,
    traceId: parent.jobId, parentJobId: parent.jobId, parentAttemptId: parent.attemptId });
  const child2 = seedAttempt(gateway, { originSessionId: 'S_coord', title: 'child-2', executorSession: 'S_worker_2',
    startMs: base + 1_000, endMs: base + 9_000, tokens: 200, costUsd: 0.002,
    traceId: parent.jobId, parentJobId: parent.jobId, parentAttemptId: parent.attemptId });
  // A second, independent single-hop trace that reuses one worker, so "across traces" is really tested.
  seedAttempt(gateway, { originSessionId: 'S_worker_1', title: 'solo', executorSession: 'S_worker_1',
    startMs: base + 60_000, endMs: base + 62_000, tokens: 50, costUsd: 0.0005 });

  const response = await f.request('/workbench/telemetry/sessions');
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.traces, 2, 'both traces contributed');
  assert.equal(body.availableTraces, 2);

  const coord = body.sessions.find((session: any) => session.sessionId === 'S_coord');
  assert.ok(coord, 'the coordinator appears even though it executed nothing');
  assert.equal(coord.executedAttempts, 0, 'it ran no round itself');
  assert.equal(coord.routedOutCount, 3, 'it routed the parent round and both children out');
  assert.equal(coord.delegatedMs, 28_000);
  assert.equal(coord.routerRatio, 1, 'F5: a pure routing coordinator is 1');
  // S2: a session that executed nothing has NO executed cost. Writing `0` here would claim the
  // gateway measured its own work to be free, which is the same mistake S6 removed from the trace total.
  assert.equal('executedCostUsd' in coord, false, 'S2: a zero-execution session keeps executedCostUsd absent');
  assertUsd(coord.delegatedCostUsd, 0.006, 'the delegated spend is summed');

  const worker = body.sessions.find((session: any) => session.sessionId === 'S_worker_1');
  assert.equal(worker.traces, 2, 'the worker appears in both traces');
  assert.equal(worker.executedAttempts, 2);
  assert.equal(worker.executedMs, 12_000);
  assert.equal(worker.executedTokens, 350);
  assertUsd(worker.executedCostUsd, 0.0035);
  assert.equal(worker.routedOutCount, 0);
  assert.equal(worker.routerRatio, 0, 'F5: a leaf executor never becomes a router');

  // Totals are the roll-up of the same rows, not a second computation.
  assert.equal(body.totals.sessions, 4);
  assert.equal(body.totals.executedAttempts, 4);
  assert.equal(body.totals.executedTokens, 650);
  assertUsd(body.totals.executedCostUsd, 0.0065);
  assert.equal(body.totals.routedOutCount, 3);
  assert.equal(body.totals.delegatedMs, 28_000);
  assert.equal(body.totals.routerRatio, body.totals.delegatedMs / (body.totals.executedMs + body.totals.delegatedMs),
    'the aggregate ratio is the summed-duration ratio, not an average of per-trace ratios');
  assert.ok(body.totals.routerRatio > 0 && body.totals.routerRatio < 1, 'a mixed window sits strictly between');
  // The child traces are reachable from the aggregation, so the page can link to each detail.
  assert.ok(body.traceIds.includes(parent.jobId));
});

test('PR-T3: all three telemetry routes are GET-only — a non-GET answers 405 and writes nothing', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const seeded = seedAttempt(gateway, { originSessionId: 'S_router', title: 'method', executorSession: 'S_exec',
    startMs: Date.now(), endMs: Date.now() + 4_000 });
  const before = JSON.stringify(gateway.ledger.snapshot());
  const edgesBefore = JSON.stringify(await gateway.projectTraceTopology(seeded.jobId).edges);

  for (const path of ['/workbench/telemetry/traces', '/workbench/telemetry/sessions',
    `/workbench/telemetry/traces/${encodeURIComponent(seeded.jobId)}`]) {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await f.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      assert.equal(response.status, 405, `${method} ${path} must be 405`);
      assert.equal((await response.json() as any).error, 'Method not allowed');
    }
  }
  // Nothing was written: the ledger bytes and the edge set are identical.
  assert.equal(JSON.stringify(gateway.ledger.snapshot()), before, 'a telemetry route must never write the ledger');
  assert.equal(JSON.stringify(await gateway.projectTraceTopology(seeded.jobId).edges), edgesBefore, 'and never append an edge');
  assert.equal(gateway.storageHealthy, true);
});

test('PR-T3: the telemetry routes use the same workbench credential as the rest of /workbench/*', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const seeded = seedAttempt(f.gateway(), { originSessionId: 'S_router', title: 'auth', executorSession: 'S_exec',
    startMs: Date.now(), endMs: Date.now() + 2_000 });
  const paths = ['/workbench/telemetry/traces', '/workbench/telemetry/sessions',
    `/workbench/telemetry/traces/${encodeURIComponent(seeded.jobId)}`];
  for (const path of paths) {
    assert.equal((await f.request(path, {}, null)).status, 401, `${path} requires the workbench token`);
    assert.equal((await f.request(path, {}, 'wrong-token')).status, 401, `${path} rejects a wrong token`);
    assert.equal((await f.request(path, { headers: { Origin: 'http://web.example' } })).status, 403,
      `${path} rejects a browser origin on the bearer API`);
    assert.equal((await f.request(path)).status, 200, `${path} answers the real token`);
  }
});

test('PR-T3: an unconfigured workbench answers 503 for the telemetry routes too', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'telemetry-nocfg-'));
  const host = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json' }, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${host.port}/workbench/telemetry/traces`);
  assert.equal(response.status, 503);
});

// -------------------------------------------------------------------------------------------------
// Privacy: identifiers, counts, money and timestamps ONLY
// -------------------------------------------------------------------------------------------------

test('PR-T3: no telemetry response can carry a prompt, a tool argument, a cookie or a credential', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  const seeded = seedAttempt(gateway, { originSessionId: 'S_router', title: 'privacy', executorSession: 'S_exec',
    startMs: base, endMs: base + 3_000, tokens: 10, costUsd: 0.0001 });
  // Give the trace a real edge too, so the edge projection is covered by the same scan.
  (gateway as any).telemetry.append(sanitizeTopologyEdge({ edgeId: 'privacy-edge', traceId: seeded.jobId,
    kind: 'cross_session_msg', confidence: 'explicit', fromSessionId: 'S_router', toSessionId: 'S_deploy',
    messageId: 'msg-privacy', recordedAt: new Date(base + 2_000).toISOString() }));

  const bodies = [
    await (await f.request('/workbench/telemetry/traces')).text(),
    await (await f.request('/workbench/telemetry/sessions')).text(),
    await (await f.request(`/workbench/telemetry/traces/${encodeURIComponent(seeded.jobId)}`)).text(),
  ];
  for (const [index, body] of bodies.entries()) {
    for (const canary of [PROMPT_TEXT, TOOL_ARG, COOKIE_VALUE, ENV_VALUE, BEARER, token]) {
      assert.ok(!body.includes(canary), `response #${index} must not contain ${canary}`);
    }
    // The scan must be meaningful: the response really does carry identifiers.
    assert.ok(body.includes(seeded.jobId), `response #${index} must carry the trace identity`);
  }
  // The telemetry JSONL sink holds no hostile value either (the routes only read it, but the seeded
  // attempt proves nothing in the write path leaked into it).
  const sink = join(f.gateway().config.stateDirectory, 'telemetry-edges.jsonl');
  const raw = await readFile(sink, 'utf8').catch(() => '');
  for (const canary of [PROMPT_TEXT, TOOL_ARG, COOKIE_VALUE, ENV_VALUE, BEARER]) {
    assert.ok(!raw.includes(canary), `the telemetry sink must not contain ${canary}`);
  }
});

// -------------------------------------------------------------------------------------------------
// The pure aggregation contract
// -------------------------------------------------------------------------------------------------

function fakeJob(input: { jobId: string; traceId: string; originSessionId: string; parentJobId?: string;
  createdAtMs: number }): LedgerJob {
  return {
    sourceId: 'source', jobId: input.jobId, originSessionId: input.originSessionId, accessScopeRef: input.originSessionId,
    originKind: 'session', originRef: input.originSessionId, targetId: 'target', currentAttemptId: `att-${input.jobId}`,
    executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 1,
    createdAt: new Date(input.createdAtMs).toISOString(), updatedAt: new Date(input.createdAtMs).toISOString(),
    provenance: 'native', traceId: input.traceId,
    ...(input.parentJobId ? { parentJobRef: { sourceId: 'source', jobId: input.parentJobId } } : {}),
  };
}

function fakeAttempt(input: { jobId: string; sessionId: string; startedMs: number; endedMs?: number;
  tokens?: number; costUsd?: number }): LedgerAttempt {
  return {
    attemptId: `att-${input.jobId}`, jobId: input.jobId, operation: 'submit', requestDigest: 'digest',
    targetId: 'target', provider: 'a2a', targetSnapshot: { targetId: 'target' }, input: {},
    backendRunRef: { sessionId: input.sessionId }, submissionStatus: 'accepted',
    executionStatus: input.endedMs === undefined ? 'working' : 'completed', stale: false,
    createdAt: new Date(input.startedMs).toISOString(), updatedAt: new Date(input.startedMs).toISOString(),
    timing: { preparedAt: new Date(input.startedMs).toISOString(), dispatchedAt: new Date(input.startedMs).toISOString(),
      workingStartedAt: new Date(input.startedMs).toISOString(),
      ...(input.endedMs === undefined ? {} : { terminalAt: new Date(input.endedMs).toISOString() }) },
    ...(input.tokens === undefined && input.costUsd === undefined ? {} : { metrics: {
      ...(input.tokens === undefined ? {} : { tokens: input.tokens }),
      ...(input.costUsd === undefined ? {} : { costUsd: input.costUsd }),
    } }),
  };
}

test('PR-T3 S6: an empty trace publishes NO totalCostUsd — "unknown" is not a measured zero', () => {
  // Zero attempts: the pre-PR-T3 implementation returned `totalCostUsd: 0` here, which claims the trace
  // was measured to cost nothing. It was never measured at all.
  const empty = projectTraceTopology({ traceId: 'trace-empty', jobs: [], attempts: [], edges: [] });
  assert.equal(empty.timingSummary.attempts, 0);
  assert.equal('totalCostUsd' in empty, false, 'S6: an empty trace must omit totalCostUsd');
  assert.equal(empty.totalTokens, 0, 'tokens keep the additive lower-bound contract');
  assert.equal('costSpeedup' in empty, false);
  assert.equal('parallelSpeedup' in empty, false);

  // A job with no attempt is the same case through the other door.
  const base = Date.parse('2026-12-05T08:00:00.000Z');
  const jobOnly = projectTraceTopology({ traceId: 'trace-job-only',
    jobs: [fakeJob({ jobId: 'job-only', traceId: 'trace-job-only', originSessionId: 'S0', createdAtMs: base })],
    attempts: [], edges: [] });
  assert.equal(jobOnly.timingSummary.attempts, 0);
  assert.equal('totalCostUsd' in jobOnly, false, 'a job that never ran has no spend to report');

  // And the summary keeps that absence instead of filling it in.
  const summary = summarizeTraceTopology(empty);
  assert.equal('totalCostUsd' in summary, false, 'the list row must not invent the total either');
  assert.equal(summary.attempts, 0);
  assert.equal(summary.jobs, 0);

  // A priced trace still reports its real total, so the guard did not simply disable the field.
  const priced = projectTraceTopology({ traceId: 'trace-priced',
    jobs: [fakeJob({ jobId: 'job-priced', traceId: 'trace-priced', originSessionId: 'S0', createdAtMs: base })],
    attempts: [fakeAttempt({ jobId: 'job-priced', sessionId: 'S_exec', startedMs: base, endedMs: base + 1_000,
      tokens: 5, costUsd: 0.002 })], edges: [] });
  assert.equal(priced.totalCostUsd, 0.002);
});

test('PR-T3: summarizeTraceTopology keeps every unmeasured value absent and sorts by real activity', () => {
  const base = Date.parse('2026-12-05T09:00:00.000Z');
  const open = projectTraceTopology({ traceId: 'trace-open',
    jobs: [fakeJob({ jobId: 'job-open', traceId: 'trace-open', originSessionId: 'S0', createdAtMs: base })],
    attempts: [fakeAttempt({ jobId: 'job-open', sessionId: 'S_exec', startedMs: base })], edges: [] });
  const openSummary = summarizeTraceTopology(open);
  assert.equal(openSummary.openAttempts, 1);
  assert.equal('endedAt' in openSummary, false, 'an open round has no end');
  assert.equal('traceWallMs' in openSummary, false, 'and therefore no wall clock');
  assert.equal(openSummary.startedAt, new Date(base).toISOString());

  const closed = projectTraceTopology({ traceId: 'trace-closed',
    jobs: [fakeJob({ jobId: 'job-closed', traceId: 'trace-closed', originSessionId: 'S0', createdAtMs: base + 5_000 })],
    attempts: [fakeAttempt({ jobId: 'job-closed', sessionId: 'S_exec', startedMs: base + 5_000, endedMs: base + 8_000 })], edges: [] });
  const closedSummary = summarizeTraceTopology(closed);
  // The open trace started earlier, but the closed one is the more recent activity.
  assert.deepEqual([openSummary, closedSummary].sort(compareTraceSummaryRecency).map(item => item.traceId),
    ['trace-closed', 'trace-open'], 'recency follows the newest fact the trace carries');
  // Sorting is stable on a tie, so the list never flickers between two identical requests.
  const tied = [...[openSummary, closedSummary]].sort(compareTraceSummaryRecency);
  assert.deepEqual(tied.map(item => item.traceId), ['trace-closed', 'trace-open']);
});

test('PR-T3 NIT: the summary reuses the projection wall clock instead of re-deriving it', () => {
  // `projectTraceTopology` already computed `timingSummary.traceWallMs` from the same two anchors. The
  // summary must COPY that field: re-deriving it would be a second formula that can silently diverge
  // (e.g. if the projection later clamps or rounds the span). Hand it a deliberately inconsistent
  // projection: the anchors say 60s, the pre-computed span says 10s.
  const base = Date.parse('2026-12-05T12:00:00.000Z');
  const job = fakeJob({ jobId: 'job-wall', traceId: 'trace-wall', originSessionId: 'S0', createdAtMs: base });
  const attempt = fakeAttempt({ jobId: 'job-wall', sessionId: 'S_exec', startedMs: base, endedMs: base + 60_000 });
  const real = projectTraceTopology({ traceId: 'trace-wall', jobs: [job], attempts: [attempt], edges: [] });
  assert.equal(real.timingSummary.traceWallMs, 60_000, 'the real projection derives a 60s span');
  assert.equal(summarizeTraceTopology(real).traceWallMs, 60_000, 'and the summary agrees');

  const tampered: typeof real = { ...real, timingSummary: { ...real.timingSummary, traceWallMs: 10_000 } };
  assert.equal(summarizeTraceTopology(tampered).traceWallMs, 10_000,
    'the summary copies timingSummary.traceWallMs rather than recomputing from the anchors');

  // A projection with no wall clock keeps it absent; the summary must not synthesize one from anchors.
  const { traceWallMs: _drop, ...openSummary } = real.timingSummary;
  const withoutWall: typeof real = { ...real, timingSummary: openSummary };
  assert.equal('traceWallMs' in summarizeTraceTopology(withoutWall), false,
    'an absent wall clock stays absent in the summary');
});

test('PR-T3: the cross-trace spectrum recomputes routerRatio from summed durations, never averaging ratios', () => {
  // Two traces of very different length: averaging the two per-trace ratios would give 0.5, which is
  // wrong — the long trace must dominate. The summed-duration ratio is 0.9.
  const long = traceInput('trace-long', [
    profile({ sessionId: 'S_mix', executedAttempts: 1, executedMs: 10_000, routedOutCount: 1, delegatedMs: 90_000, routerRatio: 0.9 }),
  ]);
  const short = traceInput('trace-short', [
    profile({ sessionId: 'S_mix', executedAttempts: 1, executedMs: 90_000, routedOutCount: 1, delegatedMs: 10_000, routerRatio: 0.1 }),
  ]);
  const spectrum = aggregateSessionSpectrum([long, short]);
  const mixed = spectrum.sessions.find(entry => entry.sessionId === 'S_mix')!;
  assert.equal(mixed.traces, 2);
  assert.equal(mixed.executedAttempts, 2);
  assert.equal(mixed.executedMs, 100_000);
  assert.equal(mixed.delegatedMs, 100_000);
  assert.equal(mixed.routedOutCount, 2);
  assert.equal(mixed.routerRatio, 0.5);

  // The discriminating case: per-trace ratios 0.9 and 0.1 have an arithmetic mean of 0.5, but the
  // durations are 9:1 the other way, so a summed-duration ratio is 10_000/101_000 ≈ 0.099.
  const ownHeavy = aggregateSessionSpectrum([
    traceInput('trace-a', [profile({ sessionId: 'S_w', executedAttempts: 1, executedMs: 1_000, routedOutCount: 1, delegatedMs: 9_000, routerRatio: 0.9 })]),
    traceInput('trace-b', [profile({ sessionId: 'S_w', executedAttempts: 1, executedMs: 90_000, routedOutCount: 1, delegatedMs: 1_000, routerRatio: 0.011 })]),
  ]);
  const entry = ownHeavy.sessions[0]!;
  assert.equal(entry.executedMs, 91_000);
  assert.equal(entry.delegatedMs, 10_000);
  assert.equal(entry.routerRatio, 10_000 / 101_000, 'the ratio follows the summed durations');
  assert.notEqual(entry.routerRatio, (0.9 + 0.011) / 2, 'and is NOT the mean of the per-trace ratios');
});

test('PR-T3: a session that routed nothing out stays at routerRatio 0 even when aggregated across traces', () => {
  const spectrum = aggregateSessionSpectrum([
    traceInput('trace-1', [profile({ sessionId: 'S_leaf', executedAttempts: 2, executedMs: 5_000 })]),
    traceInput('trace-2', [profile({ sessionId: 'S_leaf', executedAttempts: 1, executedMs: 3_000 })]),
  ]);
  const leaf = spectrum.sessions.find(entry => entry.sessionId === 'S_leaf')!;
  assert.equal(leaf.routedOutCount, 0);
  assert.equal(leaf.delegatedMs, 0);
  assert.equal(leaf.routerRatio, 0, 'F5: a leaf executor is never credited as a router');
  assert.equal(leaf.executedAttempts, 3);
  assert.equal(leaf.executedMs, 8_000);
});

test('PR-T3: aggregated cost stays absent unless every contributing trace priced its side', () => {
  const priced = traceInput('trace-priced', [profile({ sessionId: 'S_a', executedAttempts: 1, executedMs: 1_000,
    executedCostUsd: 0.002, routedOutCount: 1, delegatedMs: 500, delegatedCostUsd: 0.001 })]);
  const unpriced = traceInput('trace-unpriced', [profile({ sessionId: 'S_a', executedAttempts: 1, executedMs: 2_000,
    routedOutCount: 1, delegatedMs: 700 })]);
  const full = aggregateSessionSpectrum([priced]);
  assert.equal(full.sessions[0]!.executedCostUsd, 0.002);
  assert.equal(full.sessions[0]!.delegatedCostUsd, 0.001);

  const partial = aggregateSessionSpectrum([priced, unpriced]);
  const entry = partial.sessions[0]!;
  assert.equal('executedCostUsd' in entry, false, 'a partial cost sum is withheld, never understated');
  assert.equal('delegatedCostUsd' in entry, false);
  assert.equal(entry.executedMs, 3_000, 'the durations still add up');
  // Tokens keep adding: a token sum is a lower bound, not a price.
  assert.equal(entry.executedTokens, 0);

  // And the totals inherit the same rule instead of summing the rows that did price.
  const totals = summarizeSessionSpectrum(partial);
  assert.equal('executedCostUsd' in totals, false);
  assert.equal('delegatedCostUsd' in totals, false);
  assert.equal(summarizeSessionSpectrum(full).executedCostUsd, 0.002);
});

test('PR-T3 S2: a session that executed nothing keeps executedCostUsd ABSENT, never 0', () => {
  // The coordinator profile carries no executed cost because it ran no attempt of its own. Writing `0`
  // would be the same false claim S6 removed from the trace total: "not measured" is not "measured free".
  const coord = profile({ sessionId: 'S_coord', executedAttempts: 0, executedMs: 0, routedOutCount: 2,
    delegatedMs: 4_000, delegatedCostUsd: 0.004 });
  const leaf = profile({ sessionId: 'S_leaf', executedAttempts: 2, executedMs: 6_000, executedTokens: 50,
    executedCostUsd: 0.006 });
  const spectrum = aggregateSessionSpectrum([traceInput('trace-s2', [coord, leaf])]);

  const coordEntry = spectrum.sessions.find(entry => entry.sessionId === 'S_coord')!;
  assert.equal('executedCostUsd' in coordEntry, false, 'S2: zero-execution session has no executed cost');
  assert.equal(coordEntry.delegatedCostUsd, 0.004, 'its delegated side WAS priced and is reported');

  const leafEntry = spectrum.sessions.find(entry => entry.sessionId === 'S_leaf')!;
  assert.equal(leafEntry.executedCostUsd, 0.006, 'a real price is never overwritten by a placeholder');
  // The leaf routed nothing out, so its delegated side has no cost either — same rule, other side.
  assert.equal('delegatedCostUsd' in leafEntry, false, 'S2: a session that routed nothing out has no delegated cost');

  // Across traces the rule holds even when another trace priced the same session's own work: the
  // placeholder path must not clobber a value that a contributing profile really reported.
  const mixed = aggregateSessionSpectrum([
    traceInput('trace-s2-a', [profile({ sessionId: 'S_x', executedAttempts: 0, routedOutCount: 1, delegatedMs: 100 })]),
    traceInput('trace-s2-b', [profile({ sessionId: 'S_x', executedAttempts: 1, executedMs: 500, executedCostUsd: 0.002 })]),
  ]);
  const mixedEntry = mixed.sessions.find(entry => entry.sessionId === 'S_x')!;
  assert.equal(mixedEntry.executedCostUsd, 0.002, 'a priced trace keeps its value');

  // The totals follow the same rule: a zero-work session contributes 0, it does not withhold the sum.
  const totals = summarizeSessionSpectrum(spectrum);
  assert.equal(totals.executedCostUsd, 0.006, 'only the priced, non-empty side contributes');
  assert.equal(totals.delegatedCostUsd, 0.004);
});

test('PR-T3 CR R1 (PR-T4): a side that priced NOTHING keeps its total cost absent, never 0', () => {
  // The defect: `executedPriced`/`delegatedPriced` started `true` and were only cleared by a row that
  // did work without a price. So a window where NOBODY executed (or a spectrum of all-zero rows)
  // reported `executedCostUsd: 0` — the exact S6 false claim ("measured to be free") this module refuses
  // everywhere else. "No price was ever reported" and "the price was zero" are different statements.
  const empty: SessionSpectrum = { sessions: [], traces: 0, traceIds: [] };
  const emptyTotals = summarizeSessionSpectrum(empty);
  assert.equal('executedCostUsd' in emptyTotals, false, 'an empty spectrum priced nothing on the executed side');
  assert.equal('delegatedCostUsd' in emptyTotals, false, 'and nothing on the delegated side either');

  // A window with only a pure coordinator: it executed nothing, so the executed side has no price.
  const coordinatorOnly = aggregateSessionSpectrum([traceInput('trace-coord', [
    profile({ sessionId: 'S_coord', executedAttempts: 0, executedMs: 0, routedOutCount: 2,
      delegatedMs: 4_000, delegatedCostUsd: 0.004 })])]);
  const coordinatorTotals = summarizeSessionSpectrum(coordinatorOnly);
  assert.equal('executedCostUsd' in coordinatorTotals, false,
    'a window that executed nothing must not report a zero executed cost');
  assert.equal(coordinatorTotals.delegatedCostUsd, 0.004, 'the side that WAS priced is still reported');

  // The mirror image: a window with only a leaf executor prices nothing on the delegated side.
  const leafOnly = aggregateSessionSpectrum([traceInput('trace-leaf', [
    profile({ sessionId: 'S_leaf', executedAttempts: 2, executedMs: 6_000, executedCostUsd: 0.006 })])]);
  const leafTotals = summarizeSessionSpectrum(leafOnly);
  assert.equal(leafTotals.executedCostUsd, 0.006, 'the executed side really was priced');
  assert.equal('delegatedCostUsd' in leafTotals, false, 'nothing was routed out, so there is no delegated price');

  // A withheld side still withholds the total, and one withheld row is enough — no partial sum.
  const partial = aggregateSessionSpectrum([traceInput('trace-partial', [
    profile({ sessionId: 'S_a', executedAttempts: 1, executedMs: 1_000, executedCostUsd: 0.002 }),
    profile({ sessionId: 'S_b', executedAttempts: 1, executedMs: 1_000 })])]);
  assert.equal('executedCostUsd' in summarizeSessionSpectrum(partial), false,
    'one unpriced row withholds the whole side, exactly as before');

  // And a fully priced window keeps reporting the real sum: the fix must not become "never report cost".
  const priced = summarizeSessionSpectrum(aggregateSessionSpectrum([traceInput('trace-priced', [
    profile({ sessionId: 'S_a', executedAttempts: 1, executedMs: 1_000, executedCostUsd: 0.002,
      routedOutCount: 1, delegatedMs: 500, delegatedCostUsd: 0.001 })])]));
  assert.equal(priced.executedCostUsd, 0.002);
  assert.equal(priced.delegatedCostUsd, 0.001);
});

test('PR-T3: the spectrum orders coordinators first and reports how many traces it covered', () => {
  const spectrum = aggregateSessionSpectrum([
    traceInput('trace-a', [
      profile({ sessionId: 'S_leaf', executedAttempts: 3, executedMs: 9_000 }),
      profile({ sessionId: 'S_coord', executedAttempts: 0, routedOutCount: 2, delegatedMs: 4_000, routerRatio: 1 }),
      profile({ sessionId: 'S_mixed', executedAttempts: 1, executedMs: 5_000, routedOutCount: 1, delegatedMs: 5_000, routerRatio: 0.5 }),
    ]),
  ]);
  assert.deepEqual(spectrum.sessions.map(entry => entry.sessionId), ['S_coord', 'S_mixed', 'S_leaf']);
  assert.equal(spectrum.traces, 1);
  assert.deepEqual(spectrum.traceIds, ['trace-a']);
});

test('PR-T3: a read-only projection changes neither the ledger nor the edge sink', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const seeded = seedAttempt(gateway, { originSessionId: 'S_router', title: 'pure-read', executorSession: 'S_exec',
    startMs: Date.now(), endMs: Date.now() + 3_000 });
  const sink = join(gateway.config.stateDirectory, 'telemetry-edges.jsonl');
  const before = await readFile(sink, 'utf8').catch(() => '');
  const ledgerBefore = JSON.stringify(gateway.ledger.snapshot());

  // Three GETs plus the in-process projection they share.
  assert.equal((await f.request('/workbench/telemetry/traces')).status, 200);
  assert.equal((await f.request('/workbench/telemetry/sessions')).status, 200);
  assert.equal((await f.request(`/workbench/telemetry/traces/${encodeURIComponent(seeded.jobId)}`)).status, 200);
  await gateway.projectTraceTopology(seeded.jobId);

  assert.equal(await readFile(sink, 'utf8').catch(() => ''), before, 'the telemetry sink gained no line');
  assert.equal(JSON.stringify(gateway.ledger.snapshot()), ledgerBefore, 'the ledger is byte-identical');
  assert.equal(gateway.storageHealthy, true);
});

/**
 * PR-T3 S1 + PR-T17: the work bound of a list request, asserted on COLD and on WARM pages separately.
 *
 * The PR-T3 invariant is unchanged and must never be weakened: one list request reads the edge store
 * exactly ONCE (never once per trace), and the spectrum over the same page never issues a second read.
 * PR-T17 adds a second, equally falsifiable half: inside one revision the second route reuses the page
 * cache — zero additional reads — and ANY data change (a new task, a directly appended edge) makes the
 * very next request cold again, so reuse can never turn into a stale answer.
 */
test('PR-T3 S1: a multi-trace list request reads the edge store exactly ONCE — cold or warm', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  // Three traces, each with a real edge, so a per-trace scan would be observable.
  for (let index = 0; index < 3; index++) {
    const seeded = seedAttempt(gateway, { originSessionId: 'S_router', title: `shared-${index}`,
      executorSession: `S_exec_${index}`, startMs: base + index * 1_000, endMs: base + index * 1_000 + 400,
      tokens: 10, costUsd: 0.0001 });
    (gateway as any).telemetry.append(sanitizeTopologyEdge({ edgeId: `edge-shared-${index}`, traceId: seeded.jobId,
      kind: 'cross_session_msg', confidence: 'explicit', fromSessionId: 'S_router', toSessionId: 'S_deploy',
      messageId: `msg-shared-${index}`, recordedAt: new Date(base + index * 1_000 + 100).toISOString() }));
  }
  // Count the real edge-store reads the routes make.
  const internals = gateway as any;
  const original = internals.telemetry.query.bind(internals.telemetry);
  const reads: Array<{ traceId?: string }> = [];
  internals.telemetry.query = (filter: { traceId?: string } = {}) => { reads.push({ ...filter }); return original(filter); };

  // ---- COLD: the list reads the whole edge store exactly once for the whole page -------------------
  assert.equal((await f.request('/workbench/telemetry/traces')).status, 200);
  assert.equal(reads.length, 1, `the list must read the edge store once, not once per trace (got ${reads.length})`);
  assert.equal(reads[0]!.traceId, undefined, 'that single read is the unfiltered one');

  // ---- WARM (PR-T17): the spectrum over the SAME revision reuses the page, so it reads NOTHING -----
  reads.length = 0;
  assert.equal((await f.request('/workbench/telemetry/sessions')).status, 200);
  assert.equal(reads.length, 0, 'PR-T17: a warm spectrum reuses the page cache instead of re-reading edges');

  // ---- and a directly appended edge busts it: the next spectrum is cold and reads once -------------
  (gateway as any).telemetry.append(sanitizeTopologyEdge({ edgeId: 'edge-shared-late', traceId: Object.keys(gateway.ledger.readonlyState().jobs)[0]!,
    kind: 'cross_session_msg', confidence: 'explicit', fromSessionId: 'S_router', toSessionId: 'S_deploy',
    messageId: 'msg-shared-late', recordedAt: new Date(base + 9_000).toISOString() }));
  reads.length = 0;
  assert.equal((await f.request('/workbench/telemetry/sessions')).status, 200);
  assert.equal(reads.length, 1, 'a new edge must immediately bust the page cache, and the cold spectrum still reads once');

  // ---- a new task busts it too, so a COLD spectrum (not only a cold list) is covered ---------------
  seedAttempt(gateway, { originSessionId: 'S_router', title: 'shared-new', executorSession: 'S_exec_new',
    startMs: base + 20_000, endMs: base + 20_400 });
  reads.length = 0;
  assert.equal((await f.request('/workbench/telemetry/sessions')).status, 200);
  assert.equal(reads.length, 1, 'a new task must bust the page cache, and the cold spectrum still reads once');

  // The detail route projects one trace, so its own filtered read IS the one read.
  reads.length = 0;
  const detail = await f.request('/workbench/telemetry/traces/' + encodeURIComponent(Object.keys(gateway.ledger.readonlyState().jobs)[0]!));
  assert.equal(detail.status, 200);
  assert.equal(reads.length, 1, 'the detail route reads exactly its own trace');

  internals.telemetry.query = original;
});

/**
 * PR-T3 + PR-T17: the list and the spectrum must agree, and must each project a trace at most once.
 *
 * Cold, the list projects every shown trace exactly once. Warm, the spectrum projects NOTHING — it reads
 * the same projections the list produced, which is strictly stronger than "projects them again the same
 * way". Both halves are asserted, and the agreement between the two answers is checked on the data.
 */
test('PR-T3: the list and the spectrum agree because they share one projection pass', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  for (let index = 0; index < 3; index++) {
    seedAttempt(gateway, { originSessionId: 'S_router', title: `shared-${index}`, executorSession: `S_exec_${index}`,
      startMs: base + index * 1_000, endMs: base + index * 1_000 + 400, tokens: 10, costUsd: 0.0001 });
  }
  const internals = gateway as any;
  const original = internals.projectTraceTopologyWithEdges.bind(internals);
  let calls = 0;
  // Forward the PR-T17 page index too: the projection signature gained a 4th argument, and dropping it
  // here would silently measure a slower code path than the route really runs.
  internals.projectTraceTopologyWithEdges = (...args: any[]) => { calls++; return (original as any)(...args); };

  const coldList = await f.request('/workbench/telemetry/traces');
  assert.equal(coldList.status, 200);
  const coldListBody = await coldList.json() as any;
  assert.equal(calls, 3, 'the list projects each shown trace exactly once');
  assert.equal(coldListBody.traces.length, 3);

  calls = 0;
  const warmSpectrum = await f.request('/workbench/telemetry/sessions');
  assert.equal(warmSpectrum.status, 200);
  const warmSpectrumBody = await warmSpectrum.json() as any;
  assert.equal(calls, 0, 'PR-T17: the spectrum reuses the same pass instead of projecting every trace again');
  // Reuse must not change the answer: the spectrum covers exactly the traces the list just showed.
  assert.equal(warmSpectrumBody.traces, 3);
  assert.deepEqual([...warmSpectrumBody.traceIds].sort(), coldListBody.traces.map((row: any) => row.traceId).sort(),
    'the spectrum covers exactly the traces the list showed');

  // A data change makes the NEXT spectrum cold again, and it still projects each trace exactly once.
  seedAttempt(gateway, { originSessionId: 'S_router', title: 'shared-3', executorSession: 'S_exec_3',
    startMs: base + 30_000, endMs: base + 30_400, tokens: 10, costUsd: 0.0001 });
  calls = 0;
  const bustedSpectrum = await f.request('/workbench/telemetry/sessions');
  assert.equal(bustedSpectrum.status, 200);
  assert.equal(calls, 4, 'after a new task the spectrum re-projects every shown trace exactly once');
  assert.equal((await bustedSpectrum.json() as any).traces, 4, 'and it sees the new trace, not a cached page');

  internals.projectTraceTopologyWithEdges = original;
});

test('PR-T3: the trace list bounds its own work and reports the total it did not show', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const gateway = f.gateway();
  const base = Date.now();
  for (let index = 0; index < 4; index++) {
    seedAttempt(gateway, { originSessionId: 'S_router', title: `trace-${index}`, executorSession: `S_exec_${index}`,
      startMs: base + index * 1_000, endMs: base + index * 1_000 + 500 });
  }
  const limited = await f.request('/workbench/telemetry/traces?limit=2');
  assert.equal(limited.status, 200);
  const body = await limited.json() as any;
  assert.equal(body.traces.length, 2, 'the limit bounds how many traces are projected');
  assert.equal(body.total, 4, 'the caller still learns the real total');
  assert.equal(body.limit, 2);

  // Out-of-range parameters are rejected rather than silently clamped by the transport.
  assert.equal((await f.request('/workbench/telemetry/traces?limit=0')).status, 400);
  assert.equal((await f.request('/workbench/telemetry/traces?limit=201')).status, 400);
  assert.equal((await f.request('/workbench/telemetry/traces?unknown=1')).status, 400);
});

test('PR-T3 S4: a non-numeric or empty limit is a 400 on both list routes, never a silent default', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  seedAttempt(f.gateway(), { originSessionId: 'S_router', title: 'limit', executorSession: 'S_exec',
    startMs: Date.now(), endMs: Date.now() + 1_000 });
  // `z.coerce.number()` turns '' into 0 and 'abc' into NaN. Both must be rejected, not quietly replaced
  // by the default: a caller that sent a broken page size must learn about it.
  for (const route of ['/workbench/telemetry/traces', '/workbench/telemetry/sessions']) {
    for (const limit of ['abc', '', 'NaN', 'Infinity', '1.5', '-1', 'null']) {
      const response = await f.request(`${route}?limit=${encodeURIComponent(limit)}`);
      assert.equal(response.status, 400, `${route}?limit=${limit} must be a 400, got ${response.status}`);
      // The sibling `/workbench/tasks?limit=0` route answers with this same text (its zod failure is
      // caught at the request boundary), so the telemetry routes stay byte-compatible with it.
      assert.equal((await response.json() as any).error, 'Invalid method parameters');
    }
    // A well-formed limit still works, so the validation did not simply close the route.
    assert.equal((await f.request(`${route}?limit=5`)).status, 200);
  }
});

test('PR-T3 S4: an unusable traceId is a 400, and a well-formed but unknown one is a 404', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  seedAttempt(f.gateway(), { originSessionId: 'S_router', title: 'trace-id', executorSession: 'S_exec',
    startMs: Date.now(), endMs: Date.now() + 1_000 });

  // Control characters in the id: `telemetryTraceIdSchema` refuses anything non-printable, and the
  // route must answer 400 rather than pretending the trace does not exist.
  for (const raw of ['trace%00id', 'trace%0Aid', 'trace%1Fid', 'trace%7Fid']) {
    const response = await f.request(`/workbench/telemetry/traces/${raw}`);
    assert.equal(response.status, 400, `control character in ${raw} must be a 400, got ${response.status}`);
    assert.equal((await response.json() as any).error, 'invalid_trace_id');
  }
  // Over the 512-character bound is also a bad request, not a 404.
  const tooLong = 'x'.repeat(513);
  const longResponse = await f.request(`/workbench/telemetry/traces/${tooLong}`);
  assert.equal(longResponse.status, 400, 'a traceId over 512 characters must be a 400');
  assert.equal((await longResponse.json() as any).error, 'invalid_trace_id');
  // The bound itself is accepted (and 404s, because no such trace exists) — the limit is not off by one.
  assert.equal((await f.request(`/workbench/telemetry/traces/${'x'.repeat(512)}`)).status, 404);

  // Broken percent-encoding is a 400 too.
  const broken = await f.request('/workbench/telemetry/traces/%E0%A4%A');
  assert.equal(broken.status, 400);
  assert.equal((await broken.json() as any).error, 'invalid_trace_id');

  // A well-formed identifier the gateway never saw stays a 404, so "bad input" and "no such trace" are
  // distinguishable by the caller.
  const unknown = await f.request('/workbench/telemetry/traces/well-formed-but-unknown');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as any).error, 'trace_not_found');
});

// -------------------------------------------------------------------------------------------------
// Small builders for the pure-aggregation tests
// -------------------------------------------------------------------------------------------------

function profile(input: Partial<SessionRoleProfile> & { sessionId: string }): SessionRoleProfile {
  return {
    sessionId: input.sessionId,
    executedAttempts: input.executedAttempts ?? 0,
    executedMs: input.executedMs ?? 0,
    executedTokens: input.executedTokens ?? 0,
    routedOutCount: input.routedOutCount ?? 0,
    delegatedMs: input.delegatedMs ?? 0,
    routerRatio: input.routerRatio ?? 0,
    ...(input.executedCostUsd === undefined ? {} : { executedCostUsd: input.executedCostUsd }),
    ...(input.delegatedCostUsd === undefined ? {} : { delegatedCostUsd: input.delegatedCostUsd }),
  };
}

/** A spectrum input whose summary carries just enough recency for the ordering rule. */
function traceInput(traceId: string, profiles: SessionRoleProfile[], endedAt = '2026-12-05T00:00:00.000Z') {
  const summary: TraceSummary = {
    traceId, endedAt, startedAt: '2026-12-04T23:00:00.000Z', traceWallMs: 3_600_000,
    jobs: 1, attempts: profiles.reduce((sum, item) => sum + item.executedAttempts, 0), maxConcurrency: 1,
    shape: 'single_hop', totalTokens: profiles.reduce((sum, item) => sum + item.executedTokens, 0),
    sessions: profiles.length, openAttempts: 0,
  };
  return { traceId, summary, sessionProfiles: profiles };
}
