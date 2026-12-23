/**
 * Session-level idle heartbeat (方案 A) — execution-side type/ledger contract tests.
 *
 * Every case drives the REAL `JobLedger` over both backends (JSON and `gateway.sqlite`). The heartbeat
 * is a gateway idle tick, NOT a business todo: these tests pin the invariants that make it safe —
 * no `items` write, no `boardRevision`/`updatedAt` bump, no SSE event, an independent budget from the
 * todo Watchdog, and a shared (read-only) owner-wake cooldown anchor.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AsyncTodoError,
  HEARTBEAT_DEFAULT_INTERVAL_MS,
  HEARTBEAT_DEFAULT_MAX_NUDGES,
  HEARTBEAT_DEFAULT_QUIET_GRACE_MS,
  heartbeatDedupeKey,
  resolveHeartbeatConfig,
  type TodoUpdateItemInput,
} from '../src/execution/async-todo.js';
import { JobLedger } from '../src/execution/ledger.js';
import type { LedgerState } from '../src/execution/ledger.js';
import { SqliteGatewayStorage } from '../src/a2a/gateway-storage-sqlite.js';

const ORIGIN = 'session-heartbeat-a';
const OTHER = 'session-heartbeat-b';
const at = (second: number): string => new Date(Date.UTC(2026, 11, 22, 0, 0, second)).toISOString();

function jsonLedger(): JobLedger {
  return new JobLedger(undefined, () => {});
}

const expectInvalid = (fn: () => unknown): void => {
  assert.throws(fn, (error: unknown) => error instanceof AsyncTodoError && error.code === 'invalid');
};

// =================================================================================================
// 1. Default / disabled
// =================================================================================================

test('heartbeat 1: default disabled, no board row created, record is a strict no-op', () => {
  const ledger = jsonLedger();
  const view = ledger.getHeartbeatState(ORIGIN);
  assert.equal(view.config.enabled, false);
  assert.equal(view.config.quietGraceMs, HEARTBEAT_DEFAULT_QUIET_GRACE_MS);
  assert.equal(view.config.maxNudges, HEARTBEAT_DEFAULT_MAX_NUDGES);
  assert.equal(view.config.intervalMs, HEARTBEAT_DEFAULT_INTERVAL_MS);
  assert.equal(view.state, undefined);

  const result = ledger.recordHeartbeatNudge(ORIGIN, { now: at(0) });
  assert.equal(result.outcome, 'disabled');
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN), undefined, 'a disabled heartbeat never creates a board row');
  assert.deepEqual(ledger.snapshot().events, []);
});

test('heartbeat 2: disabling after configuration is a strict no-op (no writes, no events)', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000 }, at(0));
  const disabled = ledger.configureHeartbeat(ORIGIN, { enabled: false }, at(50));
  assert.equal(disabled.config.enabled, false);
  assert.equal(disabled.state, undefined);

  const before = ledger.snapshot();
  const result = ledger.recordHeartbeatNudge(ORIGIN, { now: at(1000), dedupeKey: 'x' });
  assert.equal(result.outcome, 'disabled');
  assert.deepEqual(ledger.snapshot(), before, 'a disabled heartbeat writes nothing at all');
});

// =================================================================================================
// 2. Persistence / restart recovery
// =================================================================================================

test('heartbeat 3: config and budget persist across a JSON restart', () => {
  const ledger = jsonLedger();
  const config = { enabled: true, quietGraceMs: 60_000, maxNudges: 3, intervalMs: 120_000 };
  const configured = ledger.configureHeartbeat(ORIGIN, config, at(0));
  assert.deepEqual(configured.config, config);
  assert.equal(configured.state?.windowStart, at(0));
  assert.equal(configured.state?.nudgesInWindow, 0);

  const recorded = ledger.recordHeartbeatNudge(ORIGIN, { now: at(60), dedupeKey: 'd1', expectedWindowStart: at(0) });
  assert.equal(recorded.outcome, 'recorded');
  assert.equal(recorded.view.state?.nudgesInWindow, 1);

  const restarted = new JobLedger(ledger.snapshot(), () => {});
  const view = restarted.getHeartbeatState(ORIGIN);
  assert.deepEqual(view.config, config);
  assert.equal(view.state?.windowStart, at(0));
  assert.equal(view.state?.lastNudgeAt, at(60));
  assert.equal(view.state?.nudgesInWindow, 1, 'the budget is never reset by a restart');
  assert.deepEqual(view.state?.nudgeDedupe, { d1: at(60) });
  assert.equal(restarted.recordHeartbeatNudge(ORIGIN, { now: at(60), dedupeKey: 'd1' }).outcome, 'duplicate');
});

test('heartbeat 4: config and budget survive a SQLite restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'gw-heartbeat-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial: LedgerState = {
    version: 1, sourceId: 'source-heartbeat-sqlite', jobs: {}, attempts: {}, requests: {},
    events: [], nextSequence: 1, acceptances: {},
  };
  const first = new SqliteGatewayStorage(directory);
  const ledger = new JobLedger(initial, () => {}, first.ledgerBackend);
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 2 }, at(0));
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(30), dedupeKey: 'sq' }).outcome, 'recorded');
  first.close();

  const second = new SqliteGatewayStorage(directory);
  try {
    const loaded = second.loadHotState().ledger as LedgerState;
    const heartbeat = loaded.asyncTodos![ORIGIN]!.heartbeat;
    assert.equal(heartbeat?.config.enabled, true);
    assert.equal(heartbeat?.config.quietGraceMs, 30_000);
    assert.equal(heartbeat?.state?.nudgesInWindow, 1);
    assert.equal(heartbeat?.state?.lastNudgeAt, at(30));
    assert.deepEqual(heartbeat?.state?.nudgeDedupe, { sq: at(30) });
  } finally {
    second.close();
  }
});

// =================================================================================================
// 3. Validation / fallback
// =================================================================================================

test('heartbeat 5: invalid config is rejected; malformed persisted config falls back to disabled', () => {
  const ledger = jsonLedger();
  for (const bad of [
    null,
    { enabled: 'yes' },
    { enabled: true, quietGraceMs: 100 },
    { enabled: true, quietGraceMs: 30_001.5 },
    { enabled: true, maxNudges: -1 },
    { enabled: true, maxNudges: 11 },
    { enabled: true, intervalMs: 1 },
    { enabled: true, surprise: 1 },
  ]) {
    expectInvalid(() => ledger.configureHeartbeat(ORIGIN, bad, at(0)));
  }
  expectInvalid(() => ledger.configureHeartbeat(ORIGIN, { enabled: true }, 'not-a-time'));

  const tampered = ledger.snapshot();
  tampered.asyncTodos![ORIGIN] = {
    schemaVersion: 1, originSessionId: ORIGIN, boardRevision: 0, items: {}, orderCounter: 0, todoIdSeq: 0,
    tombstones: {}, watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} },
    heartbeat: { config: { enabled: true, quietGraceMs: -1 }, state: { windowStart: at(0), nudgesInWindow: 0 } },
    createdAt: at(0), updatedAt: at(0),
  } as never;
  const restored = new JobLedger(tampered, () => {});
  assert.equal(restored.getHeartbeatState(ORIGIN).config.enabled, false, 'a malformed stored config must not enable nudges');
  assert.equal(restored.recordHeartbeatNudge(ORIGIN, { now: at(100) }).outcome, 'disabled');

  // Pure helpers are total: an invalid/omitted config resolves to the disabled default.
  assert.equal(resolveHeartbeatConfig(undefined).enabled, false);
  assert.equal(resolveHeartbeatConfig({ enabled: true, maxNudges: 999 } as never).enabled, false);
  assert.equal(heartbeatDedupeKey('idle', 'x'), heartbeatDedupeKey('idle', 'x'));
  assert.notEqual(heartbeatDedupeKey('idle', 'x'), heartbeatDedupeKey('idle', 'y'));
});

// =================================================================================================
// 4. Budget / quiet / dedupe / window reset / CAS / breaker
// =================================================================================================

test('heartbeat 6: quiet gate, dedupe, budget exhaustion and window reset are all independent', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 1, intervalMs: 120_000 }, at(0));
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(10), dedupeKey: 'a' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(30), dedupeKey: 'a' }).outcome, 'recorded');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(40), dedupeKey: 'a' }).outcome, 'duplicate');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(60), dedupeKey: 'b' }).outcome, 'budget_exhausted');
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.nudgesInWindow, 1);

  // Crossing intervalMs opens a fresh window: the budget resets and the breaker clears. The quiet
  // gate is measured on the PRE-advance state, so the REAL idle time since the last heartbeat
  // (at(30)) decides it — a window advance must not make this very claim look instantly quiet (M1).
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(120), dedupeKey: 'b' }).outcome, 'recorded');
  let view = ledger.getHeartbeatState(ORIGIN);
  assert.equal(view.state?.windowStart, at(120));
  assert.equal(view.state?.nudgesInWindow, 1, 'the fresh window spent its first slot');
  // The new window's own quiet wait still gates the NEXT claim, and the budget is independent.
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(150), dedupeKey: 'b' }).outcome, 'duplicate');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(150), dedupeKey: 'c' }).outcome, 'budget_exhausted');
  view = ledger.getHeartbeatState(ORIGIN);
  assert.equal(view.state?.nudgesInWindow, 1);
  assert.deepEqual(view.state?.nudgeDedupe, { a: at(30), b: at(120) }, 'dedupe keys survive window resets');

  assert.equal(ledger.resetHeartbeatWindow(ORIGIN, at(200)), true);
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(230), dedupeKey: 'b' }).outcome, 'duplicate');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(230), dedupeKey: 'c' }).outcome, 'recorded');
});

test('heartbeat 6b (M1): the DEFAULT config fires at the window boundary and keeps a steady cadence', () => {
  const ledger = jsonLedger();
  // Defaults only: quietGraceMs === intervalMs === 900_000, maxNudges === 1.
  ledger.configureHeartbeat(ORIGIN, { enabled: true }, at(0));
  const view = ledger.getHeartbeatState(ORIGIN);
  assert.equal(view.config.quietGraceMs, HEARTBEAT_DEFAULT_QUIET_GRACE_MS);
  assert.equal(view.config.intervalMs, HEARTBEAT_DEFAULT_INTERVAL_MS);
  assert.equal(view.config.maxNudges, HEARTBEAT_DEFAULT_MAX_NUDGES);

  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(0), dedupeKey: 'w1' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(899), dedupeKey: 'w1' }).outcome, 'throttled');
  // M1: the window boundary must NOT throttle — the session really was idle for a full window.
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(900), dedupeKey: 'w1' }).outcome, 'recorded');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(901), dedupeKey: 'w2' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(1800), dedupeKey: 'w2' }).outcome, 'recorded');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(1801), dedupeKey: 'w3' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(2700), dedupeKey: 'w3' }).outcome, 'recorded');

  const state = ledger.getHeartbeatState(ORIGIN).state!;
  assert.equal(state.windowStart, at(2700), 'the window rolled forward with the last heartbeat');
  assert.equal(state.nudgesInWindow, 1, 'one heartbeat per window (MVP)');
  assert.deepEqual(state.nudgeDedupe, { w1: at(900), w2: at(1800), w3: at(2700) });
  // A heartbeat never disturbs the todo watchdog's own counters or the board's business facts.
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.watchdog.nudgesInEpoch, 0);
  assert.equal(board.watchdog.lastNudgeAt, undefined);
  assert.deepEqual(board.items, {});
});

test('heartbeat 6c (CR round 2 MUST): quietGraceMs > intervalMs still fires after the real quiet', () => {
  const ledger = jsonLedger();
  // Both values are independently legal (30s..24h). A throttled claim must NOT roll the window,
  // otherwise the new windowStart keeps re-anchoring the quiet gate and the heartbeat is silent forever.
  ledger.configureHeartbeat(ORIGIN,
    { enabled: true, quietGraceMs: 1_800_000, intervalMs: 900_000, maxNudges: 1 }, at(0));
  // The effective interval is clamped up to the quiet grace (no rejection, defaults unchanged).
  assert.equal(ledger.getHeartbeatState(ORIGIN).config.intervalMs, 1_800_000);
  for (const second of [0, 900, 1_500]) {
    assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(second), dedupeKey: `k-${second}` }).outcome, 'throttled');
  }
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.windowStart, at(0), 'throttled claims do not advance the window');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(1_800), dedupeKey: 'w1' }).outcome, 'recorded');
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.windowStart, at(1_800));
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(2_700), dedupeKey: 'w2' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(3_600), dedupeKey: 'w2' }).outcome, 'recorded');
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.nudgesInWindow, 1, 'one heartbeat per fresh window');
});

test('heartbeat 7: expectedWindowStart CAS guard rejects a stale read without spending budget', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 2 }, at(0));
  const read = ledger.getHeartbeatState(ORIGIN);
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 2 }, at(5));

  const stale = ledger.recordHeartbeatNudge(ORIGIN, {
    now: at(40), dedupeKey: 'a', expectedWindowStart: read.state!.windowStart,
  });
  assert.equal(stale.outcome, 'stale');
  assert.equal(stale.view.state?.nudgesInWindow, 0);
  const fresh = ledger.getHeartbeatState(ORIGIN);
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, {
    now: at(40), dedupeKey: 'a', expectedWindowStart: fresh.state!.windowStart,
  }).outcome, 'recorded');
});

test('heartbeat 8: breaker blocks the current window and a fresh window clears it', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000 }, at(0));
  assert.equal(ledger.openHeartbeatCircuit(ORIGIN), true);
  assert.equal(ledger.openHeartbeatCircuit(ORIGIN), false);
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(40), dedupeKey: 'a' }).outcome, 'conflict');
  assert.equal(ledger.resetHeartbeatWindow(ORIGIN, at(100)), true);
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.circuitOpen, undefined);
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(130), dedupeKey: 'a' }).outcome, 'recorded');
});

// =================================================================================================
// 5. Isolation from the todo Watchdog
// =================================================================================================

test('heartbeat 9: owner-wake cooldown is shared read-only; watchdog counters stay untouched', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 3, intervalMs: 600_000 }, at(0));
  assert.equal(ledger.recordAsyncTodoOwnerWake(ORIGIN, at(100)), true);
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(120), dedupeKey: 'owner' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(130), dedupeKey: 'owner' }).outcome, 'recorded');

  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.watchdog.lastOwnerWakeAt, at(100));
  assert.equal(board.watchdog.nudgesInEpoch, 0);
  assert.equal(board.watchdog.lastNudgeAt, undefined, 'heartbeat never writes the watchdog nudge anchor');
  assert.equal(board.heartbeat?.state?.nudgesInWindow, 1);
});

test('heartbeat 10: heartbeat budget and todo watchdog budget never consume each other', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000, maxNudges: 2, intervalMs: 600_000 }, at(0));
  const item = { title: 'Task', goal: 'Do the task' } as TodoUpdateItemInput;
  ledger.upsertAsyncTodos(ORIGIN, [item], { now: at(1) });

  let board = ledger.getAsyncTodoBoard(ORIGIN)!;
  const epoch = board.watchdog.epoch;
  const revision = board.boardRevision;
  assert.equal(Object.keys(board.items).length, 1);

  assert.equal(ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 1, boardRevision: revision, generatedAt: at(2),
    textSha256: 'a'.repeat(64), signature: 'sig', messageId: 'async-todo:m1',
  }).outcome, 'recorded');
  board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.watchdog.nudgesInEpoch, 1);
  assert.equal(board.heartbeat?.state?.nudgesInWindow, 0, 'a watchdog nudge does not spend heartbeat budget');

  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(31), dedupeKey: 'h1' }).outcome, 'recorded');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(62), dedupeKey: 'h2' }).outcome, 'recorded');
  board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.heartbeat?.state?.nudgesInWindow, 2);
  assert.equal(board.watchdog.nudgesInEpoch, 1, 'heartbeat nudges do not spend watchdog budget');

  assert.equal(ledger.recordAsyncTodoNudge(ORIGIN, {
    epoch, nudgeIndex: 2, boardRevision: revision, generatedAt: at(63),
    textSha256: 'b'.repeat(64), signature: 'sig2', messageId: 'async-todo:m2',
  }).outcome, 'recorded');
  board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.watchdog.nudgesInEpoch, 2);
  assert.equal(board.heartbeat?.state?.nudgesInWindow, 2, 'watchdog nudges do not spend heartbeat budget');
});

// =================================================================================================
// 6. No items / revision / timestamp / SSE writes; origin isolation
// =================================================================================================

test('heartbeat 11: configure and nudge never write items, boardRevision, updatedAt or SSE events', () => {
  const ledger = jsonLedger();
  ledger.upsertAsyncTodos(ORIGIN, [{ title: 'Task', goal: 'Do the task' } as TodoUpdateItemInput], { now: at(1) });
  const before = ledger.snapshot();
  const boardBefore = before.asyncTodos![ORIGIN]!;
  assert.equal(Object.keys(boardBefore.items).length, 1);

  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000 }, at(10));
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(40), dedupeKey: 'idle' }).outcome, 'recorded');

  const after = ledger.snapshot();
  const boardAfter = after.asyncTodos![ORIGIN]!;
  assert.equal(boardAfter.boardRevision, boardBefore.boardRevision);
  assert.equal(boardAfter.updatedAt, boardBefore.updatedAt);
  assert.deepEqual(boardAfter.items, boardBefore.items, 'no business todo item is ever added for a heartbeat');
  assert.deepEqual(after.events, before.events, 'no async_todo.* event / SSE frame is emitted');
  assert.equal(boardAfter.heartbeat?.state?.nudgesInWindow, 1);
});

test('heartbeat 12: origins are isolated by originSessionId', () => {
  const ledger = jsonLedger();
  ledger.configureHeartbeat(ORIGIN, { enabled: true, quietGraceMs: 30_000 }, at(0));
  assert.equal(ledger.recordHeartbeatNudge(OTHER, { now: at(100) }).outcome, 'disabled');
  assert.equal(ledger.getAsyncTodoBoard(OTHER), undefined, 'a heartbeat on another origin creates no board row');
  assert.equal(ledger.recordHeartbeatNudge(ORIGIN, { now: at(30), dedupeKey: 'a' }).outcome, 'recorded');

  ledger.configureHeartbeat(OTHER, { enabled: true, quietGraceMs: 60_000 }, at(0));
  assert.equal(ledger.recordHeartbeatNudge(OTHER, { now: at(30), dedupeKey: 'b' }).outcome, 'throttled');
  assert.equal(ledger.recordHeartbeatNudge(OTHER, { now: at(60), dedupeKey: 'b' }).outcome, 'recorded');
  assert.equal(ledger.getHeartbeatState(ORIGIN).state?.nudgesInWindow, 1);
  assert.equal(ledger.getHeartbeatState(OTHER).state?.nudgesInWindow, 1);
  assert.deepEqual(ledger.getHeartbeatState(ORIGIN).config, {
    enabled: true, quietGraceMs: 30_000,
    maxNudges: HEARTBEAT_DEFAULT_MAX_NUDGES, intervalMs: HEARTBEAT_DEFAULT_INTERVAL_MS,
  });
});
