/**
 * PR-A — Async Goal & Progressive Todo v1: the Todo ledger, CAS and compatibility storage.
 *
 * Every case drives the REAL modules: a real {@link JobLedger} over both backends (JSON and the
 * unified `gateway.sqlite`), the real SQLite schema/migration tools and the real gateway manifest
 * builder. Nothing here mocks the ledger, the storage or the projection: the point of PR-A is that
 * the plan is durable, CAS-serialized and readable from an old database, so a mock would prove
 * nothing.
 *
 * Design: `docs/design/async-goal-and-progressive-todo-20261210.md` (§3.1–§3.6, §4.1, §5.5, §7.2,
 * A2/A3/A4/A5/A6/A28/A32/A33/A36/A37/A38).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  AsyncTodoError, MAX_NON_TOMBSTONE_TODOS, MAX_TOMBSTONES, RESERVED_SYSTEM_TODO_ID_RE,
  assertTodoDependencyGraph, computeTodoContractDigest, normalizeTodoGates, projectTodoLifecycle,
  todoAcceptanceSpecSchema, todoDeleteInputSchema, todoDispatchInputOf, todoItemInputSchema,
  todoListSchema, todoUpdateItemInputSchema, todoWakePolicySchema,
  type AsyncTodoBoard, type TodoItem, type TodoItemView, type TodoJobFacts, type TodoPrSummary,
  type TodoUpdateItemInput,
} from '../src/execution/async-todo.js';
import { JobLedger, type LedgerJob, type LedgerState } from '../src/execution/ledger.js';
import { buildGatewayServiceManifest } from '../src/a2a/gateway.js';
import { SqliteGatewayStorage } from '../src/a2a/gateway-storage-sqlite.js';
import { exportSqliteToJson, migrateJsonStateToSqlite, verifySqliteState } from '../src/a2a/sqlite-migration.js';

const ORIGIN = 'session-todo-a';
const at = (n: number): string => new Date(Date.UTC(2026, 11, 10, 9, 0, n)).toISOString();

// -------------------------------------------------------------------------------------------------
// Fixtures / helpers
// -------------------------------------------------------------------------------------------------
const item = (overrides: Record<string, unknown> = {}): TodoUpdateItemInput =>
  ({ title: 'Task', goal: 'Do the task', ...overrides }) as TodoUpdateItemInput;

/** One real JSON-backed ledger (the default backend, exercised exactly as production runs it). */
function jsonLedger(): { ledger: JobLedger; writes: () => number } {
  let writes = 0;
  return { ledger: new JobLedger(undefined, () => { writes += 1; }), writes: () => writes };
}

type SqliteFixture = { ledger: JobLedger; storage: SqliteGatewayStorage; directory: string };

/** One real SQLite-backed ledger: the copy-on-write overlay + `persistDelta` path. */
function sqliteLedger(t: TestContext, label = 'todo'): SqliteFixture {
  const directory = mkdtempSync(join(tmpdir(), `gw-${label}-`));
  const storage = new SqliteGatewayStorage(directory);
  t.after(() => { try { storage.close(); } catch { /* already closed */ } rmSync(directory, { recursive: true, force: true }); });
  return { ledger: new JobLedger(undefined, () => {}, storage.ledgerBackend), storage, directory };
}

function makeBoard(items: Record<string, TodoItem>, overrides: Partial<AsyncTodoBoard> = {}): AsyncTodoBoard {
  return {
    schemaVersion: 1, originSessionId: ORIGIN, boardRevision: 1, items, orderCounter: Object.keys(items).length,
    todoIdSeq: Object.keys(items).length, tombstones: {}, watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} },
    createdAt: at(0), updatedAt: at(0), ...overrides,
  };
}

function makeTodo(overrides: Partial<TodoItem> & { todoId: string }): TodoItem {
  return {
    originSessionId: ORIGIN, title: 'Task', goal: 'Do the task', dependsOn: [], advancePolicy: 'coordinator',
    submitMode: 'turn_end', gates: { humanGate: false }, acceptance: { criteria: ['done'], allowHumanOverride: false },
    contractRevision: 1, contractDigest: 'a'.repeat(64), lifecycle: 'active', jobs: [], reviews: [], order: 1,
    wakePolicy: todoWakePolicySchema.parse({}), todoRevision: 1, createdAt: at(0), updatedAt: at(0), ...overrides,
  };
}

const facts = (overrides: Partial<TodoJobFacts> & { jobId: string }): TodoJobFacts =>
  ({ executionStatus: 'working', ...overrides });

/** A real job in the real ledger, so binding rules are exercised against real Job records. */
function prepareJob(ledger: JobLedger, purpose = 'todo work'): LedgerJob {
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'target-a', roleId: 'worker' }, input: { task: purpose } });
  return prepared.job;
}

/** Drive a real job to a terminal status through the ledger's own lifecycle API. */
function finishJob(ledger: JobLedger, job: LedgerJob): void {
  const attemptId = job.currentAttemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { taskId: `task-${job.jobId}` });
  ledger.observe(attemptId, { executionStatus: 'completed', resultAvailable: true, resultRevision: 'r1', resultDigest: 'b'.repeat(64) });
}

const expectAsyncTodoError = (code: AsyncTodoError['code'], pattern?: RegExp) => (error: unknown): boolean => {
  assert.ok(error instanceof AsyncTodoError, `expected AsyncTodoError, got ${String(error)}`);
  assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
  if (pattern) assert.match(error.message, pattern);
  return true;
};

// =================================================================================================
// 1. Schema boundaries (A4 / A38 / atomic-task exclusivity / reserved id namespace)
// =================================================================================================
test('1: todo item schema rejects the illegal contracts and normalizes humanGate explicitly', () => {
  // --- A38: auto_advance may not bypass an explicit human gate; person may not lower it. -----------
  const autoWithHuman = todoItemInputSchema.safeParse(item({ advancePolicy: 'auto_advance', gates: { humanGate: true } }));
  assert.equal(autoWithHuman.success, false);
  if (!autoWithHuman.success) {
    assert.deepEqual(autoWithHuman.error.issues.map(issue => issue.path.join('.')), ['advancePolicy']);
    assert.match(autoWithHuman.error.issues[0]!.message, /auto_advance cannot bypass/);
  }
  const personWithoutHuman = todoItemInputSchema.safeParse(item({ advancePolicy: 'person', gates: { humanGate: false } }));
  assert.equal(personWithoutHuman.success, false);
  if (!personWithoutHuman.success) {
    assert.deepEqual(personWithoutHuman.error.issues.map(issue => issue.path.join('.')), ['gates.humanGate']);
    assert.match(personWithoutHuman.error.issues[0]!.message, /person advancePolicy requires humanGate=true/);
  }
  // The legal combinations stay accepted.
  assert.equal(todoItemInputSchema.safeParse(item({ advancePolicy: 'auto_advance' })).success, true);
  assert.equal(todoItemInputSchema.safeParse(item({ advancePolicy: 'person' })).success, true);
  assert.equal(todoItemInputSchema.safeParse(item({ advancePolicy: 'person', gates: { humanGate: true } })).success, true);

  // --- normalization always emits an explicit boolean, never an omitted value. -------------------
  assert.deepEqual(normalizeTodoGates(undefined, 'coordinator'), { humanGate: false });
  assert.deepEqual(normalizeTodoGates({}, 'auto_advance'), { humanGate: false });
  assert.deepEqual(normalizeTodoGates({}, 'person'), { humanGate: true });
  assert.deepEqual(normalizeTodoGates({ humanGate: true }, 'coordinator'), { humanGate: true });
  assert.equal(normalizeTodoGates({ humanGate: false }, 'coordinator').humanGate, false);

  // --- atomicTaskId and acceptance.requiredArtifacts are mutually exclusive. ---------------------
  const duplicated = todoItemInputSchema.safeParse(item({
    atomicTaskId: 'audit.pack-1', acceptance: { criteria: ['done'], requiredArtifacts: ['out/report.md'] },
  }));
  assert.equal(duplicated.success, false);
  if (!duplicated.success) {
    assert.deepEqual(duplicated.error.issues.map(issue => issue.path.join('.')), ['acceptance.requiredArtifacts']);
    assert.match(duplicated.error.issues[0]!.message, /frozen package outputs/);
  }
  assert.equal(todoItemInputSchema.safeParse(item({ atomicTaskId: 'audit.pack-1', acceptance: { criteria: ['done'] } })).success, true);

  // --- defaults: coordinator / turn_end / no dependency / wake policy defaults. ------------------
  const parsed = todoItemInputSchema.parse(item());
  assert.equal(parsed.advancePolicy, 'coordinator');
  assert.equal(parsed.submitMode, 'turn_end');
  assert.deepEqual(parsed.dependsOn, []);
  assert.deepEqual(todoWakePolicySchema.parse({}), {
    scope: 'on_each', notifyOnTerminal: true, nudgeWhenIdle: true, quietGraceMs: 900_000, maxNudges: 1,
  });
  // A partial wake policy still resolves every field to its default.
  assert.deepEqual(todoWakePolicySchema.parse({ scope: 'on_failure_only' }).notifyOnTerminal, true);
  // The 15-minute default is inside the retained inline range; the boundaries are still enforced.
  assert.equal(todoWakePolicySchema.safeParse({ quietGraceMs: 900_000, maxNudges: 1 }).success, true);
  for (const invalid of [{ quietGraceMs: 29_999 }, { quietGraceMs: 86_400_001 }, { maxNudges: -1 }, { maxNudges: 11 }]) {
    assert.equal(todoWakePolicySchema.safeParse(invalid).success, false, `${JSON.stringify(invalid)} must stay out of range`);
  }

  // --- the delete shape is a stable id plus delete:true, never a goal edit. ----------------------
  assert.equal(todoDeleteInputSchema.safeParse({ todoId: 'todo-1', delete: true }).success, true);
  assert.equal(todoDeleteInputSchema.safeParse({ todoId: 'todo-1', delete: true, goal: 'sneak' }).success, false);
  assert.equal(todoDeleteInputSchema.safeParse({ todoId: 'todo-1' }).success, false);
  assert.equal(todoUpdateItemInputSchema.safeParse({ todoId: 'todo-1', delete: true }).success, true);
  assert.equal(todoUpdateItemInputSchema.safeParse(item({ todoId: 't-1' })).success, true);

  // --- the schema itself must NOT reserve `todo-<seq>` (that would kill updates and deletes). ----
  assert.equal(RESERVED_SYSTEM_TODO_ID_RE.test('todo-7'), true);
  assert.equal(RESERVED_SYSTEM_TODO_ID_RE.test('todo-7-x'), false);
  assert.equal(todoItemInputSchema.safeParse(item({ todoId: 'todo-7' })).success, true);
  assert.equal(todoDeleteInputSchema.safeParse({ todoId: 'todo-7', delete: true }).success, true);

  // --- acceptance must carry at least one criterion; goal-derived default is min 1 entry. -------
  assert.equal(todoAcceptanceSpecSchema.safeParse({ criteria: [] }).success, false);
  assert.equal(todoAcceptanceSpecSchema.safeParse({ criteria: ['done'] }).success, true);
});

