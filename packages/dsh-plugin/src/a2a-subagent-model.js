/** Pure status classification, task-tree ordering, and lineage helpers for A2A subagent UI. */

const ACTIVE_STATUSES = new Set(['working', 'submitted', 'not_started', 'resuming']);
const RUNNING_STATUSES = new Set(['working', 'resuming']);
const WAITING_STATUSES = new Set(['submitted', 'not_started']);
const PENDING_STATUSES = new Set(['awaiting_human', 'changes_requested']);
const FAILED_STATUSES = new Set(['failed', 'rejected', 'tool_blocked', 'unwatched', 'unknown', 'auth_required', 'input_required']);

/** Continuation round number for a task row, or 0 when only the initial round exists. */
export function attemptRoundOf(task) {
  const count = Number(task?.attemptCount);
  if (!Number.isFinite(count)) return 0;
  const round = Math.floor(count);
  return round > 1 ? round : 0;
}

/**
 * Timestamp anchor for an active task row. A `continue` round restarts the timer at that attempt's
 * own start; every other attempt keeps the historical createdAt → updatedAt fallback.
 */
export function activeTaskTimeAnchor(task) {
  if (task?.currentAttemptOperation === 'continue'
    && typeof task.currentAttemptStartedAt === 'string' && task.currentAttemptStartedAt) {
    return task.currentAttemptStartedAt;
  }
  return task?.createdAt ?? task?.updatedAt;
}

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

/**
 * Map a workbench task summary onto DSH 0.3 Session Panel's exact 7-state activity vocabulary
 * (`running` | `attention` | `waiting` | `done` | `failed` | `canceled` | `inactive`).
 */
export function mapTaskToPanelStatus(task) {
  if (!task || typeof task !== 'object') return 'inactive';
  if (task.pendingReviewId || task.pendingProcessRequestId || task.pendingHandoffId || PENDING_STATUSES.has(task.displayStatus)) {
    return 'attention';
  }
  if (RUNNING_STATUSES.has(task.displayStatus) || RUNNING_STATUSES.has(task.executionStatus)) {
    return 'running';
  }
  if (WAITING_STATUSES.has(task.displayStatus) || WAITING_STATUSES.has(task.executionStatus)) {
    // A continued round is already dispatched work from the caller's perspective: both `not_started`
    // (prepared before host admission) and `submitted` keep the original row spinning like running,
    // instead of looking queued behind some future trigger. Non-continue waiting tasks keep `waiting`.
    if (task.currentAttemptOperation === 'continue'
      && (task.executionStatus === 'not_started' || task.executionStatus === 'submitted'
        || task.displayStatus === 'not_started' || task.displayStatus === 'submitted')) return 'running';
    return 'waiting';
  }
  if (task.displayStatus === 'completed' || task.executionStatus === 'completed') {
    return 'done';
  }
  if (FAILED_STATUSES.has(task.displayStatus) || FAILED_STATUSES.has(task.executionStatus)) {
    return 'failed';
  }
  if (task.displayStatus === 'canceled' || task.executionStatus === 'canceled') {
    return 'canceled';
  }
  return 'inactive';
}

/**
 * Collect all A2A tasks reachable from `rootSessionId`, flattening nested child jobs
 * (via `parentJobRef.jobId` or child `originSessionId === parent.backendSessionId`)
 * with ancestor title breadcrumbs, mirroring DSH 0.3 native `subagentActivities`.
 *
 * @param {readonly any[]} tasks
 * @param {string} rootSessionId
 * @returns {{ task: any; ancestors: string[] }[]}
 */
export function collectReachableOriginTasks(tasks, rootSessionId) {
  if (!Array.isArray(tasks) || tasks.length === 0 || typeof rootSessionId !== 'string' || !rootSessionId) {
    return [];
  }
  const byJobId = new Map();
  const byOrigin = new Map();
  const childrenByParentJob = new Map();
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || typeof task.jobId !== 'string' || !task.jobId) continue;
    byJobId.set(task.jobId, task);
    if (typeof task.originSessionId === 'string' && task.originSessionId) {
      let bucket = byOrigin.get(task.originSessionId);
      if (!bucket) byOrigin.set(task.originSessionId, bucket = []);
      bucket.push(task);
    }
    const parentJobId = task.parentJobRef?.jobId;
    if (typeof parentJobId === 'string' && parentJobId && parentJobId !== task.jobId) {
      let kids = childrenByParentJob.get(parentJobId);
      if (!kids) childrenByParentJob.set(parentJobId, kids = []);
      kids.push(task);
    }
  }

  const results = [];
  const visitedJobs = new Set();
  const visitedSessions = new Set([rootSessionId]);

  const visitTask = (task, ancestors) => {
    if (!task || visitedJobs.has(task.jobId)) return;
    visitedJobs.add(task.jobId);
    results.push({ task, ancestors });

    const label = task.title || task.jobId;
    const nextAncestors = [...ancestors, label];

    for (const childJob of childrenByParentJob.get(task.jobId) ?? []) {
      visitTask(childJob, nextAncestors);
    }
    const childSessionId = task.backendSessionId;
    if (typeof childSessionId === 'string' && childSessionId && !visitedSessions.has(childSessionId)) {
      visitedSessions.add(childSessionId);
      visitSession(childSessionId, nextAncestors);
    }
  };

  const visitSession = (sessionId, ancestors) => {
    const direct = byOrigin.get(sessionId) ?? [];
    const directIds = new Set(direct.map(item => item.jobId));
    for (const task of direct) {
      const parentJobId = task.parentJobRef?.jobId;
      // Defer nested jobs whose parent lives in the same origin session so they carry the parent breadcrumb.
      if (parentJobId && parentJobId !== task.jobId && directIds.has(parentJobId)) continue;
      visitTask(task, ancestors);
    }
    // Guard against cyclic `parentJobRef` references within the same session.
    for (const task of direct) {
      if (!visitedJobs.has(task.jobId)) visitTask(task, ancestors);
    }
  };

  visitSession(rootSessionId, []);
  return results;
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
