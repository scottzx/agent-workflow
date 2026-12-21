/**
 * S1 (a2a side): read-only derived Todo relations on the A2A Todo API / tool and on the workbench
 * HTTP routes.
 *
 * The tests drive the real adapter, the real workbench projection and the real gateway over HTTP.
 * The authoritative type/field/diagnostic vocabulary comes from the execution-owned
 * `packages/service/src/execution/todo-relations.ts` (commit 7d756356), not from a restated outline.
 *
 * NOTE: the S1 contract makes `depth` a `number` that is ALWAYS finite (a cycle node gets a finite
 * depth via the cycle-safe DFS), not `null`. These tests assert that real contract.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';
import {
  deriveTodoRelationProjection, derivedRowKey, TODO_DERIVED_RELATION_DESCRIPTION,
  type TodoDerivedRelationRow, type TodoDerivedRelationScope,
} from '../src/a2a/todo-relation-view.js';
import type { AsyncTodoBoard, TodoItem } from '../src/execution/async-todo.js';
import type { LedgerJob, LedgerState } from '../src/execution/ledger.js';
import { getWorkbenchTodo, listWorkbenchTodos, type WorkbenchSource } from '../src/execution/workbench.js';

const AT = '2026-12-21T00:00:00.000Z';
const WORKBENCH_TOKEN = 's1-workbench-readonly-token';
const ORIGIN = 's1-owner';

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

function makeTodo(input: Partial<TodoItem> & { todoId: string; originSessionId: string }): TodoItem {
  return {
    title: input.todoId,
    goal: `goal of ${input.todoId}`,
    dependsOn: [],
    advancePolicy: 'coordinator',
    submitMode: 'turn_end',
    gates: {},
    acceptance: { criteria: [] },
    lifecycle: 'active',
    jobs: [],
    reviews: [],
    order: 0,
    wakePolicy: { scope: 'on_each', notifyOnTerminal: false, nudgeWhenIdle: false },
    contractRevision: 1,
    contractDigest: 'digest',
    todoRevision: 1,
    createdAt: AT,
    updatedAt: AT,
    ...input,
  } as TodoItem;
}

function makeBoard(originSessionId: string, items: TodoItem[],
  tombstones?: Record<string, { todoId: string; deletedAt: string }>): AsyncTodoBoard {
  return {
    schemaVersion: 1,
    originSessionId,
    boardRevision: 1,
    items: Object.fromEntries(items.map(item => [item.todoId, item])),
    orderCounter: items.length,
    todoIdSeq: items.length,
    watchdog: { epoch: 0, nudgesInEpoch: 0, nudgeSlots: {} },
    ...(tombstones ? { tombstones } : {}),
    createdAt: AT,
    updatedAt: AT,
  };
}

function makeJob(input: Partial<LedgerJob> & { jobId: string; originSessionId: string }): LedgerJob {
  const { jobId, originSessionId, ...rest } = input;
  return {
    sourceId: 'local',
    accessScopeRef: originSessionId,
    originKind: 'session',
    originRef: originSessionId,
    targetId: 'host:test',
    currentAttemptId: '',
    executionStatus: 'completed',
    inFlightAttemptIds: [],
    unresolvedAttemptIds: [],
    jobVersion: 1,
    createdAt: AT,
    updatedAt: AT,
    provenance: 'native',
    ...rest,
    jobId,
    originSessionId,
  } as LedgerJob;
}

function makeLedger(boards: Record<string, AsyncTodoBoard>, jobs: LedgerJob[] = []): LedgerState {
  return {
    version: 1,
    sourceId: 'local',
    jobs: Object.fromEntries(jobs.map(job => [job.jobId, job])),
    attempts: {},
    requests: {},
    events: [],
    nextSequence: 0,
    acceptances: {},
    asyncTodos: boards,
  } as LedgerState;
}

function makeWorkbenchSource(ledger: LedgerState, allowedOrigins: readonly string[] = [ORIGIN]): WorkbenchSource {
  return { ledger, runs: [], reviews: [], actorId: 's1-reader', allowedOrigins, now: Date.parse(AT) };
}

/** A minimal real gateway: the private RPCs and the workbench read routes need no remote backend. */
async function gatewayFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 's1-a2a-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json', remotes: {},
    pollIntervalMs: 60_000,
    workbench: { token: WORKBENCH_TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${served.port}`;
  return {
    base,
    gateway: served.gateway,
    async invoke(method: string, params: unknown): Promise<{ status: number; body: any }> {
      const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }) });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    },
    request(path: string) {
      return fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${WORKBENCH_TOKEN}` } });
    },
  };
}