test('2: contract digest is deterministic and changes only with contract content', () => {
  const base = {
    todoId: 'todo-1', originSessionId: ORIGIN, title: 'Task', goal: 'Do it', dependsOn: ['todo-0'],
    advancePolicy: 'coordinator' as const, submitMode: 'turn_end' as const,
    gates: { humanGate: false }, acceptance: { criteria: ['done'], allowHumanOverride: false },
  };
  const digest = computeTodoContractDigest(base);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(computeTodoContractDigest({ ...base, gates: { humanGate: false } }), digest, 'same content, same digest');
  assert.notEqual(computeTodoContractDigest({ ...base, goal: 'Do it differently' }), digest);
  assert.notEqual(computeTodoContractDigest({ ...base, gates: { humanGate: true } }), digest);
  assert.notEqual(computeTodoContractDigest({ ...base, acceptance: { criteria: ['done'], allowHumanOverride: true } }), digest);
  assert.notEqual(computeTodoContractDigest({ ...base, dependsOn: [] }), digest);
});

test('3: dependency graph rejects self dependencies, unknown dependencies and cycles (A4)', () => {
  const self = makeTodo({ todoId: 'todo-1', dependsOn: ['todo-1'] });
  assert.throws(() => assertTodoDependencyGraph({ 'todo-1': self }), expectAsyncTodoError('invalid', /cannot depend on itself/));

  const unknown = makeTodo({ todoId: 'todo-1', dependsOn: ['todo-9'] });
  assert.throws(() => assertTodoDependencyGraph({ 'todo-1': unknown }), expectAsyncTodoError('invalid', /unknown todo todo-9/));

  const a = makeTodo({ todoId: 'todo-1', dependsOn: ['todo-2'] });
  const b = makeTodo({ todoId: 'todo-2', dependsOn: ['todo-3'] });
  const c = makeTodo({ todoId: 'todo-3', dependsOn: ['todo-1'] });
  assert.throws(() => assertTodoDependencyGraph({ 'todo-1': a, 'todo-2': b, 'todo-3': c }), expectAsyncTodoError('invalid', /cycle/));

  // A legal DAG passes.
  assert.doesNotThrow(() => assertTodoDependencyGraph({
    'todo-1': makeTodo({ todoId: 'todo-1' }),
    'todo-2': makeTodo({ todoId: 'todo-2', dependsOn: ['todo-1'] }),
    'todo-3': makeTodo({ todoId: 'todo-3', dependsOn: ['todo-1', 'todo-2'] }),
  }));
});

test('4: reserved todo namespace rejects a NEW custom id but allows update/delete of an issued id', () => {
  const { ledger } = jsonLedger();
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'todo-42' })]),
    expectAsyncTodoError('invalid', /gateway-reserved/));

  // The gateway issues `todo-1`; it stays editable and deletable like any other todo.
  const created = ledger.upsertAsyncTodos(ORIGIN, [item()]);
  assert.equal(created.items[0]!.todoId, 'todo-1');
  assert.equal(created.boardRevision, 1);
  const edited = ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'todo-1', title: 'Renamed', goal: 'New goal' })]);
  assert.equal(edited.items[0]!.title, 'Renamed');
  assert.equal(edited.items[0]!.todoRevision, 2);
  const deleted = ledger.upsertAsyncTodos(ORIGIN, [{ todoId: 'todo-1', delete: true }]);
  assert.deepEqual(deleted.items, []);
  assert.deepEqual(Object.keys(ledger.getAsyncTodoBoard(ORIGIN)!.tombstones ?? {}), ['todo-1']);
  assert.equal(ledger.getAsyncTodo(ORIGIN, 'todo-1'), undefined);
});

test('5: an upsert rejects a dependency cycle, an unknown dependency and a self dependency at write time', () => {
  const { ledger } = jsonLedger();
  const a = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'A', goal: 'A' })]);
  const aId = a.items[0]!.todoId;
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: aId, dependsOn: [aId] })]),
    expectAsyncTodoError('invalid', /cannot depend on itself/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ dependsOn: ['todo-999'] })]),
    expectAsyncTodoError('invalid', /unknown todo todo-999/));

  // A -> B -> A across two batches must fail on the second batch, and the second batch must leave
  // NOTHING behind (no board revision bump, no partial item).
  const b = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'B', goal: 'B', dependsOn: [aId] })]);
  const bId = b.items[0]!.todoId;
  const revisionBefore = ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision;
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: aId, title: 'A', goal: 'A', dependsOn: [bId] })]),
    expectAsyncTodoError('invalid', /cycle/));
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision, revisionBefore, 'a rejected batch never bumps the board');
  assert.deepEqual(ledger.getAsyncTodo(ORIGIN, aId)!.dependsOn, [], 'the rejected dependency was not written');
});

test('6: deleting a todo another todo depends on is rejected instead of orphaning the graph', () => {
  const { ledger } = jsonLedger();
  const a = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'A', goal: 'A' })]);
  const aId = a.items[0]!.todoId;
  ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'B', goal: 'B', dependsOn: [aId] })]);
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [{ todoId: aId, delete: true }]),
    expectAsyncTodoError('invalid', /unknown todo/));
  assert.ok(ledger.getAsyncTodo(ORIGIN, aId), 'the dependency target survived the rejected delete');
});

