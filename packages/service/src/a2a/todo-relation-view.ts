/**
 * S1 (a2a side): the read-only derived Todo relation projection attached to the A2A Todo API/tool and
 * to the workbench/HTTP read-only routes.
 *
 * This module is a thin, PURE adapter over the execution-owned `deriveTodoRelations`:
 *
 *   - it derives ONCE per request from the CURRENT ledger bytes (no cache, no stale value, and no
 *     second derivation in the consumer layer);
 *   - it re-exports the derived row VERBATIM (plus one human-readable description), so the A2A Todo
 *     API and the workbench route expose the SAME DTO instead of two divergent shapes;
 *   - it never writes the ledger and never widens an origin allow-list — the scope is resolved by the
 *     execution projection, not here.
 *
 * The projection is NOT authoritative. `authoritative`, `contractEligible` and `gateEligible` are
 * always `false`, so no contract, gate or acceptance decision may consume these values; they exist
 * for display and exploration only.
 */
import type { LedgerState } from '../execution/ledger.js';
import {
  deriveTodoRelations,
  type DerivedTodoBlockedBy,
  type DerivedTodoDiagnostic,
  type DerivedTodoHints,
  type DerivedTodoRelationAggregate,
  type DerivedTodoRelationEdge,
  type TodoRelationSource,
} from '../execution/todo-relations.js';

/**
 * The one sentence every derived projection carries, so a reader (and a reviewer) can tell at a glance
 * what the values are and what they may NOT be used for.
 */
export const TODO_DERIVED_RELATION_DESCRIPTION =
  '只读派生关系：由当前账本已有字段（dependsOn / parentJobRef + asyncTodoId）实时推导，仅供展示与探索；'
  + 'authoritative、contractEligible、gateEligible 恒为 false，不得进入合同、门禁或验收判定。';

/** The derived projection of ONE Todo: the execution row, verbatim, plus the explanation. */
export interface TodoDerivedRelationRow {
  relationSource: TodoRelationSource;
  readOnly: true;
  authoritative: false;
  contractEligible: false;
  gateEligible: false;
  description: string;
  /** The Todo this row describes; pair with `originSessionId` for a globally unique identity. */
  todoId: string;
  originSessionId: string;
  caseId?: string;
  /** Derived only. There is intentionally no authoritative `parentTodoId` here. */
  derivedParentTodoId?: string;
  childTodoIds: string[];
  /** Effective direct predecessors, restricted to the same origin/case scope. */
  dependsOn: string[];
  /** Effective direct reverse successors of `dependsOn`. */
  successors: string[];
  /** All roots of this Todo's connected component. */
  rootTodoIds: string[];
  /** The root id only when the component has exactly one root; otherwise null. */
  rootTodoId: string | null;
  /** Longest path length from a root to this Todo; a root is 0. */
  depth: number;
  blockedBy: DerivedTodoBlockedBy[];
  hints: DerivedTodoHints;
  edges: DerivedTodoRelationEdge[];
}

/**
 * The SCOPE-level derived projection of one request.
 *
 * `aggregate` describes the whole SCOPE (origin + case), never the current page: `relationCount` is a
 * scope fact, while `items`/`pagination` describe the PAGE slice that is actually returned.
 */
export interface TodoDerivedRelationScope {
  relationSource: TodoRelationSource;
  readOnly: true;
  authoritative: false;
  contractEligible: false;
  gateEligible: false;
  description: string;
  /** All roots in the resolved scope; a cyclic component contributes a deterministic fallback root. */
  rootTodoIds: string[];
  /** The root id only when the scope has exactly one root; otherwise null. */
  rootTodoId: string | null;
  /** The page slice of derived rows. */
  items: TodoDerivedRelationRow[];
  /** Every derived edge of the scope, deterministically ordered. */
  relations: DerivedTodoRelationEdge[];
  aggregate: DerivedTodoRelationAggregate;
  diagnostics: DerivedTodoDiagnostic[];
  pagination: { total: number; offset: number; limit: number; omittedCount: number; omittedByDepthCount: number };
}

