/**
 * Recursive CTE subtree queries (physical nesting + dashed `linked_child_scopes_json`
 * edges + cycle guard + archived intermediate path compression), grouped Issue/PR
 * retrieval, and read-only AsyncTodo PR summary projection (§5.3).
 */
import type {
  AuthorKind,
  CommentRecord,
  GroupBy,
  IssueGroup,
  IssueKind,
  IssueListResult,
  IssueRecord,
  IssueState,
  PrKind,
  PrListResult,
  PrRecord,
  PrState,
  PrVerdict,
  ScopeMode,
  ScopeRecord,
  ScopeStatus,
  TodoPrSummary,
} from '../schema.js';
import { DEFAULT_MAX_DEPTH, DEFAULT_PM_LIST_LIMIT, HARD_MAX_DEPTH, MAX_PM_LIST_LIMIT } from '../schema.js';
import { formatRelativeShortRef, isPathWithinOrEqual } from '../scope.js';
import type { PmDatabase, SqlParam } from './db.js';

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function safeJsonArray<T = string>(raw: unknown): T[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function safeJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeNullableJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function rowToScopeRecord(row: Record<string, unknown>): ScopeRecord {
  const record: ScopeRecord = {
    scopeRoot: String(row.scope_root),
    parentScopeRoot: row.parent_scope_root === null || row.parent_scope_root === undefined ? null : String(row.parent_scope_root),
    label: String(row.label),
    roleId: row.role_id === null || row.role_id === undefined ? null : String(row.role_id),
    status: String(row.status) as ScopeStatus,
    linkedChildScopes: safeJsonArray<string>(row.linked_child_scopes_json),
    archiveReason: row.archive_reason === null || row.archive_reason === undefined ? null : String(row.archive_reason),
    nextIssueNumber: Number(row.next_issue_number),
    nextPrNumber: Number(row.next_pr_number),
    lastIndexedAt: row.last_indexed_at === null || row.last_indexed_at === undefined ? null : String(row.last_indexed_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    archivedAt: row.archived_at === null || row.archived_at === undefined ? null : String(row.archived_at),
  };
  if (row.depth !== undefined && row.depth !== null) {
    record.depth = Number(row.depth);
  }
  return record;
}

export function rowToIssueRecord(row: Record<string, unknown>): IssueRecord {
  const record: IssueRecord = {
    issueId: String(row.issue_id),
    scopeRoot: String(row.scope_root),
    number: Number(row.number),
    title: String(row.title),
    kind: String(row.kind) as IssueKind,
    state: String(row.state) as IssueState,
    labels: safeJsonArray<string>(row.labels_json),
    parentIssueId: row.parent_issue_id === null || row.parent_issue_id === undefined ? null : String(row.parent_issue_id),
    acceptanceCriteria: safeJsonArray<string>(row.acceptance_criteria_json),
    authorKind: String(row.author_kind) as AuthorKind,
    authorId: String(row.author_id),
    externalRef: safeNullableJsonObject(row.external_ref_json),
    filePath: String(row.file_path),
    fileMtimeMs: Number(row.file_mtime_ms),
    contentSha256: String(row.content_sha256),
    commentCount: Number(row.comment_count),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: row.closed_at === null || row.closed_at === undefined ? null : String(row.closed_at),
    closedByPrId: row.closed_by_pr_id === null || row.closed_by_pr_id === undefined ? null : String(row.closed_by_pr_id),
  };
  if (row.scope_depth !== undefined && row.scope_depth !== null) record.scopeDepth = Number(row.scope_depth);
  if (row.scope_label !== undefined && row.scope_label !== null) record.scopeLabel = String(row.scope_label);
  return record;
}

export function rowToPrRecord(row: Record<string, unknown>): PrRecord {
  const record: PrRecord = {
    prId: String(row.pr_id),
    scopeRoot: String(row.scope_root),
    number: Number(row.number),
    revision: Number(row.revision),
    title: String(row.title),
    kind: String(row.kind) as PrKind,
    state: String(row.state) as PrState,
    labels: safeJsonArray<string>(row.labels_json),
    todoId: row.todo_id === null || row.todo_id === undefined ? null : String(row.todo_id),
    originSessionId: row.origin_session_id === null || row.origin_session_id === undefined ? null : String(row.origin_session_id),
    jobId: row.job_id === null || row.job_id === undefined ? null : String(row.job_id),
    attemptId: row.attempt_id === null || row.attempt_id === undefined ? null : String(row.attempt_id),
    deliveryDigest: row.delivery_digest === null || row.delivery_digest === undefined ? null : String(row.delivery_digest),
    payload: safeJsonObject(row.payload_json),
    summary: String(row.summary),
    latestVerdict: row.latest_verdict === null || row.latest_verdict === undefined ? null : (String(row.latest_verdict) as PrVerdict),
    authorKind: String(row.author_kind) as AuthorKind,
    authorId: String(row.author_id),
    externalRef: safeNullableJsonObject(row.external_ref_json),
    filePath: String(row.file_path),
    fileMtimeMs: Number(row.file_mtime_ms),
    contentSha256: String(row.content_sha256),
    commentCount: Number(row.comment_count),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    mergedAt: row.merged_at === null || row.merged_at === undefined ? null : String(row.merged_at),
    mergedBy: row.merged_by === null || row.merged_by === undefined ? null : String(row.merged_by),
  };
  if (row.scope_depth !== undefined && row.scope_depth !== null) record.scopeDepth = Number(row.scope_depth);
  if (row.scope_label !== undefined && row.scope_label !== null) record.scopeLabel = String(row.scope_label);
  return record;
}

export function rowToCommentRecord(row: Record<string, unknown>): CommentRecord {
  return {
    commentId: String(row.comment_id),
    targetType: String(row.target_type) as 'issue' | 'pr',
    targetId: String(row.target_id),
    scopeRoot: String(row.scope_root),
    seq: Number(row.seq),
    authorKind: String(row.author_kind) as AuthorKind,
    authorId: String(row.author_id),
    verdict: row.verdict === null || row.verdict === undefined ? null : (String(row.verdict) as PrVerdict),
    summary: String(row.summary),
    refs: safeJsonArray<string>(row.refs_json),
    sourcePrId: row.source_pr_id === null || row.source_pr_id === undefined ? null : String(row.source_pr_id),
    filePath: String(row.file_path),
    fileMtimeMs: Number(row.file_mtime_ms),
    contentSha256: String(row.content_sha256),
    createdAt: String(row.created_at),
  };
}

// ---------------------------------------------------------------------------
// Recursive CTE subtree scope resolution (§5.3)
// ---------------------------------------------------------------------------

/**
 * Shared recursive CTE matching §5.3:
 * - Traverses both `parent_scope_root` physical tree edges and `linked_child_scopes_json` dashed edges.
 * - Guards cycles with `instr(visited, '|' || child.scope_root || '|') = 0`.
 * - Path-compresses intermediate archived scopes when `includeArchived = 0` so active
 *   grandchildren appear at visible depth 1 under `scopeMode = 'children'`.
 */
const SCOPE_TREE_CTE = `
WITH RECURSIVE scope_tree(scope_root, depth, active_depth, status, visited, via_link) AS (
  SELECT s.scope_root, 0, 0, s.status, '|' || s.scope_root || '|', 0
  FROM pm_scopes s
  WHERE s.scope_root = ?1
    AND (?2 = 1 OR s.status = 'active')

  UNION ALL

  SELECT child.scope_root,
         t.depth + 1,
         t.active_depth + CASE WHEN child.status = 'active' THEN 1 ELSE 0 END,
         child.status,
         t.visited || child.scope_root || '|',
         CASE
           WHEN child.parent_scope_root = t.scope_root THEN 0
           ELSE 1
         END
  FROM scope_tree t
  JOIN pm_scopes p ON p.scope_root = t.scope_root
  JOIN pm_scopes child
    ON child.parent_scope_root = t.scope_root
    OR EXISTS (
      SELECT 1
      FROM json_each(p.linked_child_scopes_json) AS lk
      WHERE lk.value = child.scope_root
    )
  WHERE (
      (?2 = 1 AND t.depth < ?3) OR
      (?2 = 0 AND t.active_depth < ?3 AND t.depth < 64)
    )
    AND instr(t.visited, '|' || child.scope_root || '|') = 0
),
dedup_scopes(scope_root, min_depth, any_linked) AS (
  SELECT scope_root,
         MIN(CASE WHEN ?2 = 1 THEN depth ELSE active_depth END),
         MAX(via_link)
  FROM scope_tree
  WHERE (?2 = 1 OR status = 'active')
  GROUP BY scope_root
)
`;

export interface SubtreeScopeRow {
  scopeRoot: string;
  label: string;
  depth: number;
  status: ScopeStatus;
  viaLink: boolean;
}

export function resolveSubtreeScopes(
  db: PmDatabase,
  viewerScope: string,
  options: { maxDepth?: number; includeArchived?: boolean; scopeMode?: ScopeMode } = {},
): SubtreeScopeRow[] {
  const maxDepth = Math.min(Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH), HARD_MAX_DEPTH);
  const includeArchived = options.includeArchived ? 1 : 0;
  const scopeMode = options.scopeMode ?? 'subtree';

  const sql = `
    ${SCOPE_TREE_CTE}
    SELECT d.scope_root, d.min_depth AS depth, d.any_linked, s.label, s.status
    FROM dedup_scopes d
    JOIN pm_scopes s ON s.scope_root = d.scope_root
    WHERE (
      (?4 = 'self'     AND d.min_depth = 0) OR
      (?4 = 'children' AND d.min_depth = 1) OR
      (?4 = 'subtree'  AND d.min_depth >= 0)
    )
    ORDER BY d.min_depth ASC, s.scope_root ASC
  `;
  const rows = db.all(sql, viewerScope, includeArchived, maxDepth, scopeMode);
  return rows.map(row => ({
    scopeRoot: String(row.scope_root),
    label: String(row.label),
    depth: Number(row.depth),
    status: String(row.status) as ScopeStatus,
    viaLink: Number(row.any_linked) === 1,
  }));
}

export function listScopeRecords(
  db: PmDatabase,
  options: { rootScope?: string; includeArchived?: boolean } = {},
): ScopeRecord[] {
  const includeArchived = options.includeArchived ? 1 : 0;
  if (options.rootScope) {
    const sql = `
      ${SCOPE_TREE_CTE}
      SELECT s.*, d.min_depth AS depth
      FROM dedup_scopes d
      JOIN pm_scopes s ON s.scope_root = d.scope_root
      ORDER BY d.min_depth ASC, s.scope_root ASC
    `;
    const rows = db.all(sql, options.rootScope, includeArchived, HARD_MAX_DEPTH);
    return rows.map(rowToScopeRecord);
  }

  // Global forest: compute depth starting from top-level roots.
  const rows = db.all(
    `SELECT * FROM pm_scopes WHERE (?1 = 1 OR status = 'active') ORDER BY scope_root ASC`,
    includeArchived,
  );
  const records = rows.map(rowToScopeRecord);
  const byRoot = new Map(records.map(r => [r.scopeRoot, r]));
  const depthCache = new Map<string, number>();

  const computeDepth = (root: string, seen: Set<string>): number => {
    const cached = depthCache.get(root);
    if (cached !== undefined) return cached;
    if (seen.has(root)) return 0;
    const node = byRoot.get(root);
    if (!node || !node.parentScopeRoot || !byRoot.has(node.parentScopeRoot)) {
      depthCache.set(root, 0);
      return 0;
    }
    seen.add(root);
    const d = computeDepth(node.parentScopeRoot, seen) + 1;
    depthCache.set(root, d);
    return d;
  };

  for (const r of records) {
    r.depth = computeDepth(r.scopeRoot, new Set());
  }
  records.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || a.scopeRoot.localeCompare(b.scopeRoot));
  return records;
}