// =================================================================================================
// 2. CAS, idempotency and the bidirectional binding rules (A2/A3/A5/A6/A37)
// =================================================================================================
for (const backend of ['json', 'sqlite'] as const) {
  test(`7 (${backend}): 20 concurrent writers on one expectedBoardRevision — exactly one wins, the rest 409`, async t => {
    const ledger = backend === 'json' ? jsonLedger().ledger : sqliteLedger(t, 'cas').ledger;
    ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'seed', goal: 'seed' })]);
    const expected = ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision;

    let success = 0;
    const conflicts: AsyncTodoError[] = [];
    await Promise.all(Array.from({ length: 20 }, (_unused, index) => Promise.resolve().then(() => {
      try {
        ledger.upsertAsyncTodos(ORIGIN, [item({ title: `writer-${index}`, goal: `writer-${index}` })], { expectedBoardRevision: expected });
        success += 1;
      } catch (error) {
        assert.ok(error instanceof AsyncTodoError);
        assert.equal(error.code, 'conflict');
        conflicts.push(error);
      }
    })));

    assert.equal(success, 1, 'exactly one writer may own the revision');
    assert.equal(conflicts.length, 19);
    assert.match(conflicts[0]!.message, /Board revision conflict/);
    const board = ledger.getAsyncTodoBoard(ORIGIN)!;
    assert.equal(board.boardRevision, expected + 1, 'only the winner advanced the board');
    assert.equal(Object.keys(board.items).length, 2, 'the 19 losers wrote no todo');
  });
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`8 (${backend}): the same clientRequestId replays idempotently and never advances the board again`, async t => {
    const ledger = backend === 'json' ? jsonLedger().ledger : sqliteLedger(t, 'replay').ledger;
    const first = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Once', goal: 'Once' })], { clientRequestId: 'req-1' });
    const boardAfterFirst = ledger.getAsyncTodoBoard(ORIGIN)!;
    assert.equal(first.replayed, false);

    const replay = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Once', goal: 'Once' })], { clientRequestId: 'req-1' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.boardRevision, first.boardRevision);
    assert.deepEqual(replay.items.map(entry => entry.todoId), first.items.map(entry => entry.todoId));
    const boardAfterReplay = ledger.getAsyncTodoBoard(ORIGIN)!;
    assert.equal(boardAfterReplay.boardRevision, boardAfterFirst.boardRevision, 'a replay must not advance the revision');
    assert.equal(Object.keys(boardAfterReplay.items).length, 1, 'a replay must not create a second todo');

    // The replay answers even when the caller carries the now-stale expected revision.
    const staleReplay = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Once', goal: 'Once' })],
      { clientRequestId: 'req-1', expectedBoardRevision: first.boardRevision - 1 });
    assert.equal(staleReplay.replayed, true);

    // A different id is a new request and does advance the board.
    const next = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Second', goal: 'Second' })], { clientRequestId: 'req-2' });
    assert.equal(next.replayed, false);
    assert.equal(next.boardRevision, first.boardRevision + 1);
  });
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`9 (${backend}): two concurrent dispatchers cannot bind the same todo (A2)`, async t => {
    const ledger = backend === 'json' ? jsonLedger().ledger : sqliteLedger(t, 'bind').ledger;
    const todoId = ledger.upsertAsyncTodos(ORIGIN, [item()]).items[0]!.todoId;
    const firstJob = prepareJob(ledger, 'first');
    const secondJob = prepareJob(ledger, 'second');

    let success = 0;
    await Promise.all([firstJob, secondJob].map(job => Promise.resolve().then(() => {
      try { ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId); success += 1; } catch (error) {
        assert.ok(error instanceof AsyncTodoError);
        assert.equal(error.code, 'conflict');
      }
    })));
    assert.equal(success, 1, 'only one job may own an active link');
    const todo = ledger.getAsyncTodo(ORIGIN, todoId)!;
    assert.equal(todo.jobs.filter(link => link.active).length, 1);
    const boundJobId = todo.jobs[0]!.jobId;
    assert.equal(ledger.snapshot().jobs[boundJobId]!.asyncTodoId, todoId, 'the job side is written in the same transaction');
    const unbound = [firstJob, secondJob].find(job => job.jobId !== boundJobId)!;
    assert.equal(ledger.snapshot().jobs[unbound.jobId]!.asyncTodoId, undefined);

    // Re-binding the same pair is idempotent (no duplicate link).
    ledger.bindJobToAsyncTodo(ORIGIN, todoId, boundJobId);
    assert.equal(ledger.getAsyncTodo(ORIGIN, todoId)!.jobs.length, 1);
  });
}

test('10: a dispatched todo freezes its contract (A5) and refuses deletion while the job runs (A37)', () => {
  const { ledger } = jsonLedger();
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Plan', goal: 'Plan' })]).items[0]!.todoId;
  const job = prepareJob(ledger);
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);

  // A5: goal / gates / acceptance edits are rejected once an unfinished job is bound.
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Plan', goal: 'Changed goal' })]),
    expectAsyncTodoError('conflict', /already dispatched/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Plan', goal: 'Plan', gates: { humanGate: true } })]),
    expectAsyncTodoError('conflict', /already dispatched/));
  assert.equal(ledger.getAsyncTodo(ORIGIN, todoId)!.goal, 'Plan', 'the frozen goal is unchanged');

  // Re-sending the identical contract is not an edit and does not conflict.
  const same = ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Plan', goal: 'Plan' })]);
  assert.equal(same.items[0]!.contractDigest, ledger.getAsyncTodo(ORIGIN, todoId)!.contractDigest);

  // A37: a todo with an unfinished job cannot be deleted.
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [{ todoId, delete: true }]),
    expectAsyncTodoError('conflict', /unfinished bound job/));
  assert.ok(ledger.getAsyncTodo(ORIGIN, todoId), 'the todo survives the rejected delete');

  // Once the job is terminal the soft delete is allowed and leaves a tombstone (history preserved).
  finishJob(ledger, job);
  const deleted = ledger.upsertAsyncTodos(ORIGIN, [{ todoId, delete: true }]);
  assert.deepEqual(deleted.items, []);
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(board.items[todoId], undefined);
  assert.equal(board.tombstones?.[todoId]?.todoId, todoId);
  assert.equal(ledger.snapshot().jobs[job.jobId]!.asyncTodoId, todoId, 'the job keeps its historical todoId');
});

test('11: one job cannot be bound to two todos (A6), and a bound job can still be re-linked to its own todo', () => {
  const { ledger } = jsonLedger();
  const first = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'One', goal: 'One' })]).items[0]!.todoId;
  const second = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Two', goal: 'Two' })]).items[0]!.todoId;
  const job = prepareJob(ledger);
  ledger.bindJobToAsyncTodo(ORIGIN, first, job.jobId);
  assert.throws(() => ledger.bindJobToAsyncTodo(ORIGIN, second, job.jobId),
    expectAsyncTodoError('conflict', /already bound to async todo/));
  assert.deepEqual(ledger.getAsyncTodoBoard(ORIGIN)!.items[second]!.jobs, [], 'the original binding is untouched');

  // The reverse direction: a second job must not steal an already-bound todo.
  const otherJob = prepareJob(ledger, 'other');
  assert.throws(() => ledger.bindJobToAsyncTodo(ORIGIN, first, otherJob.jobId),
    expectAsyncTodoError('conflict', /already bound to unfinished job/));
  assert.equal(ledger.snapshot().jobs[otherJob.jobId]!.asyncTodoId, undefined);
});

test('12: binding honors the per-todo revision CAS and refuses an unknown todo or a foreign job', () => {
  const { ledger } = jsonLedger();
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item()]).items[0]!.todoId;
  const job = prepareJob(ledger);
  const revision = ledger.getAsyncTodo(ORIGIN, todoId)!.todoRevision;
  assert.throws(() => ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId, { expectedTodoRevision: revision + 5 }),
    expectAsyncTodoError('conflict', /Todo revision conflict/));
  assert.throws(() => ledger.bindJobToAsyncTodo(ORIGIN, 'todo-404', job.jobId),
    expectAsyncTodoError('not_found', /No async todo todo-404/));
  assert.throws(() => ledger.bindJobToAsyncTodo('other-origin', todoId, job.jobId),
    expectAsyncTodoError('not_found', /No async todo board/));
  const foreign = ledger.prepare({ originSessionId: 'other-session', targetSnapshot: { targetId: 'target-a' }, input: { task: 'elsewhere' } }).job;
  assert.throws(() => ledger.bindJobToAsyncTodo(ORIGIN, todoId, foreign.jobId, { expectedTodoRevision: revision }),
    (error: unknown) => error instanceof Error && /Job not found in origin scope/.test(error.message));
});

test('13: a todoId referenced by a historical job or step can never be re-purposed', () => {
  // A ledger that already knows a job whose history points at `custom-1` (and a step that points at
  // `custom-2`), with no live todo and no tombstone: the only thing standing in the way is history.
  const job: LedgerJob = {
    sourceId: 'source-history', jobId: 'job-history', originSessionId: ORIGIN, accessScopeRef: ORIGIN,
    originKind: 'session', originRef: ORIGIN, targetId: 'target-a', currentAttemptId: 'att-history',
    executionStatus: 'completed', inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 2,
    createdAt: at(0), updatedAt: at(1), provenance: 'native', asyncTodoId: 'custom-1',
    steps: [{
      stepId: 'step-custom-2', title: 'Historical step', dependsOn: [], submitMode: 'turn_end',
      gates: { humanGate: false }, status: 'passed', attemptCount: 1, scriptBounceCount: 0, qaRevisionCount: 0,
      rubricBounceCount: 0, gateReceipts: {}, updatedAt: at(1), asyncTodoId: 'custom-2',
    }],
  };
  const state: LedgerState = {
    version: 1, sourceId: 'source-history', jobs: { 'job-history': job }, attempts: {}, requests: {},
    events: [], nextSequence: 2, acceptances: {}, asyncTodos: {},
  };
  const ledger = new JobLedger(state, () => {});
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'custom-1', title: 'Reuse', goal: 'Reuse' })]),
    expectAsyncTodoError('conflict', /already referenced by a historical job or step/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'custom-2', title: 'Reuse step', goal: 'Reuse' })]),
    expectAsyncTodoError('conflict', /already referenced by a historical job or step/));
  // A brand-new id is fine: the guard is about re-use, not about having history at all.
  assert.equal(ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'custom-3', title: 'Fresh', goal: 'Fresh' })]).items[0]!.todoId, 'custom-3');
});