const rpcTodo = (todoId: string, overrides: Record<string, unknown> = {}) => ({
  todoId, title: `S1 ${todoId}`, goal: `S1 todo ${todoId} 的完整目标`, dependsOn: [], ...overrides,
});

/** Every derived row and every scope must carry the read-only / non-authoritative fence. */
function assertReadOnlyFence(row: TodoDerivedRelationRow | TodoDerivedRelationScope): void {
  assert.equal(row.relationSource, 'derived');
  assert.equal(row.readOnly, true);
  assert.equal(row.authoritative, false);
  assert.equal(row.contractEligible, false);
  assert.equal(row.gateEligible, false);
  assert.match(row.description, /不得进入合同、门禁或验收判定/);
  if ('todoId' in row) {
    assert.equal(Object.hasOwn(row, 'parentTodoId'), false, 'no authoritative parentTodoId may be emitted');
    assert.ok(Number.isFinite(row.depth), 'depth is always a finite number, including cycle nodes');
  }
}

// -------------------------------------------------------------------------------------------------
// 1. The shared adapter: contract defaults, caps, paging and the read-only fence
// -------------------------------------------------------------------------------------------------

test('S1 adapter: default 50 / cap 200 / illegal limit falls back to the contract default', () => {
  const todos = Array.from({ length: 210 }, (_, index) =>
    makeTodo({ todoId: `t-${String(index).padStart(3, '0')}`, originSessionId: ORIGIN, order: index }));
  const ledger = makeLedger({ [ORIGIN]: makeBoard(ORIGIN, todos) });

  const defaults = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN });
  assert.equal(defaults.scope.pagination.limit, 50);
  assert.equal(defaults.scope.items.length, 50);
  assert.deepEqual(defaults.scope.pagination, { total: 210, offset: 0, limit: 50, omittedCount: 160, omittedByDepthCount: 0 });

  const capped = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, limit: 500 });
  assert.equal(capped.scope.pagination.limit, 200, 'the S1 contract caps one page at 200');
  assert.equal(capped.scope.items.length, 200);

  for (const illegal of [0, -1, Number.NaN, 1.5]) {
    const fallback = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, limit: illegal });
    assert.equal(fallback.scope.pagination.limit, 50, `illegal limit ${illegal} falls back to the default`);
    assert.equal(fallback.scope.items.length, 50);
  }

  const offset = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, limit: 2, offset: 1 });
  assert.deepEqual(offset.scope.items.map(row => row.todoId), ['t-001', 't-002']);
  assert.equal(offset.scope.pagination.offset, 1);

  assert.equal(defaults.scope.description, TODO_DERIVED_RELATION_DESCRIPTION);
  for (const row of defaults.scope.items) assertReadOnlyFence(row);
  assertReadOnlyFence(defaults.scope);
  assert.ok(Object.isFrozen(defaults.scope));
  assert.ok(defaults.scope.items.every(row => Object.isFrozen(row)));
});

