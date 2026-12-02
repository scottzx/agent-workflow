/** Pure status classification, task-tree ordering, and lineage helpers for A2A subagent UI. */

const ACTIVE_STATUSES = new Set(['working', 'submitted', 'not_started', 'resuming']);
const PENDING_STATUSES = new Set(['awaiting_human', 'changes_requested']);
const FAILED_STATUSES = new Set(['failed', 'rejected', 'tool_blocked', 'unwatched', 'unknown', 'auth_required', 'input_required']);

/** Classify a workbench task summary into a compact visual status bucket. */
export function classifyTaskStatus(task) {
  if (!task || typeof task !== 'object') return 'idle';
  if (task.pendingReviewId || task.pendingProcessRequestId || task.pendingHandoffId || PENDING_STATUSES.has(task.displayStatus)) {
    return 'pending';
  }
  if (ACTIVE_STATUSES.has(task.displayStatus) || ACTIVE_STATUSES.has(task.executionStatus)) {
    return 'working';
  }
  if (task.displayStatus === 'completed' || task.executionStatus === 'completed') {
    return 'completed';
  }
  if (FAILED_STATUSES.has(task.displayStatus) || FAILED_STATUSES.has(task.executionStatus)) {
    return 'failed';
  }
  return 'idle';
}

/** Order tasks with pending/working first, then newest updatedAt; indent nested children under their parent. */
export function orderOriginTasks(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byId = new Map(items.map(item => [item.jobId, item]));
  const rank = item => {
    const kind = classifyTaskStatus(item);
    return kind === 'pending' ? 0 : kind === 'working' ? 1 : 2;
  };
  const compare = (a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
  };
  const childrenByParent = new Map();
  const roots = [];
  for (const item of items) {
    const parentId = item.parentJobRef?.jobId;
    if (parentId && parentId !== item.jobId && byId.has(parentId)) {
      let kids = childrenByParent.get(parentId);
      if (!kids) childrenByParent.set(parentId, kids = []);
      kids.push(item);
    } else {
      roots.push(item);
    }
  }
  roots.sort(compare);
  const rows = [];
  const visited = new Set();
  const walk = (item, depth) => {
    if (visited.has(item.jobId)) return;
    visited.add(item.jobId);
    rows.push({ task: item, depth });
    const kids = childrenByParent.get(item.jobId);
    if (!kids) return;
    kids.sort(compare);
    for (const kid of kids) walk(kid, Math.min(depth + 1, 3));
  };
  for (const root of roots) walk(root, 0);
  for (const item of items) if (!visited.has(item.jobId)) walk(item, 0);
  return rows;
}

/**
 * Resolve ancestor session IDs from outermost root to direct parent for breadcrumb navigation.
 * Guards against cycles and bounds depth.
 *
 * @param {string} sessionId
 * @param {Map<string, string>} parentBySessionId
 * @param {number} [maxDepth]
 * @returns {string[]}
 */
export function resolveAncestorChain(sessionId, parentBySessionId, maxDepth = 6) {
  if (typeof sessionId !== 'string' || !sessionId || !(parentBySessionId instanceof Map)) return [];
  const chain = [];
  const visited = new Set([sessionId]);
  let current = sessionId;
  for (let i = 0; i < maxDepth; i += 1) {
    const parent = parentBySessionId.get(current);
    if (typeof parent !== 'string' || !parent || visited.has(parent)) break;
    visited.add(parent);
    chain.unshift(parent);
    current = parent;
  }
  return chain;
}
