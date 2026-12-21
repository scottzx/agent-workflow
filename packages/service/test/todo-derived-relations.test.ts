/**
 * S1 read-only derived Todo relations: pure projection, cycle/tombstone safety, scope boundaries
 * and the explicit "not contract/gate eligible" fence.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AsyncTodoBoard, TodoItem } from '../src/execution/async-todo.js';
import type { LedgerJob, LedgerState } from '../src/execution/ledger.js';
import {
  deriveTodoRelations, TODO_RELATION_SOURCE,
  type DerivedTodoRelationAggregate, type DerivedTodoRelationView,
} from '../src/execution/todo-relations.js';

const AT = '2026-12-21T00:00:00.000Z';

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

function makeBoard(
  originSessionId: string,
  items: TodoItem[],
  tombstones?: Record<string, { todoId: string; deletedAt: string }>,
): AsyncTodoBoard {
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

function makeLedger(
  boards: Record<string, AsyncTodoBoard>,
  jobs: LedgerJob[] = [],
): LedgerState {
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

function assertAllNumeric(aggregate: DerivedTodoRelationAggregate): void {
  for (const [key, value] of Object.entries(aggregate)) {
    assert.equal(typeof value, 'number', `aggregate.${key} must always be a number`);
    assert.ok(Number.isFinite(value), `aggregate.${key} must be finite`);
  }
}

function assertReadOnlyFence(view: DerivedTodoRelationView): void {
  assert.equal(view.relationSource, TODO_RELATION_SOURCE);
  assert.equal(view.readOnly, true);
  assert.equal(view.authoritative, false);
  assert.equal(view.contractEligible, false);
  assert.equal(view.gateEligible, false);
  assert.ok(Object.isFrozen(view));
  for (const row of view.items) {
    assert.equal(row.relationSource, 'derived');
    assert.equal(row.readOnly, true);
    assert.equal(row.authoritative, false);
    assert.equal(row.contractEligible, false);
    assert.equal(row.gateEligible, false);
    assert.equal(Object.hasOwn(row, 'parentTodoId'), false, 'no authoritative parentTodoId may be emitted');
    assert.equal(Object.hasOwn(row, 'derivedParentTodoId') || row.derivedParentTodoId === undefined, true);
  }
  for (const relation of view.relations) {
    assert.equal(relation.relationSource, 'derived');
    assert.equal(relation.authoritative, false);
    assert.equal(relation.contractEligible, false);
    assert.equal(relation.gateEligible, false);
  }
}

test('S1 derives dependency, parent/child and hint views from existing ledger fields only', () => {
  const t1 = makeTodo({ todoId: 't1', originSessionId: 'o1', caseId: 'c1', waveId: 'w1' });
  const t2 = makeTodo({ todoId: 't2', originSessionId: 'o1', caseId: 'c1', waveId: 'w1', dependsOn: ['t1'], replacesTodoId: 'old-t' });
  const t3 = makeTodo({ todoId: 't3', originSessionId: 'o1', caseId: 'c1', dependsOn: ['t2'], order: 2 });
  const ledger = makeLedger(
    { o1: makeBoard('o1', [t1, t2, t3]) },
    [
      makeJob({ jobId: 'j-root', originSessionId: 'o1', caseId: 'c1', asyncTodoId: 't1' }),
      makeJob({ jobId: 'j-child', originSessionId: 'o1', caseId: 'c1', asyncTodoId: 't2', parentJobRef: { sourceId: 'local', jobId: 'j-root' }, parentAttemptId: 'a1' }),
    ],
  );
  const before = structuredClone(ledger);
  const view = deriveTodoRelations(ledger, { originSessionId: 'o1' });

  assertReadOnlyFence(view);
  assert.deepEqual(view.rootTodoIds, ['t1']);
  assert.equal(view.rootTodoId, 't1');
  const row1 = view.items.find(row => row.todoId === 't1')!;
  const row2 = view.items.find(row => row.todoId === 't2')!;
  const row3 = view.items.find(row => row.todoId === 't3')!;
  assert.deepEqual(row1.childTodoIds, ['t2']);
  assert.deepEqual(row1.successors, ['t2']);
  assert.equal(row2.derivedParentTodoId, 't1');
  assert.deepEqual(row2.dependsOn, ['t1']);
  assert.deepEqual(row2.successors, ['t3']);
  assert.deepEqual(row3.dependsOn, ['t2']);
  assert.deepEqual(row3.successors, []);
  assert.equal(row1.depth, 0);
  assert.equal(row2.depth, 1);
  assert.equal(row3.depth, 2);
  assert.deepEqual(row2.hints.waveMemberTodoIds, ['t1', 't2']);
  assert.equal(row2.hints.replacesTodoId, 'old-t');
  assert.deepEqual(row2.hints.caseMemberTodoIds, ['t1', 't2', 't3']);
  assert.deepEqual(row2.hints.boundJobIds, ['j-child']);
  assert.deepEqual(row1.hints.boundJobIds, ['j-root']);
  assert.equal(view.aggregate.dependencyEdgeCount, 2);
  assert.equal(view.aggregate.parentChildEdgeCount, 1);
  assert.equal(view.aggregate.relationCount, 3);
  assert.equal(view.aggregate.replacementHintCount, 1);
  assert.equal(view.aggregate.waveGroupCount, 1);
  assert.equal(view.aggregate.caseGroupCount, 1);
  assertAllNumeric(view.aggregate);
  assert.deepEqual(ledger, before, 'the projection must never mutate the ledger');
});

test('S1 survives self/cycle references and tombstones with structured blockedBy reasons', () => {
  const a = makeTodo({ todoId: 'a', originSessionId: 'o1', caseId: 'c1', dependsOn: ['b'] });
  const b = makeTodo({ todoId: 'b', originSessionId: 'o1', caseId: 'c1', dependsOn: ['a'] });
  const c = makeTodo({ todoId: 'c', originSessionId: 'o1', caseId: 'c1', dependsOn: ['deleted-todo', 'c'] });
  const ledger = makeLedger({
    o1: makeBoard('o1', [a, b, c], { 'deleted-todo': { todoId: 'deleted-todo', deletedAt: AT } }),
  });
  const view = deriveTodoRelations(ledger, { originSessionId: 'o1' });

  assertReadOnlyFence(view);
  for (const row of view.items) assert.ok(Number.isFinite(row.depth), 'cycle depth must stay finite');
  assert.ok(view.aggregate.cycleCount >= 2);
  assert.equal(view.aggregate.tombstoneRefCount, 1);
  assert.ok(view.diagnostics.some(item => item.code === 'tombstone_reference' && item.refId === 'deleted-todo'));
  const rowC = view.items.find(row => row.todoId === 'c')!;
  assert.deepEqual(rowC.dependsOn, []);
  assert.ok(rowC.blockedBy.some(item => item.reason === 'tombstoned_dependency' && item.todoId === 'deleted-todo'));
  assert.ok(rowC.blockedBy.some(item => item.reason === 'cycle_dependency' && item.todoId === 'c'));
  assert.equal(view.aggregate.relationCount, 2, 'the cycle edges stay, tombstone/self edges do not');
});

test('S1 ignores cross-origin and cross-case references and records diagnostics', () => {
  const t1 = makeTodo({ todoId: 't1', originSessionId: 'o1', caseId: 'c1' });
  const t2 = makeTodo({ todoId: 't2', originSessionId: 'o1', caseId: 'c2', dependsOn: ['t3'] });
  const t3 = makeTodo({ todoId: 't3', originSessionId: 'o2', caseId: 'c1' });
  const ledger = makeLedger(
    { o1: makeBoard('o1', [t1, t2]), o2: makeBoard('o2', [t3]) },
    [
      makeJob({ jobId: 'j1', originSessionId: 'o1', caseId: 'c1', asyncTodoId: 't1' }),
      makeJob({ jobId: 'j2', originSessionId: 'o1', caseId: 'c2', asyncTodoId: 't2', parentJobRef: { sourceId: 'local', jobId: 'j1' }, parentAttemptId: 'a1' }),
      makeJob({ jobId: 'j3', originSessionId: 'o2', caseId: 'c1', asyncTodoId: 't3', parentJobRef: { sourceId: 'local', jobId: 'j1' }, parentAttemptId: 'a2' }),
    ],
  );
  const view = deriveTodoRelations(ledger, { originSessionId: 'o1' });

  assertReadOnlyFence(view);
  assert.deepEqual([...view.rootTodoIds].sort(), ['t1', 't2']);
  assert.equal(view.rootTodoId, null);
  assert.equal(view.aggregate.parentChildEdgeCount, 0);
  assert.deepEqual(view.items.find(row => row.todoId === 't2')!.dependsOn, []);
  assert.ok(view.diagnostics.some(item => item.code === 'cross_case_reference'));
  assert.ok(view.diagnostics.some(item => item.code === 'cross_origin_reference'));
  assert.ok(view.aggregate.crossCaseRefCount >= 1);
  assert.ok(view.aggregate.crossOriginRefCount >= 1);
  assert.equal(view.diagnostics.some(item => item.detail.includes('o2')), false, 'hidden origins must not be disclosed');
  assertAllNumeric(view.aggregate);
});

test('S1 supports root expansion, id filters, pagination and an allow-list', () => {
  const t1 = makeTodo({ todoId: 't1', originSessionId: 'o1', caseId: 'c1' });
  const t2 = makeTodo({ todoId: 't2', originSessionId: 'o1', caseId: 'c1' });
  const hidden = makeTodo({ todoId: 'hidden', originSessionId: 'o2', caseId: 'c1' });
  const ledger = makeLedger({ o1: makeBoard('o1', [t1, t2]), o2: makeBoard('o2', [hidden]) });

  const scoped = deriveTodoRelations(ledger, { allowedOrigins: ['o1'] });
  assert.deepEqual([...scoped.rootTodoIds].sort(), ['t1', 't2']);
  assert.equal(scoped.items.some(row => row.todoId === 'hidden'), false);
  assert.equal(scoped.aggregate.originCount, 1);

  const byRoot = deriveTodoRelations(ledger, { originSessionId: 'o1', rootTodoId: 't1' });
  assert.deepEqual(byRoot.items.map(row => row.todoId), ['t1']);

  const page = deriveTodoRelations(ledger, { originSessionId: 'o1', limit: 1, offset: 1 });
  assert.deepEqual(page.items.map(row => row.todoId), ['t2']);
  assert.equal(page.pagination.total, 2);
  assert.equal(page.pagination.omittedCount, 1);

  const filtered = deriveTodoRelations(ledger, { originSessionId: 'o1', todoIds: ['t2'] });
  assert.deepEqual(filtered.items.map(row => row.todoId), ['t2']);
  assert.equal(deriveTodoRelations(ledger, { originSessionId: 'unknown' }).aggregate.todoCount, 0);
});

test('S1 limits root expansion by depth and keeps hint groups inside origin/case', () => {
  const root = makeTodo({ todoId: 'root', originSessionId: 'o1', caseId: 'c1', waveId: 'same-wave' });
  const child = makeTodo({ todoId: 'child', originSessionId: 'o1', caseId: 'c1', dependsOn: ['root'], waveId: 'same-wave' });
  const grandchild = makeTodo({ todoId: 'grandchild', originSessionId: 'o1', caseId: 'c1', dependsOn: ['child'] });
  const otherOrigin = makeTodo({ todoId: 'other', originSessionId: 'o2', caseId: 'c1', waveId: 'same-wave' });
  const ledger = makeLedger({
    o1: makeBoard('o1', [root, child, grandchild]),
    o2: makeBoard('o2', [otherOrigin]),
  });

  const view = deriveTodoRelations(ledger, { originSessionId: 'o1', rootTodoId: 'root', maxDepth: 1 });
  assert.deepEqual([...view.items.map(row => row.todoId)].sort(), ['child', 'root']);
  assert.equal(view.pagination.omittedByDepthCount, 1);
  assert.equal(view.items.find(row => row.todoId === 'root')!.depth, 0);
  assert.equal(view.items.find(row => row.todoId === 'child')!.depth, 1);
  assert.deepEqual(view.items.find(row => row.todoId === 'root')!.hints.waveMemberTodoIds, ['child', 'root']);
  assert.deepEqual(view.items.find(row => row.todoId === 'root')!.hints.caseMemberTodoIds, ['child', 'grandchild', 'root']);
  assertAllNumeric(view.aggregate);
});

test('S1 exposes unmapped child jobs without inventing a parent', () => {
  const t1 = makeTodo({ todoId: 't1', originSessionId: 'o1', caseId: 'c1' });
  const ledger = makeLedger(
    { o1: makeBoard('o1', [t1]) },
    [makeJob({ jobId: 'j-unmapped', originSessionId: 'o1', caseId: 'c1', parentJobRef: { sourceId: 'local', jobId: 'missing' }, parentAttemptId: 'a1' })],
  );
  const view = deriveTodoRelations(ledger, { originSessionId: 'o1' });
  assert.equal(view.aggregate.unmappedChildJobCount, 1);
  assert.equal(view.aggregate.parentChildEdgeCount, 0);
  assert.equal(view.items[0]!.derivedParentTodoId, undefined);
  assert.ok(view.diagnostics.some(item => item.code === 'unmapped_job'));
  assertAllNumeric(view.aggregate);
});