test('S1 adapter: aggregate.relationCount is scope-level while items are a page slice', () => {
  const todos = Array.from({ length: 6 }, (_, index) => makeTodo({
    todoId: `t${index}`, originSessionId: ORIGIN, order: index,
    dependsOn: index > 0 ? [`t${index - 1}`] : [],
  }));
  const ledger = makeLedger({ [ORIGIN]: makeBoard(ORIGIN, todos) });
  const first = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, limit: 1, offset: 0 });
  const second = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, limit: 1, offset: 4 });

  assert.equal(first.scope.aggregate.relationCount, 5, 'one scope-level edge per dependency');
  assert.equal(second.scope.aggregate.relationCount, 5, 'paging must not change the scope count');
  assert.equal(first.scope.aggregate.todoCount, 6);
  assert.deepEqual(first.scope.items.map(row => row.todoId), ['t0']);
  assert.deepEqual(second.scope.items.map(row => row.todoId), ['t4']);
  assert.equal(first.scope.pagination.total, 6);
  assert.equal(first.scope.pagination.omittedCount, 5);
  assert.equal(first.rows.size, 1, 'the row index only covers the returned page');
});

test('S1 adapter: root expansion, depth cap, multi-root null and cycle diagnostics', () => {
  const root = makeTodo({ todoId: 'root', originSessionId: ORIGIN, caseId: 'c1' });
  const a = makeTodo({ todoId: 'a', originSessionId: ORIGIN, caseId: 'c1', dependsOn: ['root'] });
  const b = makeTodo({ todoId: 'b', originSessionId: ORIGIN, caseId: 'c1', dependsOn: ['a'] });
  const isolated = makeTodo({ todoId: 'isolated', originSessionId: ORIGIN, caseId: 'c1' });
  const ledger = makeLedger({ [ORIGIN]: makeBoard(ORIGIN, [root, a, b, isolated]) });

  const multiRoot = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN });
  assert.ok(multiRoot.scope.rootTodoIds.length >= 2);
  assert.equal(multiRoot.scope.rootTodoId, null, 'more than one root is reported as null');

  const expanded = deriveTodoRelationProjection(ledger, {
    originSessionId: ORIGIN, rootTodoId: 'root', maxDepth: 1,
  });
  assert.deepEqual(expanded.scope.items.map(row => row.todoId).sort(), ['a', 'root']);
  assert.equal(expanded.scope.pagination.omittedByDepthCount, 1);
  assert.equal(expanded.scope.items.find(row => row.todoId === 'root')!.depth, 0);
  assert.equal(expanded.scope.items.find(row => row.todoId === 'a')!.depth, 1);

  const depthWithoutRoot = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN, maxDepth: 0 });
  assert.equal(depthWithoutRoot.scope.items.length, 4, 'maxDepth is inert without a rootTodoId');

  const cycleLedger = makeLedger({ [ORIGIN]: makeBoard(ORIGIN, [
    makeTodo({ todoId: 'x', originSessionId: ORIGIN, dependsOn: ['y'] }),
    makeTodo({ todoId: 'y', originSessionId: ORIGIN, dependsOn: ['x'] }),
  ]) });
  const cyclic = deriveTodoRelationProjection(cycleLedger, { originSessionId: ORIGIN });
  assert.ok(cyclic.scope.diagnostics.some(item => item.code === 'cycle'));
  assert.ok(cyclic.scope.aggregate.cycleCount >= 1);
  for (const row of cyclic.scope.items) {
    assert.ok(Number.isFinite(row.depth), 'a cycle node keeps a finite depth by contract');
  }
  assert.ok(cyclic.scope.items.some(row => row.blockedBy.some(item => item.reason === 'cycle_dependency')),
    'the deterministic fallback root carries the cycle_dependency reason');
});

