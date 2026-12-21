/**
 * S1 read-only derived projection of Todo relations.
 *
 * This module deliberately does NOT introduce an authoritative `parentTodoId`: every relation is
 * reconstructed from fields that already exist in the ledger, tagged `relationSource: 'derived'`,
 * and is suitable only for display/exploration. It never writes the ledger and never widens the
 * workbench origin allow-list. A future contract/gate must not consume these values.
 */
import type { LedgerJob, LedgerState } from './ledger.js';
import type { AsyncTodoBoard, TodoItem } from './async-todo.js';

/** The only relation source this projection can ever emit. */
export const TODO_RELATION_SOURCE = 'derived' as const;
export type TodoRelationSource = typeof TODO_RELATION_SOURCE;

/** Explicit read-only/gate fences carried on every projected object. */
export const TODO_RELATION_READ_ONLY = true as const;
export const TODO_RELATION_AUTHORITATIVE = false as const;
export const TODO_RELATION_CONTRACT_ELIGIBLE = false as const;
export const TODO_RELATION_GATE_ELIGIBLE = false as const;

export const TODO_RELATION_LIMIT_DEFAULT = 50;
export const TODO_RELATION_LIMIT_MAX = 200;
const MAX_DIAGNOSTICS = 200;

export type DerivedTodoRelationKind = 'dependency' | 'parent_job_ref';
export type DerivedTodoRelationField = 'dependsOn' | 'parentJobRef' | 'asyncTodoId';

/** Structured, closed reason vocabulary for `blockedBy`; no free-form text is used as a reason. */
export type DerivedTodoBlockedReason =
  | 'dependency'
  | 'missing_dependency'
  | 'tombstoned_dependency'
  | 'cross_origin_dependency'
  | 'cross_case_dependency'
  | 'cycle_dependency';

export type DerivedTodoDiagnosticCode =
  | 'tombstone_reference'
  | 'cross_origin_reference'
  | 'cross_case_reference'
  | 'missing_reference'
  | 'cycle'
  | 'unmapped_job'
  | 'multiple_derived_parents'
  | 'hint_only';

export interface DerivedTodoBlockedBy {
  reason: DerivedTodoBlockedReason;
  detail: string;
  todoId?: string;
}

export interface DerivedTodoDiagnostic {
  code: DerivedTodoDiagnosticCode;
  detail: string;
  todoId?: string;
  refId?: string;
}

export interface DerivedTodoRelationEdge {
  relationSource: TodoRelationSource;
  authoritative: false;
  contractEligible: false;
  gateEligible: false;
  kind: DerivedTodoRelationKind;
  sourceField: DerivedTodoRelationField;
  /** Direct predecessor/parent; the edge points from this Todo to `toTodoId`. */
  fromTodoId: string;
  /** Direct successor/child. */
  toTodoId: string;
  detail: string;
}

/** Non-authoritative clues. These are shown, but NEVER used to invent a parent/child edge. */
export interface DerivedTodoHints {
  waveId?: string;
  waveMemberTodoIds: string[];
  replacesTodoId?: string;
  caseId?: string;
  caseMemberTodoIds: string[];
  boundJobIds: string[];
  /** Raw `dependsOn` bytes; effective edges are filtered into `dependsOn` on the row. */
  declaredDependsOn: string[];
}

export interface DerivedTodoRelationRow {
  relationSource: TodoRelationSource;
  readOnly: true;
  authoritative: false;
  contractEligible: false;
  gateEligible: false;
  todoId: string;
  originSessionId: string;
  caseId?: string;
  /** Derived only. There is intentionally no `parentTodoId` field on this DTO. */
  derivedParentTodoId?: string;
  childTodoIds: string[];
  /** Effective direct predecessors, restricted to the same origin/case scope. */
  dependsOn: string[];
  /** Effective direct reverse successors of `dependsOn`. */
  successors: string[];
  /** All roots of this Todo's connected component. */
  rootTodoIds: string[];
  /** Present only when the component has exactly one root; otherwise null. */
  rootTodoId: string | null;
  /** Longest path length from a root to this Todo; a root is 0. */
  depth: number;
  blockedBy: DerivedTodoBlockedBy[];
  hints: DerivedTodoHints;
  edges: DerivedTodoRelationEdge[];
}