// ---------------------------------------------------------------------------
// Issue & PR list queries
// ---------------------------------------------------------------------------

export interface ListIssuesQuery {
  viewerScope: string;
  scopeMode?: ScopeMode;
  maxDepth?: number;
  includeArchived?: boolean;
  groupBy?: GroupBy;
  state?: 'open' | 'closed' | 'all';
  kind?: IssueKind;
  limit?: number;
  offset?: number;
}

export function listIssuesFromIndex(db: PmDatabase, query: ListIssuesQuery): IssueListResult {
  const scopeMode = query.scopeMode ?? 'self';
  const maxDepth = Math.min(Math.max(1, query.maxDepth ?? DEFAULT_MAX_DEPTH), HARD_MAX_DEPTH);
  const includeArchived = query.includeArchived ? 1 : 0;
  const groupBy = query.groupBy ?? 'none';
  const state = query.state ?? 'open';
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_PM_LIST_LIMIT), MAX_PM_LIST_LIMIT);
  const offset = Math.max(0, query.offset ?? 0);

  const extraWhere: string[] = [];
  const params: SqlParam[] = [query.viewerScope, includeArchived, maxDepth, scopeMode];
  let idx = 5;

  if (state !== 'all') {
    extraWhere.push(`i.state = ?${idx++}`);
    params.push(state);
  }
  if (query.kind) {
    extraWhere.push(`i.kind = ?${idx++}`);
    params.push(query.kind);
  }

  const filterSql = extraWhere.length > 0 ? `AND ${extraWhere.join(' AND ')}` : '';

  const countSql = `
    ${SCOPE_TREE_CTE}
    SELECT COUNT(*) AS cnt
    FROM dedup_scopes d
    JOIN pm_scopes s ON s.scope_root = d.scope_root
    JOIN pm_issues i ON i.scope_root = d.scope_root
    WHERE (
      (?4 = 'self'     AND d.min_depth = 0) OR
      (?4 = 'children' AND d.min_depth = 1) OR
      (?4 = 'subtree'  AND d.min_depth >= 0)
    )
    ${filterSql}
  `;
  const countRow = db.get(countSql, ...params);
  const total = Number(countRow?.cnt ?? 0);

  const selectSql = `
    ${SCOPE_TREE_CTE}
    SELECT i.*, d.min_depth AS scope_depth, d.any_linked, s.label AS scope_label
    FROM dedup_scopes d
    JOIN pm_scopes s ON s.scope_root = d.scope_root
    JOIN pm_issues i ON i.scope_root = d.scope_root
    WHERE (
      (?4 = 'self'     AND d.min_depth = 0) OR
      (?4 = 'children' AND d.min_depth = 1) OR
      (?4 = 'subtree'  AND d.min_depth >= 0)
    )
    ${filterSql}
    ORDER BY d.min_depth ASC, i.updated_at DESC, i.issue_id ASC
    LIMIT ?${idx++} OFFSET ?${idx++}
  `;
  const rows = db.all(selectSql, ...params, limit, offset);
  const items = rows.map(row => {
    const rec = rowToIssueRecord(row);
    const isLinked = Number(row.any_linked) === 1 && !isPathWithinOrEqual(rec.scopeRoot, query.viewerScope);
    rec.shortRef = formatRelativeShortRef({
      viewerScope: query.viewerScope,
      targetScope: rec.scopeRoot,
      targetLabel: rec.scopeLabel,
      number: rec.number,
      symbol: '#',
      isLinkedChild: isLinked,
    });
    return rec;
  });

  if (groupBy === 'scope') {
    const groupMap = new Map<string, IssueGroup>();
    for (const item of items) {
      let group = groupMap.get(item.scopeRoot);
      if (!group) {
        group = {
          scopeRoot: item.scopeRoot,
          label: item.scopeLabel,
          depth: item.scopeDepth,
          items: [],
        };
        groupMap.set(item.scopeRoot, group);
      }
      group.items.push(item);
    }
    return {
      viewerScope: query.viewerScope,
      scopeMode,
      groups: [...groupMap.values()].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0)),
      total,
    };
  }

  if (groupBy === 'state') {
    const groupMap = new Map<IssueState, IssueGroup>();
    for (const item of items) {
      let group = groupMap.get(item.state);
      if (!group) {
        group = { state: item.state, items: [] };
        groupMap.set(item.state, group);
      }
      group.items.push(item);
    }
    return {
      viewerScope: query.viewerScope,
      scopeMode,
      groups: [...groupMap.values()],
      total,
    };
  }

  return {
    viewerScope: query.viewerScope,
    scopeMode,
    items,
    total,
  };
}