test('S1 adapter: tombstones and unmapped parentJobRef produce structured diagnostics', () => {
  const dependent = makeTodo({ todoId: 'dependent', originSessionId: ORIGIN, dependsOn: ['deleted'] });
  const child = makeTodo({ todoId: 'child', originSessionId: ORIGIN });
  const ledger = makeLedger(
    {
      [ORIGIN]: makeBoard(ORIGIN, [dependent, child], {
        deleted: { todoId: 'deleted', deletedAt: AT },
      }),
    },
    [makeJob({
      jobId: 'j-orphan', originSessionId: ORIGIN,
      parentJobRef: { sourceId: 'local', jobId: 'missing-parent' }, parentAttemptId: 'attempt-1',
    })],
  );
  const derived = deriveTodoRelationProjection(ledger, { originSessionId: ORIGIN });

  assert.equal(derived.scope.aggregate.tombstoneRefCount, 1);
  assert.ok(derived.scope.diagnostics.some(item => item.code === 'tombstone_reference' && item.refId === 'deleted'));
  assert.ok(derived.rows.get(derivedRowKey({ originSessionId: ORIGIN, todoId: 'dependent' }))!.blockedBy.some(item =>
    item.reason === 'tombstoned_dependency' && item.todoId === 'deleted'));

  assert.equal(derived.scope.aggregate.unmappedChildJobCount, 1);
  assert.ok(derived.scope.diagnostics.some(item => item.code === 'unmapped_job'));
  const childRow = derived.rows.get(derivedRowKey({ originSessionId: ORIGIN, todoId: 'child' }))!;
  assert.equal(childRow.derivedParentTodoId, undefined, 'no parent is invented');
  assert.equal(Object.hasOwn(childRow, 'parentTodoId'), false);

  // A child job bound to a Todo whose parent job has no Todo binding counts the parent side too.
  const parentJob = makeJob({ jobId: 'j-parent', originSessionId: ORIGIN });
  const unmappedParent = makeLedger(
    { [ORIGIN]: makeBoard(ORIGIN, [child]) },
    [makeJob({
      jobId: 'j-child', originSessionId: ORIGIN, asyncTodoId: 'child',
      parentJobRef: { sourceId: 'local', jobId: 'j-parent' }, parentAttemptId: 'attempt-2',
    }), parentJob],
  );
  const second = deriveTodoRelationProjection(unmappedParent, { originSessionId: ORIGIN });
  assert.equal(second.scope.aggregate.unmappedParentJobCount, 1);
  assert.ok(second.scope.diagnostics.some(item => item.code === 'unmapped_job' && item.detail.includes('parent job')));
});

// -------------------------------------------------------------------------------------------------
// 2. Workbench projection: the SAME DTO on list and detail
// -------------------------------------------------------------------------------------------------

test('S1 workbench: list/detail append the same derived DTO and honour root/depth', () => {
  const root = makeTodo({ todoId: 'root', originSessionId: ORIGIN, caseId: 'c1' });
  const child = makeTodo({ todoId: 'child', originSessionId: ORIGIN, caseId: 'c1', dependsOn: ['root'] });
  const grandchild = makeTodo({ todoId: 'grandchild', originSessionId: ORIGIN, caseId: 'c1', dependsOn: ['child'] });
  const ledger = makeLedger({ [ORIGIN]: makeBoard(ORIGIN, [root, child, grandchild]) });
  const source = makeWorkbenchSource(ledger);

  const list = listWorkbenchTodos(source, { originSessionId: ORIGIN });
  assert.equal(list.total, 3);
  assertReadOnlyFence(list.derivedRelationsScope);
  assert.equal(list.derivedRelationsScope.aggregate.relationCount, 2);
  assert.equal(list.derivedRelationsScope.items.length, 3);
  assert.equal(list.items.length, 3);
  for (const row of list.items) {
    assert.deepEqual(Object.keys(row.derivedRelations!).sort(), Object.keys(list.derivedRelationsScope.items[0]!).sort(),
      'the workbench list and the derived view expose the same DTO keys');
    assertReadOnlyFence(row.derivedRelations!);
  }
  assert.equal(list.items.find(row => row.todoId === 'child')!.derivedRelations!.derivedParentTodoId, undefined);

  const detail = getWorkbenchTodo(source, 'grandchild', ORIGIN)!;
  assertReadOnlyFence(detail.derivedRelationsScope);
  assertReadOnlyFence(detail.derivedRelations!);
  assert.equal(detail.derivedRelations!.todoId, 'grandchild');
  assert.deepEqual(detail.derivedRelations!.dependsOn, ['child']);
  assert.equal(detail.derivedRelationsScope.aggregate.relationCount, 2, 'detail keeps the scope-level count');

  const expanded = listWorkbenchTodos(source, { originSessionId: ORIGIN, rootTodoId: 'root', maxDepth: 1 });
  assert.deepEqual(expanded.items.map(row => row.todoId).sort(), ['child', 'root']);
  assert.equal(expanded.total, 2);
  assert.equal(expanded.derivedRelationsScope.pagination.omittedByDepthCount, 1);
  assert.equal(expanded.derivedRelationsScope.aggregate.relationCount, 2,
    'root/depth filtering never rewrites the scope-level edge count');

  const hidden = listWorkbenchTodos(makeWorkbenchSource(ledger, []), { originSessionId: ORIGIN });
  assert.equal(hidden.items.length, 0, 'an empty allow-list stays empty');
  assert.equal(hidden.derivedRelationsScope.aggregate.todoCount, 0);
});