/** Every member is a number (never null) so a UI can render it without null checks. */
export interface DerivedTodoRelationAggregate {
  todoCount: number;
  originCount: number;
  relationCount: number;
  dependencyEdgeCount: number;
  parentChildEdgeCount: number;
  rootCount: number;
  maxDepth: number;
  blockedTodoCount: number;
  waveGroupCount: number;
  caseGroupCount: number;
  replacementHintCount: number;
  boundJobCount: number;
  tombstoneRefCount: number;
  crossOriginRefCount: number;
  crossCaseRefCount: number;
  missingRefCount: number;
  cycleCount: number;
  unmappedChildJobCount: number;
  unmappedParentJobCount: number;
  multipleParentTodoCount: number;
  hintCount: number;
  diagnosticCount: number;
  includedCount: number;
  omittedCount: number;
}

export interface DerivedTodoRelationView {
  relationSource: TodoRelationSource;
  readOnly: true;
  authoritative: false;
  contractEligible: false;
  gateEligible: false;
  /** All roots in the resolved scope; a cyclic component contributes a deterministic fallback root. */
  rootTodoIds: string[];
  /** The root id only when the scope has exactly one root; otherwise null. */
  rootTodoId: string | null;
  items: DerivedTodoRelationRow[];
  relations: DerivedTodoRelationEdge[];
  aggregate: DerivedTodoRelationAggregate;
  diagnostics: DerivedTodoDiagnostic[];
  pagination: { total: number; offset: number; limit: number; omittedCount: number; omittedByDepthCount: number };
}

export interface DeriveTodoRelationsQuery {
  /** Restrict to one origin; an unknown/unauthorized origin yields an empty view. */
  originSessionId?: string;
  /** Workbench-compatible allow-list. Cross-origin references are ignored, never followed. */
  allowedOrigins?: readonly string[];
  caseId?: string;
  /** Expand one root's component only. */
  rootTodoId?: string;
  /** Optional explicit id filter, applied after scope/case/root filtering. */
  todoIds?: readonly string[];
  offset?: number;
  limit?: number;
  /** When expanding `rootTodoId`, omit descendants deeper than this many edges. */
  maxDepth?: number;
}

interface ScopeTodo {
  todo: TodoItem;
  origin: string;
}

type Counts = Record<
  | 'tombstoneRefCount' | 'crossOriginRefCount' | 'crossCaseRefCount' | 'missingRefCount'
  | 'cycleCount' | 'unmappedChildJobCount' | 'unmappedParentJobCount'
  | 'multipleParentTodoCount' | 'hintCount', number>;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function isTerminalTodo(todo: TodoItem): boolean {
  return todo.lifecycle === 'terminal' || Boolean(todo.terminalAt);
}

function boundTodoIdsOf(job: LedgerJob): string[] {
  const ids: string[] = [];
  if (job.asyncTodoId) ids.push(job.asyncTodoId);
  for (const step of job.steps ?? []) if (step?.asyncTodoId) ids.push(step.asyncTodoId);
  return uniqueSorted(ids);
}

function edge(
  kind: DerivedTodoRelationKind,
  sourceField: DerivedTodoRelationField,
  fromTodoId: string,
  toTodoId: string,
  detail: string,
): DerivedTodoRelationEdge {
  return {
    relationSource: TODO_RELATION_SOURCE,
    authoritative: TODO_RELATION_AUTHORITATIVE,
    contractEligible: TODO_RELATION_CONTRACT_ELIGIBLE,
    gateEligible: TODO_RELATION_GATE_ELIGIBLE,
    kind, sourceField, fromTodoId, toTodoId, detail,
  };
}