// =================================================================================================
// 3. Caps, tombstones and O(1) non-revival (A28)
// =================================================================================================
test('14: the 201st non-tombstone todo is rejected and a rejected batch writes nothing (A28)', () => {
  const { ledger } = jsonLedger();
  for (let batch = 0; batch < 4; batch += 1) {
    const items = Array.from({ length: 50 }, (_unused, index) => item({ title: `t-${batch}-${index}`, goal: `goal-${batch}-${index}` }));
    const result = ledger.upsertAsyncTodos(ORIGIN, items);
    assert.equal(result.items.length, 50);
  }
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(Object.keys(board.items).length, MAX_NON_TOMBSTONE_TODOS);
  assert.equal(board.todoIdSeq, MAX_NON_TOMBSTONE_TODOS);
  const revision = board.boardRevision;

  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'overflow', goal: 'overflow' })]),
    expectAsyncTodoError('limit', /at most 200 todos/));
  // A batch that deletes one and adds two still exceeds the cap, and must write neither.
  const victim = Object.keys(board.items)[0]!;
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [
    { todoId: victim, delete: true },
    item({ title: 'add-1', goal: 'add-1' }),
    item({ title: 'add-2', goal: 'add-2' }),
  ]), expectAsyncTodoError('limit', /at most 200 todos/));
  const after = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(after.boardRevision, revision, 'the rejected batch bumped nothing');
  assert.equal(Object.keys(after.items).length, MAX_NON_TOMBSTONE_TODOS);
  assert.deepEqual(after.tombstones, {}, 'the rejected batch deleted nothing');

  // A batch that deletes one and adds one fits exactly.
  const swapped = ledger.upsertAsyncTodos(ORIGIN, [{ todoId: victim, delete: true }, item({ title: 'swap', goal: 'swap' })]);
  assert.equal(swapped.items.length, 1);
  assert.equal(Object.keys(ledger.getAsyncTodoBoard(ORIGIN)!.items).length, MAX_NON_TOMBSTONE_TODOS);
});

test('15: tombstones are capped at 100, evicting the earliest deletedAt first (FIFO)', () => {
  const { ledger } = jsonLedger();
  const created: string[] = [];
  for (let batch = 0; batch < 3; batch += 1) {
    const result = ledger.upsertAsyncTodos(ORIGIN, Array.from({ length: 50 }, (_unused, index) =>
      item({ title: `t-${batch}-${index}`, goal: `goal-${batch}-${index}` })));
    created.push(...result.items.map(entry => entry.todoId));
  }
  assert.equal(created.length, 150);

  // Delete all 150 with an explicitly increasing timestamp so FIFO order is deterministic.
  created.forEach((todoId, index) => {
    ledger.upsertAsyncTodos(ORIGIN, [{ todoId, delete: true }], { now: at(index) });
  });
  const board = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.deepEqual(Object.keys(board.items), []);
  const tombstones = Object.values(board.tombstones ?? {});
  assert.equal(tombstones.length, MAX_TOMBSTONES);
  const kept = new Set(tombstones.map(entry => entry.todoId));
  // The first 50 deletes (earliest deletedAt) were evicted; the newest 100 remain.
  for (const todoId of created.slice(0, 50)) assert.equal(kept.has(todoId), false, `${todoId} should be evicted`);
  for (const todoId of created.slice(50)) assert.equal(kept.has(todoId), true, `${todoId} should be retained`);
  assert.equal(board.todoIdSeq, 150, 'the id sequence is unaffected by the tombstone sweep');

  // A deleted system id never comes back: the next issue skips every used sequence number.
  const next = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'fresh', goal: 'fresh' })]).items[0]!;
  assert.equal(next.todoId, 'todo-151');
  // And an explicitly requested `todo-<n>` is refused by the reserved namespace (never revived).
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'todo-1', title: 'zombie', goal: 'zombie' })]),
    expectAsyncTodoError('invalid', /gateway-reserved/));
});

test('16: a deleted custom id is rejected from ever being reused (tombstone or not)', () => {
  const { ledger } = jsonLedger();
  ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'custom-1', title: 'Custom', goal: 'Custom' })]);
  ledger.upsertAsyncTodos(ORIGIN, [{ todoId: 'custom-1', delete: true }]);
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: 'custom-1', title: 'Again', goal: 'Again' })]),
    expectAsyncTodoError('conflict', /deleted and can never be reused/));
});

// =================================================================================================
// 4. The pure four-state projection
// =================================================================================================
test('17: lifecycle is a pure projection of facts, never a stored execution status', () => {
  const dependency = makeTodo({ todoId: 'todo-1', terminalReason: 'accepted' });
  const waiting = makeTodo({ todoId: 'todo-2', dependsOn: ['todo-1'] });
  const missing = makeTodo({ todoId: 'todo-3', dependsOn: ['todo-9'] });
  const board = makeBoard({ 'todo-1': dependency, 'todo-2': waiting, 'todo-3': missing });
  const noJobs = (): undefined => undefined;

  assert.equal(projectTodoLifecycle(dependency, board, noJobs), 'terminal');
  assert.equal(projectTodoLifecycle(waiting, board, noJobs), 'active', 'a satisfied dependency with no job is dispatchable');
  assert.equal(projectTodoLifecycle(missing, board, noJobs), 'parked_waiting', 'an unmet dependency parks the todo');
  assert.equal(projectTodoLifecycle(makeTodo({ todoId: 'todo-4', dependsOn: ['todo-2'] }), board, noJobs), 'parked_waiting');

  // A running job keeps the todo active; a human-blocked step / pending request blocks it.
  const running = makeTodo({ todoId: 'todo-5', jobs: [{ jobId: 'job-1', active: true, boundAt: at(0) }] });
  const runningBoard = makeBoard({ 'todo-5': running });
  const lookup = (map: Record<string, TodoJobFacts>) => (jobId: string): TodoJobFacts | undefined => map[jobId];
  assert.equal(projectTodoLifecycle(running, runningBoard, lookup({ 'job-1': facts({ jobId: 'job-1' }) })), 'active');
  assert.equal(projectTodoLifecycle(running, runningBoard, lookup({ 'job-1': facts({ jobId: 'job-1', executionStatus: 'input_required' }) })), 'blocked_human');
  assert.equal(projectTodoLifecycle(running, runningBoard, lookup({
    'job-1': facts({ jobId: 'job-1', currentStepId: 's2', steps: [{ stepId: 's2', status: 'awaiting_approval' }] }),
  })), 'blocked_human');
  assert.equal(projectTodoLifecycle(running, runningBoard, lookup({
    'job-1': facts({ jobId: 'job-1', currentStepId: 's2', steps: [{ stepId: 's2', status: 'blocked' }] }),
  })), 'blocked_human');

  // A finished job awaiting business acceptance is still active; accepted makes it terminal...
  assert.equal(projectTodoLifecycle(running, runningBoard, lookup({ 'job-1': facts({ jobId: 'job-1', executionStatus: 'completed' }) })), 'active');
  const accepted = makeTodo({
    todoId: 'todo-6', jobs: [{ jobId: 'job-2', active: true, boundAt: at(0) }],
    reviews: [{ reviewId: 'rev-1', attemptId: 'att-1', resultRevision: 'r1', resultDigest: 'c'.repeat(64), reviewStatus: 'accepted', recordedAt: at(1) }],
  });
  const acceptedBoard = makeBoard({ 'todo-6': accepted });
  assert.equal(projectTodoLifecycle(accepted, acceptedBoard, lookup({ 'job-2': facts({ jobId: 'job-2', executionStatus: 'completed' }) })), 'terminal');
  // ...but never while the bound job is still unfinished (hard rule: no terminal with a live job).
  assert.equal(projectTodoLifecycle(accepted, acceptedBoard, lookup({ 'job-2': facts({ jobId: 'job-2', executionStatus: 'working' }) })), 'active');
  // A changes_requested verdict keeps it awaiting acceptance.
  const bounced = makeTodo({
    todoId: 'todo-7', jobs: [{ jobId: 'job-3', active: true, boundAt: at(0) }],
    reviews: [{ reviewId: 'rev-2', attemptId: 'att-2', resultRevision: 'r1', resultDigest: 'd'.repeat(64), reviewStatus: 'changes_requested', recordedAt: at(1) }],
  });
  assert.equal(projectTodoLifecycle(bounced, makeBoard({ 'todo-7': bounced }), lookup({ 'job-3': facts({ jobId: 'job-3', executionStatus: 'completed' }) })), 'active');

  // A `person` contract waits on the person once the job is finished.
  const person = makeTodo({ todoId: 'todo-8', advancePolicy: 'person', gates: { humanGate: true }, jobs: [{ jobId: 'job-4', active: true, boundAt: at(0) }] });
  assert.equal(projectTodoLifecycle(person, makeBoard({ 'todo-8': person }), lookup({ 'job-4': facts({ jobId: 'job-4', executionStatus: 'completed' }) })), 'blocked_human');
  assert.equal(projectTodoLifecycle(person, makeBoard({ 'todo-8': person }), lookup({ 'job-4': facts({ jobId: 'job-4' }) })), 'active');

  // §3.3 rule 2 is absolute: while a bound job is unfinished NO terminal fact may win, not even an
  // explicit cancel reason, and not an accepted review sitting on the same record.
  const canceled = makeTodo({ todoId: 'todo-9', terminalReason: 'canceled', jobs: [{ jobId: 'job-5', active: true, boundAt: at(0) }] });
  assert.equal(projectTodoLifecycle(canceled, makeBoard({ 'todo-9': canceled }), lookup({ 'job-5': facts({ jobId: 'job-5' }) })), 'active');
  assert.equal(projectTodoLifecycle(canceled, makeBoard({ 'todo-9': canceled }), lookup({ 'job-5': facts({ jobId: 'job-5', executionStatus: 'canceled' }) })), 'terminal');
  const acceptedButRunning = makeTodo({
    todoId: 'todo-10', terminalReason: 'accepted', jobs: [{ jobId: 'job-6', active: true, boundAt: at(0) }],
    reviews: [{ reviewId: 'rev-3', attemptId: 'att-3', resultRevision: 'r1', resultDigest: 'a'.repeat(64), reviewStatus: 'accepted', recordedAt: at(1) }],
  });
  assert.equal(projectTodoLifecycle(acceptedButRunning, makeBoard({ 'todo-10': acceptedButRunning }), lookup({ 'job-6': facts({ jobId: 'job-6' }) })), 'active');

  // Purity: the projection never mutates its inputs (deep-frozen objects would throw on write).
  const frozenBoard = makeBoard({ 'todo-5': makeTodo({ todoId: 'todo-5', jobs: [{ jobId: 'job-1', active: true, boundAt: at(0) }] }) });
  deepFreeze(frozenBoard);
  assert.doesNotThrow(() => projectTodoLifecycle(frozenBoard.items['todo-5']!, frozenBoard, lookup({ 'job-1': facts({ jobId: 'job-1' }) })));
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

// =================================================================================================
// 5. SQLite storage: atomic failure, restart read-back, migration round trip (A32/A33)
// =================================================================================================
test('18: a SQLite write failure rolls back the memory overlay and the disk file (A33)', t => {
  const { ledger, storage } = sqliteLedger(t, 'rollback');
  ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Stable', goal: 'Stable' })]);
  const before = ledger.getAsyncTodoBoard(ORIGIN)!;

  // Inject a real SQLite failure inside `persistDelta` (the same code path a disk error takes).
  storage.db.exec("CREATE TRIGGER todo_write_guard BEFORE INSERT ON ledger_async_todos BEGIN SELECT RAISE(ABORT, 'injected todo write failure'); END");
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Should not land', goal: 'nope' })])
    , (error: unknown) => error instanceof Error && /injected todo write failure/.test(error.message));

  const after = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.deepEqual(after, before, 'the in-memory board is exactly the pre-failure board');
  const rows = storage.db.get('SELECT COUNT(*) AS c FROM ledger_async_todos');
  assert.equal(Number(rows!.c), 1, 'the failed transaction left no extra row');
  const stored = storage.db.get('SELECT board_json FROM ledger_async_todos');
  assert.equal(JSON.parse(String(stored!.board_json)).boardRevision, before.boardRevision, 'the stored board is unchanged');

  // Once the failure is removed the ledger keeps working — the overlay was discarded, not poisoned.
  storage.db.exec('DROP TRIGGER todo_write_guard');
  const recovered = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Recovered', goal: 'Recovered' })]);
  assert.equal(recovered.boardRevision, before.boardRevision + 1);
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision, recovered.boardRevision);
});