// -------------------------------------------------------------------------------------------------
// 3. The real gateway: private Todo RPCs and the read-only HTTP routes
// -------------------------------------------------------------------------------------------------

test('S1 gateway: async_todo_list/get append the derived DTO, scope summary and root filters', async t => {
  const f = await gatewayFixture(t);
  for (const item of [
    rpcTodo('a'), rpcTodo('b', { dependsOn: ['a'] }), rpcTodo('c', { dependsOn: ['b'] }),
  ]) {
    const created = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [item] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  }

  const page = await f.invoke('async_todo_list', { originSessionId: ORIGIN, limit: 2, offset: 0 });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.total, 3);
  assert.deepEqual(page.body.items.map((item: { todoId: string }) => item.todoId), ['a', 'b']);
  assertReadOnlyFence(page.body.derivedRelationsScope);
  assert.equal(page.body.derivedRelationsScope.aggregate.relationCount, 2, 'scope count wins over the page');
  assert.equal(page.body.derivedRelationsScope.pagination.limit, 2);
  assert.deepEqual(Object.keys(page.body.items[0].derivedRelations).sort(),
    Object.keys(page.body.derivedRelationsScope.items[0]).sort(), 'the RPC and the shared DTO agree');
  for (const item of page.body.items) assertReadOnlyFence(item.derivedRelations);

  const got = await f.invoke('async_todo_get', { originSessionId: ORIGIN, todoId: 'c' });
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.item.derivedRelations.todoId, 'c');
  assertReadOnlyFence(got.body.item.derivedRelations);
  assertReadOnlyFence(got.body.derivedRelationsScope);
  assert.deepEqual(got.body.item.derivedRelations.dependsOn, ['b']);

  const rooted = await f.invoke('async_todo_list', {
    originSessionId: ORIGIN, rootTodoId: 'a', maxDepth: 0,
  });
  assert.equal(rooted.status, 200, JSON.stringify(rooted.body));
  assert.deepEqual(rooted.body.items.map((item: { todoId: string }) => item.todoId), ['a']);
  assert.equal(rooted.body.derivedRelationsScope.pagination.omittedByDepthCount, 2);
  assert.equal(rooted.body.derivedRelationsScope.aggregate.relationCount, 2);

  const foreign = await f.invoke('async_todo_get', { originSessionId: 's1-stranger', todoId: 'a' });
  assert.equal(foreign.status, 404, 'the derived projection never widens an origin');
  assert.equal((await f.invoke('async_todo_list', { originSessionId: 's1-stranger' })).body.items.length, 0);
});