/**
 * Project all derived relations from the CURRENT ledger bytes.
 *
 * Pure: no ledger mutation, no dispatch, no schema change, no historical backfill. The caller (the
 * gateway A2A/workbench layer) decides how to expose the result; this function only computes.
 */
export function deriveTodoRelations(
  ledger: Pick<LedgerState, 'asyncTodos' | 'jobs' | 'sourceId'>,
  query: DeriveTodoRelationsQuery = {},
): DerivedTodoRelationView {
  const boards = ledger.asyncTodos ?? {};
  const jobs = ledger.jobs ?? {};
  const allowed = query.allowedOrigins ? new Set(query.allowedOrigins) : undefined;
  const origins = (query.originSessionId !== undefined ? [query.originSessionId] : Object.keys(boards).sort())
    .filter(origin => Object.hasOwn(boards, origin) && (!allowed || allowed.has(origin)))
    .sort((a, b) => a.localeCompare(b));

  const counts: Counts = {
    tombstoneRefCount: 0, crossOriginRefCount: 0, crossCaseRefCount: 0, missingRefCount: 0,
    cycleCount: 0, unmappedChildJobCount: 0, unmappedParentJobCount: 0,
    multipleParentTodoCount: 0, hintCount: 0,
  };
  const diagnostics: DerivedTodoDiagnostic[] = [];
  let diagnosticCount = 0;
  const pushDiagnostic = (entry: DerivedTodoDiagnostic): void => {
    diagnosticCount += 1;
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push(entry);
  };

  // Scope resolution: one origin's Todo ids are the only ones that can become relation endpoints.
  const scoped = new Map<string, ScopeTodo>();
  const scopedByOrigin = new Map<string, Map<string, TodoItem>>();
  for (const origin of origins) {
    const board = boards[origin];
    if (!board) continue;
    const byId = new Map<string, TodoItem>();
    for (const todo of Object.values(board.items ?? {})) {
      if (query.caseId !== undefined && todo.caseId !== query.caseId) continue;
      byId.set(todo.todoId, todo);
      if (!scoped.has(todo.todoId)) scoped.set(todo.todoId, { todo, origin });
    }
    scopedByOrigin.set(origin, byId);
  }

  const allBoards = boards as Record<string, AsyncTodoBoard | undefined>;
  const tombstonedIn = (origin: string, todoId: string): boolean =>
    Boolean(allBoards[origin]?.tombstones && Object.hasOwn(allBoards[origin]!.tombstones!, todoId));
  const otherOriginOf = (todoId: string): string | undefined => {
    for (const origin of Object.keys(allBoards).sort()) {
      if (origins.includes(origin)) continue;
      if (allBoards[origin]?.items && Object.hasOwn(allBoards[origin]!.items, todoId)) return origin;
    }
    return undefined;
  };

  /**
   * Classify a reference that did not resolve in scope. Only the reference id is echoed; an
   * out-of-scope origin is never named, so this projection cannot be used to probe hidden origins.
   */
  const classifyUnresolved = (todoId: string, refId: string, refTodoId = false): void => {
    if (refTodoId) {
      const origin = otherOriginOf(refId);
      if (origin !== undefined) {
        counts.crossOriginRefCount += 1;
        pushDiagnostic({ code: 'cross_origin_reference', todoId, refId, detail: 'reference belongs to another origin; ignored' });
        return;
      }
      for (const origin of origins) {
        if (tombstonedIn(origin, refId)) {
          counts.tombstoneRefCount += 1;
          pushDiagnostic({ code: 'tombstone_reference', todoId, refId, detail: 'reference points to a soft-deleted Todo; ignored' });
          return;
        }
      }
    }
    counts.missingRefCount += 1;
    pushDiagnostic({ code: 'missing_reference', todoId, refId, detail: 'reference is absent from the visible scope; ignored' });
  };

  const depEdges = new Map<string, string[]>(); // from -> to[]
  const parentEdges = new Map<string, string[]>(); // from -> to[]
  const dependenciesOf = new Map<string, string[]>();
  const successorsOf = new Map<string, string[]>();
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const edgeList: DerivedTodoRelationEdge[] = [];
  const addEdge = (
    kind: DerivedTodoRelationKind,
    sourceField: DerivedTodoRelationField,
    from: string,
    to: string,
    detail: string,
  ): boolean => {
    const list = (kind === 'dependency' ? depEdges : parentEdges).get(from);
    if (!list || list.includes(to)) return false;
    list.push(to);
    edgeList.push(edge(kind, sourceField, from, to, detail));
    return true;
  };
  for (const todoId of scoped.keys()) {
    depEdges.set(todoId, []);
    parentEdges.set(todoId, []);
    dependenciesOf.set(todoId, []);
    successorsOf.set(todoId, []);
    childrenOf.set(todoId, []);
  }

  // 1) dependsOn -> direct predecessors; successors are the direct reverse edges.
  for (const [todoId, entry] of scoped) {
    const declared = [...(entry.todo.dependsOn ?? [])];
    for (const depId of declared) {
      if (depId === todoId) {
        counts.cycleCount += 1;
        pushDiagnostic({ code: 'cycle', todoId, refId: depId, detail: 'self-dependency ignored' });
        continue;
      }
      const dep = scoped.get(depId);
      if (!dep || dep.origin !== entry.origin) {
        classifyUnresolved(todoId, depId, true);
        continue;
      }
      if (dep.todo.caseId !== entry.todo.caseId) {
        counts.crossCaseRefCount += 1;
        pushDiagnostic({ code: 'cross_case_reference', todoId, refId: depId, detail: 'dependency crosses a case boundary; ignored' });
        continue;
      }
      dependenciesOf.get(todoId)!.push(depId);
      successorsOf.get(depId)!.push(todoId);
      addEdge('dependency', 'dependsOn', depId, todoId, 'direct predecessor declared by dependsOn');
    }
  }

  // 2) parentJobRef + asyncTodoId -> derived parent/child, restricted to same origin AND same case.
  //    waveId/replacesTodoId/caseId stay hints below and never create a parent edge.
  let boundJobCount = 0;
  for (const job of Object.values(jobs)) {
    if (!job.parentJobRef) continue;
    const boundChildIds = boundTodoIdsOf(job);
    const inOriginChildIds = boundChildIds.filter(todoId => scoped.get(todoId)?.origin === job.originSessionId);
    const caseMismatch = inOriginChildIds.some(todoId => scoped.get(todoId)!.todo.caseId !== job.caseId);
    const childTodoIds = inOriginChildIds.filter(todoId => scoped.get(todoId)!.todo.caseId === job.caseId);
    if (caseMismatch) {
      counts.crossCaseRefCount += 1;
      pushDiagnostic({ code: 'cross_case_reference', refId: job.jobId, detail: 'child job/todo caseId mismatch; ignored' });
    }
    if (!childTodoIds.length) {
      counts.unmappedChildJobCount += 1;
      pushDiagnostic({ code: 'unmapped_job', refId: job.jobId, detail: 'child job has no asyncTodoId binding in the visible scope' });
      continue;
    }
    boundJobCount += 1;
    if (job.parentJobRef.sourceId !== ledger.sourceId) {
      counts.crossOriginRefCount += 1;
      pushDiagnostic({ code: 'cross_origin_reference', refId: job.parentJobRef.jobId, detail: 'parentJobRef names another source; ignored' });
      continue;
    }
    const parentJob = jobs[job.parentJobRef.jobId];
    if (!parentJob) {
      counts.missingRefCount += 1;
      pushDiagnostic({ code: 'missing_reference', refId: job.parentJobRef.jobId, detail: 'parent job is absent from the ledger' });
      continue;
    }
    if (parentJob.originSessionId !== job.originSessionId) {
      counts.crossOriginRefCount += 1;
      pushDiagnostic({ code: 'cross_origin_reference', refId: job.jobId, detail: 'parentJobRef crosses an origin boundary; ignored' });
      continue;
    }
    if (parentJob.caseId !== job.caseId) {
      counts.crossCaseRefCount += 1;
      pushDiagnostic({ code: 'cross_case_reference', refId: job.jobId, detail: 'parentJobRef crosses a case boundary; ignored' });
      continue;
    }
    const parentTodoIds = boundTodoIdsOf(parentJob).filter(todoId => {
      const entry = scoped.get(todoId);
      return entry?.origin === parentJob.originSessionId && entry.todo.caseId === parentJob.caseId;
    });
    if (!parentTodoIds.length) {
      counts.unmappedParentJobCount += 1;
      pushDiagnostic({ code: 'unmapped_job', refId: parentJob.jobId, detail: 'parent job has no asyncTodoId binding; cannot derive a parent Todo' });
      continue;
    }
    for (const parentTodoId of parentTodoIds) {
      if (!scoped.has(parentTodoId) || scoped.get(parentTodoId)?.origin !== parentJob.originSessionId) {
        classifyUnresolved(childTodoIds[0]!, parentTodoId, true);
        continue;
      }
      for (const childTodoId of childTodoIds) {
        if (parentTodoId === childTodoId) continue;
        if (!addEdge('parent_job_ref', 'parentJobRef', parentTodoId, childTodoId,
          'derived from parentJobRef + asyncTodoId in the same origin and case')) continue;
        childrenOf.get(parentTodoId)!.push(childTodoId);
        if (parentOf.has(childTodoId)) {
          counts.multipleParentTodoCount += 1;
          pushDiagnostic({ code: 'multiple_derived_parents', todoId: childTodoId, detail: 'more than one derived parent; a deterministic first is shown only' });
        } else {
          parentOf.set(childTodoId, parentTodoId);
        }
      }
    }
  }

  // 3) Connected components over the union of dependency and parent/child edges.
  const neighbours = new Map<string, Set<string>>();
  const indegree = new Map<string, number>();
  for (const todoId of scoped.keys()) {
    neighbours.set(todoId, new Set());
    indegree.set(todoId, 0);
  }
  const addUndirected = (a: string, b: string): void => {
    neighbours.get(a)!.add(b);
    neighbours.get(b)!.add(a);
  };
  for (const [from, tos] of depEdges) for (const to of tos) {
    indegree.set(to, (indegree.get(to) ?? 0) + 1);
    addUndirected(from, to);
  }
  for (const [from, tos] of parentEdges) for (const to of tos) {
    // A Todo already reached through dependsOn keeps one incoming edge; duplicate edges do not add depth.
    if (!depEdges.get(from)?.includes(to)) indegree.set(to, (indegree.get(to) ?? 0) + 1);
    addUndirected(from, to);
  }

  const componentOf = new Map<string, string>();
  const componentRoots = new Map<string, string[]>();
  const visited = new Set<string>();
  for (const start of [...scoped.keys()].sort((a, b) => a.localeCompare(b))) {
    if (visited.has(start)) continue;
    const stack = [start];
    const component: string[] = [];
    visited.add(start);
    while (stack.length) {
      const current = stack.pop()!;
      component.push(current);
      for (const next of neighbours.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        stack.push(next);
      }
    }
    const componentId = [...component].sort((a, b) => a.localeCompare(b))[0]!;
    const roots = component.filter(todoId => (indegree.get(todoId) ?? 0) === 0)
      .sort((a, b) => a.localeCompare(b));
    if (!roots.length) {
      // A pure cycle has no root; pick a deterministic fallback so the view stays bounded.
      roots.push(componentId);
      counts.cycleCount += 1;
      pushDiagnostic({ code: 'cycle', todoId: componentId, detail: 'component is cyclic; deterministic fallback root used' });
    }
    componentRoots.set(componentId, roots);
    for (const todoId of component) componentOf.set(todoId, componentId);
  }

  const allRoots = uniqueSorted([...componentRoots.values()].flat());

  // Longest path from any root, cycle-safe (a node on the current DFS stack contributes 0).
  const predecessors = new Map<string, string[]>();
  for (const [from, tos] of [...depEdges, ...parentEdges]) {
    for (const to of tos) {
      const list = predecessors.get(to) ?? [];
      if (!list.includes(from)) list.push(from);
      predecessors.set(to, list);
    }
  }
  const depthMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const rootSet = new Set(allRoots);
  const longestDepth = (todoId: string): number => {
    const cached = depthMemo.get(todoId);
    if (cached !== undefined) return cached;
    if (visiting.has(todoId)) return 0;
    visiting.add(todoId);
    let best = rootSet.has(todoId) ? 0 : -1;
    for (const predecessor of predecessors.get(todoId) ?? []) {
      best = Math.max(best, 1 + longestDepth(predecessor));
    }
    visiting.delete(todoId);
    const result = Math.max(0, best);
    depthMemo.set(todoId, result);
    return result;
  };
  const depthOf = new Map<string, number>();
  for (const todoId of scoped.keys()) depthOf.set(todoId, longestDepth(todoId));

  // 4) Hints: waveId/replacesTodoId/caseId are displayed, never promoted to parent/child edges.
  const waveMembers = new Map<string, string[]>();
  const caseMembers = new Map<string, string[]>();
  const waveKeyOf = (origin: string, caseId: string | undefined, waveId: string): string =>
    `${origin}\u0000${caseId ?? ''}\u0000${waveId}`;
  const caseKeyOf = (origin: string, caseId: string): string => `${origin}\u0000${caseId}`;
  let replacementHintCount = 0;
  for (const [todoId, entry] of scoped) {
    if (entry.todo.waveId) {
      const key = waveKeyOf(entry.origin, entry.todo.caseId, entry.todo.waveId);
      const list = waveMembers.get(key) ?? [];
      list.push(todoId);
      waveMembers.set(key, list);
    }
    if (entry.todo.caseId !== undefined) {
      const key = caseKeyOf(entry.origin, entry.todo.caseId);
      const list = caseMembers.get(key) ?? [];
      list.push(todoId);
      caseMembers.set(key, list);
    }
    if (entry.todo.replacesTodoId) {
      replacementHintCount += 1;
      counts.hintCount += 1;
      if (entry.todo.replacesTodoId === todoId) {
        counts.cycleCount += 1;
        pushDiagnostic({ code: 'cycle', todoId, refId: entry.todo.replacesTodoId, detail: 'self-replacement hint ignored' });
      } else if (!scoped.has(entry.todo.replacesTodoId)) {
        classifyUnresolved(todoId, entry.todo.replacesTodoId, true);
      }
    }
    if (entry.todo.waveId) counts.hintCount += 1;
    if (entry.todo.caseId !== undefined) counts.hintCount += 1;
  }
  if (waveMembers.size) pushDiagnostic({ code: 'hint_only', detail: 'waveId is a display hint, not a parent/child edge' });
  if (caseMembers.size) pushDiagnostic({ code: 'hint_only', detail: 'caseId is a display/scope hint, not a parent/child edge' });
  if (replacementHintCount) pushDiagnostic({ code: 'hint_only', detail: 'replacesTodoId is a historical hint, not a parent/child edge' });

  const jobIdsByTodo = new Map<string, string[]>();
  for (const job of Object.values(jobs)) {
    if (job.originSessionId === undefined) continue;
    for (const todoId of boundTodoIdsOf(job)) {
      if (scoped.get(todoId)?.origin !== job.originSessionId) continue;
      const list = jobIdsByTodo.get(todoId) ?? [];
      list.push(job.jobId);
      jobIdsByTodo.set(todoId, list);
    }
  }

  const blockedByOf = (todoId: string): DerivedTodoBlockedBy[] => {
    const entry = scoped.get(todoId);
    if (!entry) return [];
    const result: DerivedTodoBlockedBy[] = [];
    for (const depId of dependenciesOf.get(todoId) ?? []) {
      const dep = scoped.get(depId);
      if (!dep || isTerminalTodo(dep.todo)) continue;
      result.push({ reason: 'dependency', todoId: depId, detail: `${depId} is not terminal` });
    }
    for (const diag of diagnostics) {
      if (diag.todoId !== todoId) continue;
      if (diag.code === 'tombstone_reference') result.push({ reason: 'tombstoned_dependency', todoId: diag.refId, detail: diag.detail });
      else if (diag.code === 'cross_origin_reference') result.push({ reason: 'cross_origin_dependency', todoId: diag.refId, detail: diag.detail });
      else if (diag.code === 'cross_case_reference') result.push({ reason: 'cross_case_dependency', todoId: diag.refId, detail: diag.detail });
      else if (diag.code === 'missing_reference') result.push({ reason: 'missing_dependency', todoId: diag.refId, detail: diag.detail });
      else if (diag.code === 'cycle') result.push({ reason: 'cycle_dependency', todoId: diag.refId, detail: diag.detail });
    }
    return result;
  };

  const rowOf = (todoId: string): DerivedTodoRelationRow => {
    const entry = scoped.get(todoId)!;
    const componentId = componentOf.get(todoId) ?? todoId;
    const componentRootIds = componentRoots.get(componentId) ?? [todoId];
    const waveId = entry.todo.waveId;
    const caseId = entry.todo.caseId;
    const waveKey = waveId ? waveKeyOf(entry.origin, caseId, waveId) : undefined;
    const caseKey = caseId !== undefined ? caseKeyOf(entry.origin, caseId) : undefined;
    const incidentEdges = edgeList.filter(item => item.fromTodoId === todoId || item.toTodoId === todoId)
      .sort((a, b) => `${a.kind}:${a.fromTodoId}:${a.toTodoId}`.localeCompare(`${b.kind}:${b.fromTodoId}:${b.toTodoId}`));
    return {
      relationSource: TODO_RELATION_SOURCE,
      readOnly: TODO_RELATION_READ_ONLY,
      authoritative: TODO_RELATION_AUTHORITATIVE,
      contractEligible: TODO_RELATION_CONTRACT_ELIGIBLE,
      gateEligible: TODO_RELATION_GATE_ELIGIBLE,
      todoId,
      originSessionId: entry.origin,
      ...(caseId !== undefined ? { caseId } : {}),
      ...(parentOf.has(todoId) ? { derivedParentTodoId: parentOf.get(todoId)! } : {}),
      childTodoIds: uniqueSorted(childrenOf.get(todoId) ?? []),
      dependsOn: uniqueSorted(dependenciesOf.get(todoId) ?? []),
      successors: uniqueSorted(successorsOf.get(todoId) ?? []),
      rootTodoIds: [...componentRootIds],
      rootTodoId: componentRootIds.length === 1 ? componentRootIds[0]! : null,
      depth: depthOf.get(todoId) ?? 0,
      blockedBy: blockedByOf(todoId),
      hints: {
        ...(waveId ? { waveId } : {}),
        waveMemberTodoIds: uniqueSorted(waveKey ? waveMembers.get(waveKey) ?? [] : []),
        ...(entry.todo.replacesTodoId ? { replacesTodoId: entry.todo.replacesTodoId } : {}),
        ...(caseId !== undefined ? { caseId } : {}),
        caseMemberTodoIds: uniqueSorted(caseKey ? caseMembers.get(caseKey) ?? [] : []),
        boundJobIds: uniqueSorted(jobIdsByTodo.get(todoId) ?? []),
        declaredDependsOn: [...(entry.todo.dependsOn ?? [])],
      },
      edges: incidentEdges,
    };
  };

  const allRows: DerivedTodoRelationRow[] = [...scoped.keys()]
    .sort((a, b) => {
      const left = scoped.get(a)!;
      const right = scoped.get(b)!;
      return left.origin.localeCompare(right.origin)
        || (left.todo.order - right.todo.order)
        || a.localeCompare(b);
    })
    .map(rowOf);

  let rows = allRows;
  let omittedByDepthCount = 0;
  if (query.rootTodoId !== undefined) {
    const componentId = componentOf.get(query.rootTodoId);
    const componentRows = componentId === undefined
      ? []
      : rows.filter(row => (componentOf.get(row.todoId) ?? row.todoId) === componentId);
    omittedByDepthCount = query.maxDepth === undefined
      ? 0
      : componentRows.filter(row => row.depth > query.maxDepth!).length;
    rows = query.maxDepth === undefined
      ? componentRows
      : componentRows.filter(row => row.depth <= query.maxDepth!);
  }
  if (query.todoIds !== undefined) {
    const wanted = new Set(query.todoIds);
    rows = rows.filter(row => wanted.has(row.todoId));
  }
  const total = rows.length;
  const offset = Number.isSafeInteger(query.offset) && (query.offset ?? 0) > 0 ? query.offset! : 0;
  const limit = Number.isSafeInteger(query.limit) && (query.limit ?? 0) > 0
    ? Math.min(query.limit!, TODO_RELATION_LIMIT_MAX) : TODO_RELATION_LIMIT_DEFAULT;
  const items = rows.slice(offset, offset + limit);
  const omittedCount = total - items.length;

  const dependencyEdgeCount = [...depEdges.values()].reduce((sum, list) => sum + list.length, 0);
  const parentChildEdgeCount = [...parentEdges.values()].reduce((sum, list) => sum + list.length, 0);
  const aggregate: DerivedTodoRelationAggregate = {
    todoCount: scoped.size,
    originCount: origins.length,
    relationCount: dependencyEdgeCount + parentChildEdgeCount,
    dependencyEdgeCount,
    parentChildEdgeCount,
    rootCount: allRoots.length,
    maxDepth: Math.max(0, ...depthOf.values()),
    blockedTodoCount: allRows.filter(row => row.blockedBy.length > 0).length,
    waveGroupCount: waveMembers.size,
    caseGroupCount: caseMembers.size,
    replacementHintCount,
    boundJobCount,
    tombstoneRefCount: counts.tombstoneRefCount,
    crossOriginRefCount: counts.crossOriginRefCount,
    crossCaseRefCount: counts.crossCaseRefCount,
    missingRefCount: counts.missingRefCount,
    cycleCount: counts.cycleCount,
    unmappedChildJobCount: counts.unmappedChildJobCount,
    unmappedParentJobCount: counts.unmappedParentJobCount,
    multipleParentTodoCount: counts.multipleParentTodoCount,
    hintCount: counts.hintCount,
    diagnosticCount,
    includedCount: items.length,
    omittedCount,
  };

  const view: DerivedTodoRelationView = {
    relationSource: TODO_RELATION_SOURCE,
    readOnly: TODO_RELATION_READ_ONLY,
    authoritative: TODO_RELATION_AUTHORITATIVE,
    contractEligible: TODO_RELATION_CONTRACT_ELIGIBLE,
    gateEligible: TODO_RELATION_GATE_ELIGIBLE,
    rootTodoIds: allRoots,
    rootTodoId: allRoots.length === 1 ? allRoots[0]! : null,
    items,
    relations: edgeList.slice().sort((a, b) =>
      `${a.kind}:${a.fromTodoId}:${a.toTodoId}`.localeCompare(`${b.kind}:${b.fromTodoId}:${b.toTodoId}`)),
    aggregate,
    diagnostics,
    pagination: { total, offset, limit, omittedCount, omittedByDepthCount },
  };
  return deepFreeze(view);
}