test('19: SQLite online restart reads back the identical board (A32)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gw-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Seed a board that already carries the two "awkward" fields (a tombstone and watchdog nudge slots),
  // then persist it through a real mutation, so the round trip has to carry them, not just the items.
  const seeded: AsyncTodoBoard = makeBoard({
    'todo-1': makeTodo({
      todoId: 'todo-1', title: 'First', goal: 'First goal', dependsOn: [],
      jobs: [{ jobId: 'job-seeded', active: true, boundAt: at(0), lastAttemptId: 'att-seeded', lastExecutionStatus: 'completed' }],
    }),
    'todo-2': makeTodo({ todoId: 'todo-2', title: 'Second', goal: 'Second goal', dependsOn: ['todo-1'] }),
  }, {
    boardRevision: 3, todoIdSeq: 2, orderCounter: 2,
    tombstones: { 'custom-gone': { todoId: 'custom-gone', deletedAt: at(3) } },
    watchdog: {
      epoch: 2, quietSince: at(2), lastNudgeAt: at(3), nudgesInEpoch: 1, lastSignature: 'sig-1',
      nudgeSlots: { '2:1': { boardRevision: 3, generatedAt: at(3), textSha256: 'e'.repeat(64) } },
    },
  });
  const initialState: LedgerState = {
    version: 1, sourceId: 'source-restart', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 9,
    acceptances: {}, asyncTodos: { [ORIGIN]: seeded },
  };
  const first = new SqliteGatewayStorage(directory);
  const ledger = new JobLedger(initialState, () => {}, first.ledgerBackend);
  ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Third', goal: 'Third goal' })]);
  const expected = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(Object.keys(expected.items).length, 3);
  first.close();

  const second = new SqliteGatewayStorage(directory);
  const loaded = second.loadHotState().ledger;
  try {
    assert.ok(loaded, 'the ledger state was persisted');
    assert.equal(loaded!.sourceId, 'source-restart');
    const board = loaded!.asyncTodos?.[ORIGIN];
    assert.ok(board, 'the board came back from SQLite');
    assert.equal(board!.boardRevision, expected.boardRevision);
    assert.equal(board!.todoIdSeq, expected.todoIdSeq);
    assert.deepEqual(board!.items, expected.items, 'items, jobs links and lifecycles survive exactly');
    assert.deepEqual(board!.watchdog.nudgeSlots, expected.watchdog.nudgeSlots);
    assert.deepEqual(board!.tombstones, expected.tombstones);
    assert.equal(board!.items['todo-1']!.jobs.length, 1);

    // The reopened ledger continues from the restored board with a working CAS.
    const resumed = new JobLedger(loaded, () => {}, second.ledgerBackend);
    const next = resumed.upsertAsyncTodos(ORIGIN, [item({ title: 'Fourth', goal: 'Fourth' })], { expectedBoardRevision: board!.boardRevision });
    assert.equal(next.boardRevision, board!.boardRevision + 1);
  } finally {
    second.close();
  }
});

test('20: an old SQLite database without ledger_async_todos still loads as empty boards (no migration)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gw-olddb-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const original = new SqliteGatewayStorage(directory);
  new JobLedger(undefined, () => {}, original.ledgerBackend).upsertAsyncTodos(ORIGIN, [item()]);
  original.close();

  // Simulate a database written before PR-A existed: the table simply is not there.
  const reopened = new SqliteGatewayStorage(directory);
  try {
    reopened.db.exec('DROP TABLE ledger_async_todos');
    const loaded = reopened.loadHotState().ledger;
    assert.deepEqual(loaded?.asyncTodos, {}, 'a missing table reads as no boards, not as an error');
    assert.ok(reopened.db.get("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'ledger_async_todos'"),
      'the missing table is created in place so later writes succeed');
    // The ledger can write a board again on the upgraded database.
    const upgraded = new JobLedger(loaded, () => {}, reopened.ledgerBackend);
    const result = upgraded.upsertAsyncTodos(ORIGIN, [item({ title: 'After upgrade', goal: 'upgrade' })]);
    assert.equal(result.boardRevision, 1);
    assert.equal(Object.keys(upgraded.getAsyncTodoBoard(ORIGIN)!.items).length, 1);
  } finally {
    reopened.close();
  }
});

// --- Offline JSON <-> SQLite round trip -----------------------------------------------------------
function gatewayJsonWithBoards(directory: string, ledger: Record<string, unknown>): string {
  const stateDirectory = join(directory, 'state');
  mkdirSync(stateDirectory, { recursive: true });
  writeFileSync(join(stateDirectory, 'gateway.json'), JSON.stringify({
    version: 2, jobs: [], notices: [], ledger,
  }, null, 2));
  return stateDirectory;
}

function ledgerFixture(asyncTodos?: Record<string, AsyncTodoBoard>): Record<string, unknown> {
  return {
    version: 1, sourceId: 'source-pr-a', jobs: {}, attempts: {}, requests: {}, events: [], nextSequence: 7,
    acceptances: {}, ...(asyncTodos ? { asyncTodos } : {}),
  };
}

test('21: JSON -> SQLite -> verify -> export round-trips the Todo boards losslessly (A32)', t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-migrate-todo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const board = makeBoard({
    'todo-1': makeTodo({
      todoId: 'todo-1', title: 'Ship it', goal: 'Ship the release', dependsOn: [],
      jobs: [{ jobId: 'job-a', active: true, boundAt: at(0), lastAttemptId: 'att-a', lastExecutionStatus: 'working' }],
    }),
    'todo-2': makeTodo({ todoId: 'todo-2', title: 'Then verify', goal: 'Verify the release', dependsOn: ['todo-1'] }),
  }, {
    boardRevision: 4, todoIdSeq: 2, orderCounter: 2,
    tombstones: { 'todo-0': { todoId: 'todo-0', deletedAt: at(1) } },
    watchdog: { epoch: 2, quietSince: at(2), lastNudgeAt: at(3), nudgesInEpoch: 1, lastSignature: 'sig-1', nudgeSlots: { '2:1': { boardRevision: 4, generatedAt: at(3), textSha256: 'f'.repeat(64) } } },
  });
  const source = ledgerFixture({ [ORIGIN]: board });
  const stateDirectory = gatewayJsonWithBoards(root, source);

  const report = migrateJsonStateToSqlite(stateDirectory);
  assert.equal(report.ok, true);
  assert.equal(report.tableCounts.ledger_async_todos, 1, 'the board occupies exactly one row');

  const verified = verifySqliteState(report.dbPath, stateDirectory);
  assert.equal(verified.ok, true);
  assert.equal(verified.comparedWithSource, true);
  assert.equal(verified.tableCounts.ledger_async_todos, 1);

  const outDirectory = join(root, 'exported');
  exportSqliteToJson(report.dbPath, outDirectory);
  const exported = JSON.parse(readFileSync(join(outDirectory, 'gateway.json'), 'utf8')) as Record<string, any>;
  assert.deepEqual(exported.ledger, source, 'the exported ledger is structurally identical to the source');
  const exportedBoards = (exported.ledger as { asyncTodos: Record<string, AsyncTodoBoard> }).asyncTodos;
  assert.deepEqual(exportedBoards[ORIGIN], board, 'the board survives byte-for-byte as a value');
  assert.equal(exportedBoards[ORIGIN]!.watchdog.nudgeSlots['2:1']!.textSha256, 'f'.repeat(64));
});