test('S1 gateway: GET /workbench/todos[/:todoId] serves the same DTO over HTTP', async t => {
  const f = await gatewayFixture(t);
  for (const item of [rpcTodo('wa'), rpcTodo('wb', { dependsOn: ['wa'] })]) {
    const created = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [item] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  }

  const listResponse = await f.request(`/workbench/todos?originSessionId=${ORIGIN}&limit=1&offset=1`);
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as {
    items: { todoId: string; derivedRelations: TodoDerivedRelationRow }[];
    derivedRelationsScope: TodoDerivedRelationScope;
  };
  assert.deepEqual(list.items.map(row => row.todoId), ['wb']);
  assertReadOnlyFence(list.derivedRelationsScope);
  assertReadOnlyFence(list.items[0]!.derivedRelations);
  assert.equal(list.derivedRelationsScope.aggregate.relationCount, 1);
  assert.equal(list.derivedRelationsScope.pagination.offset, 1);

  const detailResponse = await f.request(`/workbench/todos/wb?originSessionId=${ORIGIN}`);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json() as {
    derivedRelations: TodoDerivedRelationRow; derivedRelationsScope: TodoDerivedRelationScope;
  };
  assertReadOnlyFence(detail.derivedRelations);
  assertReadOnlyFence(detail.derivedRelationsScope);
  assert.deepEqual(Object.keys(detail.derivedRelations).sort(), Object.keys(list.items[0]!.derivedRelations).sort(),
    'the list route and the detail route expose the same DTO');

  const rooted = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&rootTodoId=wa&maxDepth=0`)).json() as {
    items: { todoId: string }[]; derivedRelationsScope: TodoDerivedRelationScope;
  };
  assert.deepEqual(rooted.items.map(row => row.todoId), ['wa']);
  assert.equal(rooted.derivedRelationsScope.pagination.omittedByDepthCount, 1);

  assert.equal((await fetch(`${f.base}/workbench/todos`)).status, 401, 'the read-only route still needs the bearer');
});

// -------------------------------------------------------------------------------------------------
// 4. PR #172 CR regressions (M1/M2 + MUST-adjacent SHOULD items)
// -------------------------------------------------------------------------------------------------

test('CR M1: two origins with the same bare todoId stay distinct, with no cross-origin edges', () => {
  const first = makeTodo({ todoId: 'shared', originSessionId: 'o1', caseId: 'c1', order: 0 });
  const second = makeTodo({ todoId: 'shared', originSessionId: 'o2', caseId: 'c1', order: 0 });
  const child = makeTodo({ todoId: 'child', originSessionId: 'o2', caseId: 'c1', order: 1, dependsOn: ['shared'] });
  const ledger = makeLedger({ o1: makeBoard('o1', [first]), o2: makeBoard('o2', [second, child]) });

  const derived = deriveTodoRelationProjection(ledger, {});
  assert.equal(derived.scope.aggregate.todoCount, 3, 'both same-named Todos must be counted');
  assert.equal(derived.scope.aggregate.originCount, 2);
  assert.equal(derived.scope.items.length, 3);
  assert.equal(derived.rows.size, 3, 'the row index must use (origin, todoId), not the bare id');
  assert.equal(derived.scope.aggregate.relationCount, 1, 'only o2 declared a dependency');

  const o1 = derived.rows.get(derivedRowKey({ originSessionId: 'o1', todoId: 'shared' }))!;
  const o2 = derived.rows.get(derivedRowKey({ originSessionId: 'o2', todoId: 'shared' }))!;
  assert.equal(o1.originSessionId, 'o1');
  assert.equal(o2.originSessionId, 'o2');
  assert.equal(o1.caseId, 'c1', 'the adapter keeps the execution row caseId');
  assert.deepEqual(o1.childTodoIds, [], 'o1 must not inherit o2 edges');
  assert.deepEqual(o2.successors, ['child'], 'o2 owns the dependency edge');
  assert.deepEqual(o1.successors, []);
  assert.deepEqual(o1.edges, []);
  assert.equal(o2.edges.length, 1);
  assert.equal(derived.scope.rootTodoId, null, 'two roots sharing a bare id are still two roots');
  assert.equal(derived.scope.rootTodoIds.length, 2);
  assert.equal(derived.scope.aggregate.rootCount, 2);

  const expanded = deriveTodoRelationProjection(ledger, { rootTodoId: 'shared' });
  assert.equal(expanded.scope.items.length, 3, 'both same-named roots are expanded');
});

test('CR M1: the workbench list/detail keep both same-id rows and their own derived projection', () => {
  const first = makeTodo({ todoId: 'shared', originSessionId: 'o1', caseId: 'c1' });
  const second = makeTodo({ todoId: 'shared', originSessionId: 'o2', caseId: 'c1' });
  const child = makeTodo({ todoId: 'child', originSessionId: 'o2', caseId: 'c1', dependsOn: ['shared'] });
  const source = makeWorkbenchSource(makeLedger({ o1: makeBoard('o1', [first]), o2: makeBoard('o2', [second, child]) }), ['o1', 'o2']);

  const list = listWorkbenchTodos(source, {});
  assert.equal(list.total, 3);
  assert.equal(list.items.length, 3);
  assert.deepEqual(list.items.find(row => row.originSessionId === 'o1')!.derivedRelations!.successors, []);
  assert.deepEqual(list.items.find(row => row.originSessionId === 'o2' && row.todoId === 'shared')!.derivedRelations!.successors, ['child']);
  assert.equal(list.derivedRelationsScope.aggregate.todoCount, 3);

  const o1Detail = getWorkbenchTodo(source, 'shared', 'o1')!;
  const o2Detail = getWorkbenchTodo(source, 'shared', 'o2')!;
  assert.equal(o1Detail.derivedRelations!.originSessionId, 'o1');
  assert.equal(o2Detail.derivedRelations!.originSessionId, 'o2');
  assert.deepEqual(o1Detail.derivedRelations!.successors, []);
  assert.deepEqual(o2Detail.derivedRelations!.successors, ['child']);
});

test('CR M2: todoIds filters total AND items on the RPC and the HTTP read route', async t => {
  const f = await gatewayFixture(t);
  for (const item of [rpcTodo('x'), rpcTodo('y'), rpcTodo('z')]) {
    const created = await f.invoke('async_todo_upsert', { originSessionId: ORIGIN, items: [item] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
  }

  const one = await f.invoke('async_todo_list', { originSessionId: ORIGIN, todoIds: ['y'] });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.total, 1);
  assert.deepEqual(one.body.items.map((item: { todoId: string }) => item.todoId), ['y']);
  assert.equal(one.body.derivedRelationsScope.pagination.total, 1);
  assert.equal(one.body.derivedRelationsScope.items.length, 1);

  const many = await f.invoke('async_todo_list', { originSessionId: ORIGIN, todoIds: ['x', 'z'], limit: 1 });
  assert.equal(many.body.total, 2, 'todoIds narrows the count, pagination narrows the page');
  assert.deepEqual(many.body.items.map((item: { todoId: string }) => item.todoId), ['x']);
  assert.equal(many.body.derivedRelationsScope.pagination.total, 2);

  const none = await f.invoke('async_todo_list', { originSessionId: ORIGIN, todoIds: ['absent'] });
  assert.equal(none.body.total, 0);
  assert.deepEqual(none.body.items, []);

  const http = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&todoIds=y`)).json() as {
    total: number; items: { todoId: string; derivedRelations: TodoDerivedRelationRow }[];
    derivedRelationsScope: TodoDerivedRelationScope;
  };
  assert.equal(http.total, 1);
  assert.deepEqual(http.items.map(row => row.todoId), ['y']);
  assert.equal(http.derivedRelationsScope.pagination.total, 1);
  assertReadOnlyFence(http.items[0]!.derivedRelations);

  const httpMany = await (await f.request(`/workbench/todos?originSessionId=${ORIGIN}&todoIds=x,z`)).json() as {
    total: number; items: { todoId: string }[];
  };
  assert.equal(httpMany.total, 2);
  assert.deepEqual(httpMany.items.map(row => row.todoId).sort(), ['x', 'z']);
});