/** The query the callers forward to the derivation, per the S1 contract. */
export interface TodoDerivedRelationQuery {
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

/**
 * The globally unique key of a derived row. A bare `todoId` may repeat across origins, so every
 * caller-side index (workbench page lookup, A2A Todo projection lookup, this adapter's `rows`) MUST
 * use this composite key rather than the bare id.
 */
export function derivedRowKey(row: Pick<TodoDerivedRelationRow, 'originSessionId' | 'todoId'>): string {
  return `${row.originSessionId}\u0000${row.todoId}`;
}

export interface TodoDerivedRelationProjection {
  scope: TodoDerivedRelationScope;
  /** The page rows indexed by `todoId` — the lookup a caller uses to decorate its own items. */
  rows: ReadonlyMap<string, TodoDerivedRelationRow>;
}

/**
 * Derive the scope ONCE and hand the SAME result to every consumer of this request.
 *
 * `limit`/`offset` are forwarded verbatim: the execution projection owns the contract defaults
 * (limit 50, max 200, an illegal limit falls back to the default) so both layers agree.
 */
export function deriveTodoRelationProjection(
  ledger: Pick<LedgerState, 'asyncTodos' | 'jobs' | 'sourceId'>,
  query: TodoDerivedRelationQuery = {},
): TodoDerivedRelationProjection {
  const view = deriveTodoRelations(ledger, {
    ...(query.originSessionId !== undefined ? { originSessionId: query.originSessionId } : {}),
    ...(query.allowedOrigins !== undefined ? { allowedOrigins: query.allowedOrigins } : {}),
    ...(query.caseId !== undefined ? { caseId: query.caseId } : {}),
    ...(query.rootTodoId !== undefined ? { rootTodoId: query.rootTodoId } : {}),
    ...(query.todoIds !== undefined ? { todoIds: query.todoIds } : {}),
    ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}),
    ...(query.limit !== undefined ? { limit: query.limit } : {}),
    ...(query.offset !== undefined ? { offset: query.offset } : {}),
  });

  // The execution projection already deep-freezes its output; the row objects below only re-shape the
  // frozen bytes (the nested arrays/objects are shared, never copied into mutable state).
  const items: TodoDerivedRelationRow[] = view.items.map(row => Object.freeze({
    relationSource: row.relationSource,
    readOnly: row.readOnly,
    authoritative: row.authoritative,
    contractEligible: row.contractEligible,
    gateEligible: row.gateEligible,
    description: TODO_DERIVED_RELATION_DESCRIPTION,
    todoId: row.todoId,
    originSessionId: row.originSessionId,
    ...(row.caseId !== undefined ? { caseId: row.caseId } : {}),
    ...(row.derivedParentTodoId !== undefined ? { derivedParentTodoId: row.derivedParentTodoId } : {}),
    childTodoIds: row.childTodoIds,
    dependsOn: row.dependsOn,
    successors: row.successors,
    rootTodoIds: row.rootTodoIds,
    rootTodoId: row.rootTodoId,
    depth: row.depth,
    blockedBy: row.blockedBy,
    hints: row.hints,
    edges: row.edges,
  }));

  const rows = new Map<string, TodoDerivedRelationRow>();
  for (const row of items) rows.set(derivedRowKey(row), row);

  const scope: TodoDerivedRelationScope = Object.freeze({
    relationSource: view.relationSource,
    readOnly: view.readOnly,
    authoritative: view.authoritative,
    contractEligible: view.contractEligible,
    gateEligible: view.gateEligible,
    description: TODO_DERIVED_RELATION_DESCRIPTION,
    rootTodoIds: view.rootTodoIds,
    rootTodoId: view.rootTodoId,
    items,
    relations: view.relations,
    aggregate: view.aggregate,
    diagnostics: view.diagnostics,
    pagination: view.pagination,
  });

  return { scope, rows };
}