test('22: an old JSON state without asyncTodos migrates and exports without adding the key', t => {
  const root = mkdtempSync(join(tmpdir(), 'gw-migrate-old-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = ledgerFixture();
  const stateDirectory = gatewayJsonWithBoards(root, source);
  const report = migrateJsonStateToSqlite(stateDirectory);
  assert.equal(report.tableCounts.ledger_async_todos, 0);
  assert.equal(verifySqliteState(report.dbPath, stateDirectory).ok, true);

  const outDirectory = join(root, 'exported');
  exportSqliteToJson(report.dbPath, outDirectory);
  const exported = JSON.parse(readFileSync(join(outDirectory, 'gateway.json'), 'utf8')) as Record<string, any>;
  assert.deepEqual(exported.ledger, source);
  assert.equal('asyncTodos' in exported.ledger, false, 'a live export must not invent an empty collection');

  // And the ledger reads that historical state as "no boards", not as an error.
  const ledger = new JobLedger(source as unknown as LedgerState, () => {});
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN), undefined);
  assert.deepEqual(ledger.listAsyncTodos(ORIGIN), []);
});

test('23: the read view projects queueDelivery live from the job and never writes it onto the board', () => {
  const origin = ORIGIN;
  const board = makeBoard({ 'todo-1': makeTodo({ todoId: 'todo-1', jobs: [{ jobId: 'job-q', active: true, boundAt: at(0) }] }) });
  const job: LedgerJob = {
    sourceId: 'source-view', jobId: 'job-q', originSessionId: origin, accessScopeRef: origin, originKind: 'session',
    originRef: origin, targetId: 'target-a', currentAttemptId: 'att-q', executionStatus: 'completed',
    inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 3, createdAt: at(0), updatedAt: at(1), provenance: 'native',
    asyncTodoQueueId: 'queue-1', queueRevision: 2,
    queueDelivery: {
      deliverySeq: 1, transitionKey: 'k1', attemptId: 'att-queue-delivery', resultRevision: 'queue-job-q-d1',
      resultDigest: 'a'.repeat(64), businessAcceptanceRecorded: false,
    },
  };
  const state: LedgerState = {
    version: 1, sourceId: 'source-view', jobs: { 'job-q': job }, attempts: {}, requests: {}, events: [], nextSequence: 2,
    acceptances: {}, asyncTodos: { [origin]: board },
  };
  const ledger = new JobLedger(state, () => {});
  const view = ledger.getAsyncTodo(origin, 'todo-1')!;
  assert.deepEqual(view.jobs[0]!.queueDelivery, job.queueDelivery);
  assert.equal(view.jobs[0]!.jobId, 'job-q');
  const listed = ledger.listAsyncTodos(origin)[0]!;
  assert.equal(listed.jobs[0]!.queueDelivery?.deliverySeq, 1);
  // The stored link itself never gained the field: the board is still exactly what was persisted.
  assert.equal('queueDelivery' in ledger.getAsyncTodoBoard(origin)!.items['todo-1']!.jobs[0]!, false);
});

// =================================================================================================
// 6. Public surface: /manifest bytes are unchanged (A36)
// =================================================================================================
test('24: the gateway manifest stays at exactly 252,716 bytes with the Async Todo ledger in place (A36)', () => {
  const manifest = buildGatewayServiceManifest(36814);
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  assert.equal(bytes, 252_716, 'manifest baseline is 252716 after PR #176 + P1-6');
  assert.ok(bytes <= 257_964, 'manifest red line is 257,964 bytes');
});

// =================================================================================================
// 7. Round 2 CR regressions (M1 idempotency, M2 frozen contract, M3 cold history, S1/S2 revisions)
// =================================================================================================
for (const backend of ['json', 'sqlite'] as const) {
  test(`25 (${backend}): a reused clientRequestId with a different batch is a 409, a true retry replays the recorded snapshot (M1)`, async t => {
    const ledger = backend === 'json' ? jsonLedger().ledger : sqliteLedger(t, 'idem').ledger;
    const created = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Original', goal: 'Original goal' })], { clientRequestId: 'req-a' });
    const originalId = created.items[0]!.todoId;
    const originalItem = structuredClone(created.items[0]!);

    // A different goal, a different dependency list and a delete under the SAME key are all rejected.
    assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Original', goal: 'Another goal' })], { clientRequestId: 'req-a' }),
      expectAsyncTodoError('conflict', /already used for a different async todo batch/));
    assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Original', goal: 'Original goal', dependsOn: ['todo-9'] })], { clientRequestId: 'req-a' }),
      expectAsyncTodoError('conflict', /already used for a different async todo batch/));
    assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [{ todoId: originalId, delete: true }], { clientRequestId: 'req-a' }),
      expectAsyncTodoError('conflict', /already used for a different async todo batch/));
    assert.deepEqual(ledger.getAsyncTodo(ORIGIN, originalId)!.goal, 'Original goal', 'the rejected intents changed nothing');
    assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.tombstones?.[originalId], undefined);

    // Unrelated later writes must not let a replay stitch a new answer out of the current board.
    ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Later', goal: 'Later goal' })], { clientRequestId: 'req-b' });
    ledger.upsertAsyncTodos(ORIGIN, [{ todoId: originalId, delete: true }]);
    const replay = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Original', goal: 'Original goal' })], { clientRequestId: 'req-a' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.boardRevision, created.boardRevision, 'the original revision is returned, not the current one');
    assert.deepEqual(replay.items, [originalItem], 'the original items snapshot is returned verbatim');
  });
}

test('26: the idempotency record (digest + snapshot) survives a SQLite restart (M1)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gw-idem-restart-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = new SqliteGatewayStorage(directory);
  const ledger = new JobLedger(undefined, () => {}, first.ledgerBackend);
  const created = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Durable', goal: 'Durable goal' })], { clientRequestId: 'req-restart' });
  ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Noise', goal: 'Noise goal' })]);
  first.close();

  const second = new SqliteGatewayStorage(directory);
  try {
    const resumed = new JobLedger(second.loadHotState().ledger, () => {}, second.ledgerBackend);
    const replay = resumed.upsertAsyncTodos(ORIGIN, [item({ title: 'Durable', goal: 'Durable goal' })], { clientRequestId: 'req-restart' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.boardRevision, created.boardRevision);
    assert.deepEqual(replay.items, [created.items[0]!]);
    assert.throws(() => resumed.upsertAsyncTodos(ORIGIN, [item({ title: 'Durable', goal: 'Other goal' })], { clientRequestId: 'req-restart' }),
      expectAsyncTodoError('conflict', /already used for a different async todo batch/));
  } finally {
    second.close();
  }
});

/** Drive a real job to `failed` (the terminal status the frozen-contract rule must also cover). */
function failJob(ledger: JobLedger, job: LedgerJob): void {
  const attemptId = job.currentAttemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { taskId: `task-fail-${job.jobId}` });
  ledger.observe(attemptId, { executionStatus: 'failed', diagnostic: 'boom' });
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`27 (${backend}): a dispatched contract stays frozen after the job is terminal — completed AND failed (M2/A5)`, async t => {
    const ledger = backend === 'json' ? jsonLedger().ledger : sqliteLedger(t, 'freeze').ledger;
    const completedId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Done', goal: 'Done goal' })]).items[0]!.todoId;
    const completedJob = prepareJob(ledger, 'completed');
    ledger.bindJobToAsyncTodo(ORIGIN, completedId, completedJob.jobId);
    finishJob(ledger, completedJob);

    const failedId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Broke', goal: 'Broke goal' })]).items[0]!.todoId;
    const failedJob = prepareJob(ledger, 'failed');
    ledger.bindJobToAsyncTodo(ORIGIN, failedId, failedJob.jobId);
    failJob(ledger, failedJob);

    for (const todoId of [completedId, failedId]) {
      const before = ledger.getAsyncTodo(ORIGIN, todoId)!;
      assert.ok(before.jobs.length > 0);
      const base = { todoId, title: before.title, goal: before.goal };
      assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ ...base, goal: `${before.goal} changed` })]),
        expectAsyncTodoError('conflict', /already dispatched/), 'goal edit after a terminal job must be refused');
      assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ ...base, gates: { humanGate: true } })]),
        expectAsyncTodoError('conflict', /already dispatched/), 'gate edit after a terminal job must be refused');
      assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ ...base, acceptance: { criteria: ['a different definition of done'] } })]),
        expectAsyncTodoError('conflict', /already dispatched/), 'acceptance edit after a terminal job must be refused');
      assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ ...base, title: `${before.title} x` })]),
        expectAsyncTodoError('conflict', /already dispatched/));
      const after = ledger.getAsyncTodo(ORIGIN, todoId)!;
      assert.equal(after.contractDigest, before.contractDigest, 'the frozen contract digest never moved');
      assert.equal(after.goal, before.goal);
      assert.equal(after.gates.humanGate, before.gates.humanGate);
      assert.equal(after.contractRevision, before.contractRevision);
      // A terminal todo is still soft-deletable (A37 unchanged).
      ledger.upsertAsyncTodos(ORIGIN, [{ todoId, delete: true }]);
      assert.equal(ledger.getAsyncTodo(ORIGIN, todoId), undefined);
    }
  });
}