test('CR S3: a >200-diagnostic board keeps every blockedBy while the diagnostics array stays capped', () => {
  const todos = Array.from({ length: 210 }, (_, index) =>
    makeTodo({ todoId: `t${index}`, originSessionId: ORIGIN, dependsOn: [`missing-${index}`] }));
  const derived = deriveTodoRelationProjection(makeLedger({ [ORIGIN]: makeBoard(ORIGIN, todos) }));

  assert.equal(derived.scope.diagnostics.length, 200, 'the transport bound still applies');
  assert.equal(derived.scope.aggregate.diagnosticCount, 210, 'the full count is reported');
  assert.equal(derived.scope.aggregate.blockedTodoCount, 210, 'the cap must not understate blocked Todos');
  for (const row of derived.scope.items) {
    assert.ok(row.blockedBy.some(item => item.reason === 'missing_dependency'),
      `${row.todoId} must stay blocked even past the diagnostics cap`);
  }
});

test('CR S4: a case-filtered cross-case dependency is a cross_case_reference, not missing', () => {
  const inC1 = makeTodo({ todoId: 'in-c1', originSessionId: ORIGIN, caseId: 'c1' });
  const inC2 = makeTodo({ todoId: 'in-c2', originSessionId: ORIGIN, caseId: 'c2', dependsOn: ['in-c1'] });
  const derived = deriveTodoRelationProjection(
    makeLedger({ [ORIGIN]: makeBoard(ORIGIN, [inC1, inC2]) }),
    { originSessionId: ORIGIN, caseId: 'c2' },
  );

  assert.equal(derived.scope.aggregate.crossCaseRefCount, 1);
  assert.equal(derived.scope.aggregate.missingRefCount, 0);
  assert.ok(derived.scope.diagnostics.some(item => item.code === 'cross_case_reference' && item.refId === 'in-c1'));
  assert.equal(derived.scope.diagnostics.some(item => item.code === 'missing_reference'), false);
  assert.ok(derived.scope.items[0]!.blockedBy.some(item =>
    item.reason === 'cross_case_dependency' && item.todoId === 'in-c1'));
});