export interface ListPrsQuery {
  viewerScope: string;
  scopeMode?: ScopeMode;
  maxDepth?: number;
  includeArchived?: boolean;
  state?: PrState | 'all';
  kind?: PrKind;
  todoId?: string;
  limit?: number;
  offset?: number;
}

export function listPrsFromIndex(db: PmDatabase, query: ListPrsQuery): PrListResult {
  const scopeMode = query.scopeMode ?? 'self';
  const maxDepth = Math.min(Math.max(1, query.maxDepth ?? DEFAULT_MAX_DEPTH), HARD_MAX_DEPTH);
  const includeArchived = query.includeArchived ? 1 : 0;
  const state = query.state ?? 'open';
  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_PM_LIST_LIMIT), MAX_PM_LIST_LIMIT);
  const offset = Math.max(0, query.offset ?? 0);

  const extraWhere: string[] = [];
  const params: SqlParam[] = [query.viewerScope, includeArchived, maxDepth, scopeMode];
  let idx = 5;

  if (state !== 'all') {
    extraWhere.push(`pr.state = ?${idx++}`);
    params.push(state);
  }
  if (query.kind) {
    extraWhere.push(`pr.kind = ?${idx++}`);
    params.push(query.kind);
  }
  if (query.todoId) {
    extraWhere.push(`pr.todo_id = ?${idx++}`);
    params.push(query.todoId);
  }

  const filterSql = extraWhere.length > 0 ? `AND ${extraWhere.join(' AND ')}` : '';

  const countSql = `
    ${SCOPE_TREE_CTE}
    SELECT COUNT(*) AS cnt
    FROM dedup_scopes d
    JOIN pm_scopes s ON s.scope_root = d.scope_root
    JOIN pm_prs pr ON pr.scope_root = d.scope_root
    WHERE (
      (?4 = 'self'     AND d.min_depth = 0) OR
      (?4 = 'children' AND d.min_depth = 1) OR
      (?4 = 'subtree'  AND d.min_depth >= 0)
    )
    ${filterSql}
  `;
  const countRow = db.get(countSql, ...params);
  const total = Number(countRow?.cnt ?? 0);

  const selectSql = `
    ${SCOPE_TREE_CTE}
    SELECT pr.*, d.min_depth AS scope_depth, d.any_linked, s.label AS scope_label
    FROM dedup_scopes d
    JOIN pm_scopes s ON s.scope_root = d.scope_root
    JOIN pm_prs pr ON pr.scope_root = d.scope_root
    WHERE (
      (?4 = 'self'     AND d.min_depth = 0) OR
      (?4 = 'children' AND d.min_depth = 1) OR
      (?4 = 'subtree'  AND d.min_depth >= 0)
    )
    ${filterSql}
    ORDER BY d.min_depth ASC, pr.updated_at DESC, pr.pr_id ASC
    LIMIT ?${idx++} OFFSET ?${idx++}
  `;
  const rows = db.all(selectSql, ...params, limit, offset);
  const items = rows.map(row => {
    const rec = rowToPrRecord(row);
    const isLinked = Number(row.any_linked) === 1 && !isPathWithinOrEqual(rec.scopeRoot, query.viewerScope);
    rec.shortRef = formatRelativeShortRef({
      viewerScope: query.viewerScope,
      targetScope: rec.scopeRoot,
      targetLabel: rec.scopeLabel,
      number: rec.number,
      symbol: '!',
      isLinkedChild: isLinked,
    });
    return rec;
  });

  return {
    viewerScope: query.viewerScope,
    scopeMode,
    items,
    total,
  };
}