/**
 * Archive one terminal job through the real cold-archive path of each backend: SQLite moves the row to
 * the cold partition, JSON hands the planned records to the ledger as its archive source.
 */
function archiveJob(ledger: JobLedger, storage: SqliteGatewayStorage | undefined, jobId: string): void {
  const plan = ledger.planColdArchive(new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(), {});
  assert.ok(plan.jobIds.includes(jobId), 'the finished job is cold-archive eligible');
  if (storage) {
    storage.archiveColdBatch({
      nowIso: new Date().toISOString(), jobs: [], notices: [], cancellations: {}, pptRuns: {}, reportRuns: {},
      processRequests: [], executionNotices: [], ledgerJobIds: plan.jobIds,
    });
  }
  ledger.commitColdArchive(plan.jobIds);
  if (!storage) ledger.setArchivedLedgerSource(() => ({ jobs: plan.jobs, attempts: plan.attempts, events: plan.events, requests: plan.requests }));
}

for (const backend of ['json', 'sqlite'] as const) {
  test(`28 (${backend}): a cold-archived job still forbids reviving its custom todoId after the tombstone was evicted (M3)`, async t => {
    const fixture = backend === 'json' ? undefined : sqliteLedger(t, 'cold');
    const ledger = fixture ? fixture.ledger : jsonLedger().ledger;
    const storage = fixture?.storage;

    const customId = 'custom-cold';
    ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: customId, title: 'Cold', goal: 'Cold goal' })]);
    const job = prepareJob(ledger, 'cold job');
    ledger.bindJobToAsyncTodo(ORIGIN, customId, job.jobId);
    finishJob(ledger, job);
    archiveJob(ledger, storage, job.jobId);
    // The job is no longer hot: only the cold record remembers the todoId.
    assert.equal(ledger.snapshot().jobs[job.jobId], undefined);

    // Soft delete, then push the tombstone out of the bounded FIFO with 105 later deletes.
    ledger.upsertAsyncTodos(ORIGIN, [{ todoId: customId, delete: true }], { now: at(0) });
    const filler: string[] = [];
    for (let batch = 0; batch < 3; batch += 1) {
      filler.push(...ledger.upsertAsyncTodos(ORIGIN, Array.from({ length: 35 }, (_unused, index) =>
        item({ title: `filler-${batch}-${index}`, goal: `filler-${batch}-${index}` }))).items.map(entry => entry.todoId));
    }
    filler.forEach((todoId, index) => ledger.upsertAsyncTodos(ORIGIN, [{ todoId, delete: true }], { now: at(index + 1) }));
    const board = ledger.getAsyncTodoBoard(ORIGIN)!;
    assert.equal(Object.keys(board.tombstones ?? {}).length, MAX_TOMBSTONES);
    assert.equal(board.tombstones?.[customId], undefined, 'the tombstones no longer remember this id (bounded FIFO)');
    // No unbounded id ledger was introduced to compensate.
    assert.deepEqual(Object.keys(board).sort(), [
      'boardRevision', 'createdAt', 'items', 'orderCounter', 'originSessionId', 'schemaVersion', 'todoIdSeq', 'tombstones', 'updatedAt', 'watchdog',
    ]);

    // The cold job still owns the id, so re-creating it with a different goal is refused.
    assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId: customId, title: 'Zombie', goal: 'Different goal' })]),
      expectAsyncTodoError('conflict', /already referenced by a historical job or step/));
    assert.equal(ledger.getAsyncTodo(ORIGIN, customId), undefined);
  });
}

test('29: an update is a patch — omitted metadata is preserved and a no-op edit never bumps a revision (S1)', () => {
  const { ledger } = jsonLedger();
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item({
    title: 'Plan', goal: 'Plan goal', waveId: 'wave-1', replacesTodoId: 'custom-old', order: 42,
    wakePolicy: { scope: 'on_wave_all', maxNudges: 1 },
  })]).items[0]!.todoId;
  const created = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(created.waveId, 'wave-1');
  assert.equal(created.order, 42);
  assert.equal(created.wakePolicy.scope, 'on_wave_all');
  assert.equal(created.wakePolicy.maxNudges, 1);
  assert.equal(created.wakePolicy.quietGraceMs, 900_000, 'unspecified wake keys still take their defaults');

  // Before dispatch the contract is still editable (title is part of the frozen contract) and every
  // omitted metadata field survives the edit.
  ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Renamed before dispatch', goal: 'Plan goal' })]);
  const renamed = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(renamed.title, 'Renamed before dispatch');
  assert.equal(renamed.waveId, 'wave-1', 'waveId is preserved when omitted');
  assert.equal(renamed.replacesTodoId, 'custom-old', 'replacesTodoId is preserved when omitted');
  assert.equal(renamed.order, 42, 'order is preserved when omitted');
  assert.equal(renamed.wakePolicy.maxNudges, 1, 'wakePolicy is preserved when omitted');

  // Dispatch it: from here on the contract is frozen, but metadata is still patchable.
  const job = prepareJob(ledger, 'patch job');
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);
  const dispatched = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Renamed after dispatch', goal: 'Plan goal' })]),
    expectAsyncTodoError('conflict', /already dispatched/), 'a contract field (title) is frozen once dispatched');

  // A partial wakePolicy patch merges onto the recorded policy instead of resetting it.
  const revisionBefore = ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision;
  const patchedResult = ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, wakePolicy: { maxNudges: 2 },
  })]);
  assert.equal(patchedResult.boardRevision, revisionBefore + 1, 'a real metadata change bumps the revision once');
  const patched = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(patched.wakePolicy.maxNudges, 2);
  assert.equal(patched.wakePolicy.scope, 'on_wave_all', 'an untouched wake key keeps its recorded value');
  assert.equal(patched.waveId, 'wave-1', 'the metadata patch did not erase waveId');
  assert.equal(patched.order, 42);
  assert.equal(patched.todoRevision, dispatched.todoRevision + 1);

  // Re-sending exactly the same content is a no-op: no revision, no timestamp, no byte change.
  const boardBefore = ledger.getAsyncTodoBoard(ORIGIN)!;
  const noop = ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, wakePolicy: { maxNudges: 2 },
  })]);
  assert.equal(noop.boardRevision, boardBefore.boardRevision, 'a no-op edit must not bump the board revision');
  const unchanged = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(unchanged.updatedAt, boardBefore.updatedAt);
  assert.deepEqual(unchanged.items, boardBefore.items);
  assert.equal(unchanged.items[todoId]!.todoRevision, patched.todoRevision);
});

test('30: an idempotent re-bind only bumps the board when the projected facts really changed (S2)', () => {
  const { ledger } = jsonLedger();
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Bind', goal: 'Bind goal' })]).items[0]!.todoId;
  const job = prepareJob(ledger, 'rebind job');
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);
  const bound = ledger.getAsyncTodoBoard(ORIGIN)!;
  const linkBefore = bound.items[todoId]!.jobs[0]!;

  // Nothing moved: an identical re-bind must not rewrite one byte of the board.
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);
  const untouched = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(untouched.boardRevision, bound.boardRevision, 'an unchanged re-bind never bumps the revision');
  assert.equal(untouched.updatedAt, bound.updatedAt);
  assert.deepEqual(untouched.items[todoId]!.jobs, [linkBefore]);
  assert.equal(untouched.items[todoId]!.todoRevision, bound.items[todoId]!.todoRevision);

  // The job really moved on (dispatching, then working), so the projected link changes and the
  // revision moves with it — one bump per real fact change, never a silent byte change.
  ledger.markDispatching(job.currentAttemptId);
  ledger.accept(job.currentAttemptId, { taskId: 'task-rebind' });
  ledger.observe(job.currentAttemptId, { executionStatus: 'working' });
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);
  const moved = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(moved.boardRevision, bound.boardRevision + 1);
  assert.equal(moved.items[todoId]!.jobs[0]!.lastExecutionStatus, 'working');
  assert.equal(moved.items[todoId]!.todoRevision, bound.items[todoId]!.todoRevision + 1);
});