test('CR S2: the coordinator MCP todo tool exposes the full shared derived DTO', async () => {
  const root = makeTodo({ todoId: 'r', originSessionId: ORIGIN, caseId: 'c1' });
  const child = makeTodo({ todoId: 'd', originSessionId: ORIGIN, caseId: 'c1', dependsOn: ['r'] });
  const real = deriveTodoRelationProjection(
    makeLedger({ [ORIGIN]: makeBoard(ORIGIN, [root, child]) }), { originSessionId: ORIGIN });
  const derivedRow = real.scope.items[0]!;
  const derivedScope = real.scope;

  const calls: string[] = [];
  const fetchFn = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { method: string };
    calls.push(body.method);
    const responses: Record<string, unknown> = {
      session_capability_get: { capabilities: { pm: true, resident: true } },
      session_bind: { host: 'dsh-local', sessionId: 'sess-1', originSessionId: 'coach-x' },
      async_todo_list: {
        boardRevision: 1, total: 2, offset: 0, limit: 50,
        items: [{ title: 'R', lifecycle: 'active', jobs: [], todoId: derivedRow.todoId, derivedRelations: derivedRow }],
        derivedRelationsScope: derivedScope,
      },
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(responses[body.method]) } as unknown as Response;
  };
  const handler = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://gateway.test', fetch: fetchFn as unknown as typeof globalThis.fetch,
    defaultOriginSessionId: 'coach-x', defaultSessionHost: 'dsh-local', defaultHostSessionId: 'sess-1',
  });
  const result = await handler.invokeTool('todo', { action: 'list' });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  const payload = result.structuredContent as {
    todos: { derivedRelations: Record<string, unknown> }[];
    derivedRelationsScope: Record<string, unknown>;
  };
  assert.ok(calls.includes('async_todo_list'));
  assert.deepEqual(Object.keys(payload.todos[0]!.derivedRelations).sort(), Object.keys(derivedRow).sort(),
    'the tool row must keep every field of the shared DTO');
  assert.deepEqual(Object.keys(payload.derivedRelationsScope).sort(), Object.keys(derivedScope).sort(),
    'the tool scope must keep every field of the shared DTO');
  assert.ok(payload.todos[0]!.derivedRelations.hints, 'hints are no longer dropped');
  assert.ok(Array.isArray(payload.todos[0]!.derivedRelations.edges), 'edges are no longer dropped');
  assert.ok(Array.isArray(payload.derivedRelationsScope.items), 'scope items are no longer dropped');
  assert.ok(Array.isArray(payload.derivedRelationsScope.relations), 'scope relations are no longer dropped');
  assert.equal((payload.todos[0]!.derivedRelations as { authoritative: boolean }).authoritative, false);
});