/**
 * Read-only AsyncTodo PR summary projection (§6.5, §9 #3).
 * Returns up to `limitPerTodo` (default 3) most recently updated PRs per `todoId`.
 */
export function listPrSummariesForTodos(
  db: PmDatabase,
  params: {
    todoIds: readonly string[];
    originSessionId?: string;
    originSessionIds?: readonly string[];
    viewerScope?: string;
    limitPerTodo?: number;
  },
): Record<string, TodoPrSummary[]> {
  const result: Record<string, TodoPrSummary[]> = {};
  const limitPerTodo = Math.max(1, Math.min(20, params.limitPerTodo ?? 3));
  const uniqueIds = [...new Set(params.todoIds.filter(id => id.length > 0))];
  if (uniqueIds.length === 0) return result;
  const origins = [...new Set([
    ...(params.originSessionIds ?? []),
    ...(params.originSessionId ? [params.originSessionId] : []),
  ].filter(id => id.length > 0))];

  for (const todoId of uniqueIds) {
    let rows: Array<Record<string, unknown>>;
    if (origins.length === 1) {
      rows = db.all(
        `SELECT pr.*, s.label AS scope_label
         FROM pm_prs pr
         JOIN pm_scopes s ON s.scope_root = pr.scope_root
         WHERE pr.origin_session_id = ?1 AND pr.todo_id = ?2
         ORDER BY pr.updated_at DESC, pr.pr_id DESC
         LIMIT ?3`,
        origins[0]!,
        todoId,
        limitPerTodo,
      );
    } else if (origins.length > 1) {
      const placeholders = origins.map((_, i) => `?${i + 1}`).join(', ');
      rows = db.all(
        `SELECT pr.*, s.label AS scope_label
         FROM pm_prs pr
         JOIN pm_scopes s ON s.scope_root = pr.scope_root
         WHERE pr.origin_session_id IN (${placeholders}) AND pr.todo_id = ?${origins.length + 1}
         ORDER BY pr.updated_at DESC, pr.pr_id DESC
         LIMIT ?${origins.length + 2}`,
        ...origins,
        todoId,
        limitPerTodo,
      );
    } else {
      rows = db.all(
        `SELECT pr.*, s.label AS scope_label
         FROM pm_prs pr
         JOIN pm_scopes s ON s.scope_root = pr.scope_root
         WHERE pr.todo_id = ?1
         ORDER BY pr.updated_at DESC, pr.pr_id DESC
         LIMIT ?2`,
        todoId,
        limitPerTodo,
      );
    }
    if (rows.length > 0) {
      result[todoId] = rows.map(row => {
        const rec = rowToPrRecord(row);
        const viewer = params.viewerScope ?? rec.scopeRoot;
        return {
          prId: rec.prId,
          scopeRoot: rec.scopeRoot,
          number: rec.number,
          shortRef: formatRelativeShortRef({
            viewerScope: viewer,
            targetScope: rec.scopeRoot,
            targetLabel: rec.scopeLabel,
            number: rec.number,
            symbol: '!',
          }),
          revision: rec.revision,
          title: rec.title,
          kind: rec.kind,
          state: rec.state,
          latestVerdict: rec.latestVerdict,
          deliveryDigest: rec.deliveryDigest,
          summary: rec.summary,
          updatedAt: rec.updatedAt,
        };
      });
    }
  }

  return result;
}