// =================================================================================================
// 8. Round 3 CR: the digest must be computed from the MERGED contract, not the defaulted input
// =================================================================================================
test('31: re-sending only {todoId,title,goal} cannot change a contract that carries caseId/atomicTaskId/dependsOn/gates/acceptance (M1/S2)', () => {
  const { ledger } = jsonLedger();
  const dependencyId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Dependency', goal: 'Dependency goal' })]).items[0]!.todoId;
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item({
    title: 'Rich', goal: 'Rich goal', caseId: 'case-1', atomicTaskId: 'audit.pack-1',
    dependsOn: [dependencyId], gates: { script: { checks: ['out/report.md'] }, humanGate: true },
    acceptance: { criteria: ['report exists'], allowHumanOverride: true },
  })]).items[0]!.todoId;
  const created = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(created.caseId, 'case-1');
  assert.equal(created.atomicTaskId, 'audit.pack-1');
  assert.deepEqual(created.dependsOn, [dependencyId]);
  assert.equal(created.gates.humanGate, true);
  assert.equal(created.acceptance.allowHumanOverride, true);

  const boardBefore = ledger.getAsyncTodoBoard(ORIGIN)!;
  const sequenceBefore = ledger.snapshot().nextSequence;
  const eventsBefore = ledger.snapshot().events.length;
  const replay = ledger.upsertAsyncTodos(ORIGIN, [item({ todoId, title: 'Rich', goal: 'Rich goal' })]);

  const after = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(after.contractDigest, created.contractDigest, 'the merged contract is identical, so the digest is too');
  assert.equal(after.contractRevision, created.contractRevision);
  assert.equal(after.caseId, 'case-1', 'caseId survives an update that omits it');
  assert.equal(after.atomicTaskId, 'audit.pack-1');
  assert.deepEqual(after.dependsOn, [dependencyId]);
  assert.deepEqual(after.gates, created.gates);
  assert.deepEqual(after.acceptance, created.acceptance);
  assert.equal(after.todoRevision, created.todoRevision, 'no revision bump for a no-op edit');
  assert.equal(after.updatedAt, created.updatedAt);

  const boardAfter = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.equal(boardAfter.boardRevision, boardBefore.boardRevision, 'the board revision is untouched');
  assert.equal(boardAfter.updatedAt, boardBefore.updatedAt);
  assert.deepEqual(boardAfter.items, boardBefore.items);
  assert.equal(replay.boardRevision, boardBefore.boardRevision);
  // S1: a no-op without a clientRequestId appends no idle event and burns no sequence number.
  assert.equal(ledger.snapshot().nextSequence, sequenceBefore, 'no sequence number is consumed');
  assert.equal(ledger.snapshot().events.length, eventsBefore, 'no idle board event is appended');
});

test('32: a dispatched todo can still patch wakePolicy/waveId/order without a false 409, and keeps its contract (M1/S2)', () => {
  const { ledger } = jsonLedger();
  const dependencyId = ledger.upsertAsyncTodos(ORIGIN, [item({ title: 'Dependency', goal: 'Dependency goal' })]).items[0]!.todoId;
  const todoId = ledger.upsertAsyncTodos(ORIGIN, [item({
    title: 'Rich dispatched', goal: 'Rich goal', caseId: 'case-2', atomicTaskId: 'audit.pack-2',
    dependsOn: [dependencyId], gates: { checklist: { checklistRefs: ['checklists/audit.json'] }, humanGate: true },
    acceptance: { criteria: ['audit signed off'], allowHumanOverride: false },
    waveId: 'wave-9', order: 7,
  })]).items[0]!.todoId;
  const job = prepareJob(ledger, 'rich job');
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, job.jobId);
  const dispatched = ledger.getAsyncTodo(ORIGIN, todoId)!;
  const revisionBefore = ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision;

  // Patch only metadata: the contract is untouched, so the frozen-contract guard must not fire.
  const patched = ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, wakePolicy: { maxNudges: 2 },
  })]);
  assert.equal(patched.boardRevision, revisionBefore + 1, 'a real metadata change bumps the revision once');

  const after = ledger.getAsyncTodo(ORIGIN, todoId)!;
  assert.equal(after.contractDigest, dispatched.contractDigest, 'the frozen contract is byte-identical');
  assert.equal(after.contractRevision, dispatched.contractRevision);
  assert.equal(after.caseId, 'case-2');
  assert.equal(after.atomicTaskId, 'audit.pack-2');
  assert.deepEqual(after.dependsOn, [dependencyId]);
  assert.deepEqual(after.gates, dispatched.gates);
  assert.deepEqual(after.acceptance, dispatched.acceptance);
  assert.equal(after.waveId, 'wave-9');
  assert.equal(after.order, 7);
  assert.equal(after.wakePolicy.maxNudges, 2);
  assert.equal(after.wakePolicy.scope, dispatched.wakePolicy.scope);

  // An explicitly different contract field still hits the frozen-contract wall.
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, caseId: 'case-3',
  })]), expectAsyncTodoError('conflict', /already dispatched/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, atomicTaskId: 'audit.pack-3',
  })]), expectAsyncTodoError('conflict', /already dispatched/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, dependsOn: [],
  })]), expectAsyncTodoError('conflict', /already dispatched/));
  assert.throws(() => ledger.upsertAsyncTodos(ORIGIN, [item({
    todoId, title: dispatched.title, goal: dispatched.goal, acceptance: { criteria: ['other'] },
  })]), expectAsyncTodoError('conflict', /already dispatched/));
  assert.equal(ledger.getAsyncTodo(ORIGIN, todoId)!.contractDigest, dispatched.contractDigest);
});

test('33: issueId passes through without affecting contractDigest, todoListSchema defaults includePrs=true, and TodoItemView carries readonly prs', () => {
  // Schema validation for issueId (valid, trimmed, omitted, invalid).
  assert.equal(todoItemInputSchema.parse(item({ issueId: '  iss_01j9pm0001  ' })).issueId, 'iss_01j9pm0001');
  assert.equal(todoItemInputSchema.parse(item({})).issueId, undefined);
  assert.equal(todoItemInputSchema.safeParse(item({ issueId: '' })).success, false);
  assert.equal(todoItemInputSchema.safeParse(item({ issueId: '   ' })).success, false);
  assert.equal(todoItemInputSchema.safeParse(item({ issueId: 'x'.repeat(129) })).success, false);

  // todoListSchema includePrs defaults to true, accepts false/true, and rejects non-boolean/unknown keys.
  assert.equal(todoListSchema.parse({}).includePrs, true);
  assert.equal(todoListSchema.parse({ includePrs: true }).includePrs, true);
  assert.equal(todoListSchema.parse({ includePrs: false }).includePrs, false);
  assert.equal(todoListSchema.safeParse({ includePrs: 'yes' }).success, false);
  assert.equal(todoListSchema.safeParse({ extraField: 1 }).success, false);

  // Ledger round-trip: issueId persists, survives metadata-only patch, and never alters contractDigest.
  const { ledger } = jsonLedger();
  const withoutIssue = ledger.upsertAsyncTodos(ORIGIN, [
    todoItemInputSchema.parse({ todoId: 'todo-digest-a', title: 'Same', goal: 'Same contract goal' }),
  ]).items[0]!;
  const withIssue = ledger.upsertAsyncTodos(ORIGIN, [
    todoItemInputSchema.parse({ todoId: 'todo-digest-a', title: 'Same', goal: 'Same contract goal', issueId: 'iss_01j9pm0001' }),
  ]).items[0]!;
  assert.equal(withIssue.issueId, 'iss_01j9pm0001');
  assert.equal(withIssue.contractDigest, withoutIssue.contractDigest, 'issueId must never enter contractDigest');
  assert.equal(withIssue.contractRevision, withoutIssue.contractRevision, 'issueId change must not bump contractRevision');

  // Omitting issueId on a subsequent patch keeps the recorded issueId intact.
  const kept = ledger.upsertAsyncTodos(ORIGIN, [
    todoItemInputSchema.parse({ todoId: 'todo-digest-a', title: 'Same', goal: 'Same contract goal', order: 5 }),
  ]).items[0]!;
  assert.equal(kept.issueId, 'iss_01j9pm0001');
  assert.equal(kept.contractDigest, withoutIssue.contractDigest);
  assert.equal(todoDispatchInputOf(kept).issueId, 'iss_01j9pm0001');

  // Changing issueId after dispatch does not trip the frozen-contract guard.
  const job = prepareJob(ledger, 'issue linked job');
  ledger.bindJobToAsyncTodo(ORIGIN, 'todo-digest-a', job.jobId);
  const relinked = ledger.upsertAsyncTodos(ORIGIN, [
    todoItemInputSchema.parse({ todoId: 'todo-digest-a', title: 'Same', goal: 'Same contract goal', issueId: 'iss_01j9pm0002' }),
  ]).items[0]!;
  assert.equal(relinked.issueId, 'iss_01j9pm0002');
  assert.equal(relinked.contractDigest, withoutIssue.contractDigest);

  // Verify TodoPrSummary / TodoItemView readonly projection typing.
  const prSummary: TodoPrSummary = {
    prId: 'pr_01j9pm0010',
    shortRef: '!1',
    scopeRoot: '/workspace/monorepo',
    revision: 2,
    kind: 'code',
    state: 'open',
    latestVerdict: 'comment',
    summary: '实现前置契约扩展',
    filePath: '/workspace/monorepo/.1agents/pm/prs/0001-prereq/PR.md',
    updatedAt: at(10),
  };
  const viewWithPrs: TodoItemView = { ...relinked, prs: [prSummary] };
  assert.equal(viewWithPrs.prs?.[0]?.prId, 'pr_01j9pm0010');
  assert.equal(viewWithPrs.prs?.[0]?.latestVerdict, 'comment');
});
