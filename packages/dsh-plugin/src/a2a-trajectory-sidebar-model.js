/**
 * Pure, DOM-free view-model for DSH's right-sidebar "A2A Trajectory" panel.
 *
 * Division of labor:
 *   - DSH official Timeline displays THIS session's own internal steps/notes.
 *   - This panel displays THIS session's multi-session A2A orchestration: dispatched child
 *     sessions & causal trajectory (`/workbench/telemetry/sessions/:id/timeline` + live tasks),
 *     cross-session Async Todo waves (`/workbench/todos?originSessionId=:id`), attention queue,
 *     and recent milestones with `1h / 24h / all` filtering.
 */
import { classifyTaskStatus, collectReachableOriginTasks } from './a2a-subagent-model.js';

export const PROGRESS_SEGMENT_ORDER = ['completed', 'in_progress', 'attention', 'failed', 'pending'];
export const TRAJECTORY_MILESTONE_WINDOWS = ['1h', '24h', 'all'];

export function emptyBuckets() {
  return { completed: 0, in_progress: 0, attention: 0, failed: 0, pending: 0, superseded: 0 };
}

/** Match backend `classifyWorkbenchTodoBucket` 1:1. */
export function classifyTodoProgressBucket(row) {
  if (!row || typeof row !== 'object') return 'pending';
  if (row.lifecycle === 'terminal') {
    if (row.terminalReason === 'superseded') return 'superseded';
    if (row.terminalReason === 'failed' || row.terminalReason === 'canceled') return 'failed';
    return 'completed';
  }
  if (
    row.lifecycle === 'blocked_human'
    || row.readiness === 'human'
    || row.readiness === 'waiting_input'
    || row.readiness === 'awaiting_acceptance'
  ) {
    return 'attention';
  }
  if (row.readiness === 'in_progress') return 'in_progress';
  return 'pending';
}

/** Map a workbench A2A task summary onto the same 5-bucket visual vocabulary. */
export function classifyTaskProgressBucket(task) {
  const status = classifyTaskStatus(task);
  if (status === 'completed') return 'completed';
  if (status === 'working') return 'in_progress';
  if (status === 'pending') return 'attention';
  if (status === 'failed') return 'failed';
  return 'pending';
}

export function computeProgressSegments(buckets) {
  const b = { ...emptyBuckets(), ...(buckets || {}) };
  const effectiveTotal = b.completed + b.in_progress + b.attention + b.failed + b.pending;
  const completionPercent = effectiveTotal > 0 ? Math.round((b.completed / effectiveTotal) * 100) : 0;
  const segments = PROGRESS_SEGMENT_ORDER.map(bucket => ({
    bucket,
    count: b[bucket],
    percent: effectiveTotal > 0 ? (b[bucket] / effectiveTotal) * 100 : 0,
  }));
  return { effectiveTotal, completionPercent, superseded: b.superseded, segments };
}

/** Filter milestones by `'1h' | '24h' | 'all'` window. */
export function filterMilestonesByWindow(milestones, windowKey, nowMs = Date.now()) {
  const list = Array.isArray(milestones) ? milestones : [];
  if (windowKey === 'all') return [...list];
  const maxAgeMs = windowKey === '1h' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const cutoff = nowMs - maxAgeMs;
  return list.filter(item => {
    const parsed = Date.parse(item?.at ?? '');
    return Number.isFinite(parsed) && parsed >= cutoff;
  });
}

function explicitWaveLabel(row) {
  if (typeof row?.waveId === 'string' && row.waveId.trim()) return row.waveId.trim();
  if (typeof row?.waveKey === 'string' && row.waveKey.startsWith('wave:')) {
    const raw = row.waveKey.slice('wave:'.length).trim();
    if (raw) return raw;
  }
  return undefined;
}

function computeLayerDepths(rows) {
  const byId = new Map(rows.map(row => [row.todoId, row]));
  const indegree = new Map();
  const children = new Map();
  for (const row of rows) {
    indegree.set(row.todoId, 0);
    children.set(row.todoId, []);
  }
  for (const row of rows) {
    let count = 0;
    for (const dep of Array.isArray(row.dependsOn) ? row.dependsOn : []) {
      if (!byId.has(dep) || dep === row.todoId) continue;
      count += 1;
      children.get(dep).push(row.todoId);
    }
    indegree.set(row.todoId, count);
  }
  const depth = new Map();
  const queue = rows
    .filter(row => (indegree.get(row.todoId) ?? 0) === 0)
    .sort((a, b) => (a.order - b.order) || String(a.todoId).localeCompare(String(b.todoId)));
  for (const row of queue) depth.set(row.todoId, 0);
  while (queue.length) {
    const cur = queue.shift();
    const d = depth.get(cur.todoId) ?? 0;
    for (const childId of children.get(cur.todoId) ?? []) {
      depth.set(childId, Math.max(depth.get(childId) ?? 0, d + 1));
      const next = (indegree.get(childId) ?? 1) - 1;
      indegree.set(childId, next);
      if (next === 0) queue.push(byId.get(childId));
    }
  }
  const fallback = depth.size ? Math.max(...depth.values()) + 1 : 0;
  for (const row of rows) {
    if (!depth.has(row.todoId)) depth.set(row.todoId, fallback);
  }
  return depth;
}

function activeJobOf(row) {
  const jobs = Array.isArray(row?.jobs) ? row.jobs : [];
  return jobs.find(job => job?.active) ?? jobs[jobs.length - 1];
}

function isSharedQueueJob(job) {
  if (!job || !job.active) return false;
  if (job.isQueueJob === true) return true;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  return steps.filter(step => Boolean(step?.asyncTodoId)).length >= 2;
}

function waveStatusOf(buckets) {
  if (buckets.attention > 0) return 'attention';
  if (buckets.in_progress > 0) return 'active';
  if (buckets.failed > 0) return 'failed';
  const effective = buckets.completed + buckets.in_progress + buckets.attention + buckets.failed + buckets.pending;
  if (effective > 0 && buckets.completed === effective) return 'completed';
  if (effective === 0 && buckets.superseded > 0) return 'completed';
  return 'pending';
}

/** Build a compact single-session wave/queue tree from `/workbench/todos` items. */
export function buildSessionTodoWaves(items) {
  const rows = (Array.isArray(items) ? items : [])
    .slice()
    .sort((a, b) => ((a.order ?? 0) - (b.order ?? 0)) || String(a.todoId).localeCompare(String(b.todoId)));
  if (!rows.length) return [];
  const depths = computeLayerDepths(rows);
  const rawWaves = new Map();
  for (const row of rows) {
    const explicit = explicitWaveLabel(row);
    const depth = depths.get(row.todoId) ?? 0;
    const id = explicit !== undefined ? `wave:${explicit}` : `layer:${depth}`;
    const group = rawWaves.get(id) ?? {
      key: id,
      kind: explicit !== undefined ? 'wave' : 'layer',
      label: explicit !== undefined ? explicit : String(depth + 1),
      minDepth: depth,
      minOrder: row.order ?? 0,
      rows: [],
    };
    group.minDepth = Math.min(group.minDepth, depth);
    group.minOrder = Math.min(group.minOrder, row.order ?? 0);
    group.rows.push(row);
    rawWaves.set(id, group);
  }
  const sorted = [...rawWaves.values()].sort(
    (a, b) => (a.minDepth - b.minDepth) || (a.minOrder - b.minOrder) || a.key.localeCompare(b.key),
  );
  return sorted.map(spec => {
    const buckets = emptyBuckets();
    const queueMembers = new Map();
    for (const row of spec.rows) {
      buckets[classifyTodoProgressBucket(row)] += 1;
      const active = activeJobOf(row);
      if (isSharedQueueJob(active)) {
        const list = queueMembers.get(active.jobId) ?? [];
        list.push(row);
        queueMembers.set(active.jobId, list);
      }
    }
    const entries = [];
    const emitted = new Set();
    for (const row of spec.rows) {
      const active = activeJobOf(row);
      const shared = active && isSharedQueueJob(active) ? queueMembers.get(active.jobId) : undefined;
      if (active && shared && shared.length >= 2) {
        if (emitted.has(active.jobId)) continue;
        emitted.add(active.jobId);
        const stepByTodo = new Map();
        const stepIdx = new Map();
        (active.steps ?? []).forEach((s, i) => {
          if (s?.asyncTodoId) {
            stepByTodo.set(s.asyncTodoId, s);
            stepIdx.set(s.asyncTodoId, i);
          }
        });
        const ordered = shared.slice().sort((a, b) => {
          const sa = stepIdx.get(a.todoId);
          const sb = stepIdx.get(b.todoId);
          if (sa !== undefined && sb !== undefined && sa !== sb) return sa - sb;
          return ((a.order ?? 0) - (b.order ?? 0)) || String(a.todoId).localeCompare(String(b.todoId));
        });
        const qBuckets = emptyBuckets();
        const members = ordered.map(m => {
          const bucket = classifyTodoProgressBucket(m);
          qBuckets[bucket] += 1;
          return { todoId: m.todoId, row: m, bucket, step: stepByTodo.get(m.todoId) };
        });
        entries.push({
          kind: 'queue',
          key: `queue:${active.jobId}`,
          jobId: active.jobId,
          taskHref: active.taskHref || `#acp/tasks/${encodeURIComponent(active.jobId)}`,
          executionStatus: active.executionStatus,
          stepIndex: active.stepIndex,
          stepTotal: active.stepTotal,
          currentStepId: active.currentStepId,
          buckets: qBuckets,
          progress: computeProgressSegments(qBuckets),
          members,
        });
        continue;
      }
      entries.push({
        kind: 'todo',
        key: `todo:${row.todoId}`,
        row,
        bucket: classifyTodoProgressBucket(row),
        activeJob: active,
        steps: active?.steps ?? [],
      });
    }
    return {
      key: spec.key,
      kind: spec.kind,
      label: spec.label,
      buckets,
      progress: computeProgressSegments(buckets),
      status: waveStatusOf(buckets),
      entries,
    };
  });
}

/** Extract turn-anchored dispatch metadata from `/workbench/telemetry/sessions/:id/timeline`. */
function indexTimelineDispatches(timeline) {
  const turnByJobId = new Map();
  const crossMessages = [];
  const turns = Array.isArray(timeline?.turns) ? timeline.turns : [];
  for (const turn of turns) {
    const turnNumber = typeof turn?.turn === 'number' ? turn.turn
      : typeof turn?.turnIndex === 'number' ? turn.turnIndex : undefined;
    const dispatched = Array.isArray(turn?.dispatchedJobs) ? turn.dispatchedJobs
      : Array.isArray(turn?.jobs) ? turn.jobs : [];
    for (const job of dispatched) {
      const jobId = typeof job === 'string' ? job : job?.jobId;
      if (typeof jobId === 'string' && jobId && !turnByJobId.has(jobId)) {
        turnByJobId.set(jobId, {
          turnNumber,
          startedAt: turn?.startedAt ?? job?.startedAt,
          durationMs: job?.durationMs ?? turn?.durationMs,
          childSessionId: job?.childSessionId ?? job?.backendSessionId,
          traceId: job?.traceId,
        });
      }
    }
    const messages = Array.isArray(turn?.crossSessionMessages) ? turn.crossSessionMessages
      : Array.isArray(turn?.messages) ? turn.messages : [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      crossMessages.push({
        id: msg.messageId || `${turnNumber ?? 0}:${msg.toSessionId ?? msg.fromSessionId ?? ''}:${msg.recordedAt ?? ''}`,
        turnNumber,
        direction: msg.direction || (msg.toSessionId ? 'sent' : 'received'),
        peerSessionId: msg.peerSessionId || msg.toSessionId || msg.fromSessionId || '',
        summary: msg.summary || '',
        recordedAt: msg.recordedAt || msg.createdAt || turn?.startedAt || '',
      });
    }
  }
  return { turnByJobId, crossMessages };
}

function targetRoleOf(task) {
  return task?.roleName || task?.roleId || task?.targetLabel || task?.targetId || '';
}

/**
 * Merge live A2A tasks, coordinator session timeline turns and session Async Todos into one
 * coherent multi-session trajectory model for the DSH right sidebar.
 */
export function buildSessionTrajectoryModel({ sessionId, tasks = [], timeline = null, todoList = null, isLocalSession }) {
  const reachable = collectReachableOriginTasks(tasks, sessionId);
  const { turnByJobId, crossMessages } = indexTimelineDispatches(timeline);
  const todoItems = Array.isArray(todoList?.items) ? todoList.items : [];
  const todoSummary = todoList?.summary ?? null;
  const todoWaves = buildSessionTodoWaves(todoItems);

  // Build multi-session trajectory nodes from reachable tasks + timeline turn annotations.
  const trajectoryNodes = reachable.map(({ task, ancestors }) => {
    const anchor = turnByJobId.get(task.jobId);
    const bucket = classifyTaskProgressBucket(task);
    const backendSessionId = task.backendSessionId || anchor?.childSessionId || undefined;
    const isLocal = Boolean(backendSessionId && typeof isLocalSession === 'function' && isLocalSession(backendSessionId));
    const stepProgress = task.stepProgress;
    return {
      jobId: task.jobId,
      title: task.title || task.jobId,
      role: targetRoleOf(task),
      bucket,
      displayStatus: task.displayStatus || task.executionStatus || '',
      depth: ancestors.length,
      ancestors,
      turnNumber: anchor?.turnNumber,
      traceId: task.traceId || anchor?.traceId,
      backendSessionId,
      isLocal,
      remoteAlias: task.remoteHostAlias || task.hostAlias || '',
      stepIndex: stepProgress?.currentIndex,
      stepTotal: stepProgress?.total,
      progressSummary: typeof task.progressSummary === 'string' ? task.progressSummary.trim() : '',
      updatedAt: task.updatedAt || task.createdAt || '',
      createdAt: task.createdAt || '',
      taskHref: `#acp/tasks/${encodeURIComponent(task.jobId)}`,
      rawTask: task,
    };
  });

  // Sort trajectory: active/attention first or chronological by turn/createdAt? Keep causal chronological
  // (earliest turn/createdAt first) when turns exist, with depth preserved from DFS traversal!
  const taskBuckets = emptyBuckets();
  for (const node of trajectoryNodes) taskBuckets[node.bucket] += 1;

  // Use Todo buckets as headline progress when this session owns an Async Todo board; otherwise task buckets.
  const primaryBuckets = todoSummary && todoSummary.total > 0 ? todoSummary.buckets : taskBuckets;
  const progress = computeProgressSegments(primaryBuckets);

  // Merge attention items from both Todo summary and reachable tasks (deduped by jobId / todoId).
  const attentionItems = [];
  const seenAttentionJobs = new Set();
  for (const item of todoSummary?.attentionItems ?? []) {
    if (item.jobId) seenAttentionJobs.add(item.jobId);
    attentionItems.push({
      key: `todo:${item.todoId}`,
      title: item.title,
      bucket: classifyTodoProgressBucket(item),
      jobId: item.jobId,
      taskHref: item.taskHref,
      readiness: item.readiness,
      blockedReason: item.blockedReason,
      terminalReason: item.terminalReason,
      backendSessionId: trajectoryNodes.find(n => n.jobId === item.jobId)?.backendSessionId,
      isLocal: Boolean(trajectoryNodes.find(n => n.jobId === item.jobId)?.isLocal),
      rawTask: trajectoryNodes.find(n => n.jobId === item.jobId)?.rawTask,
    });
  }
  for (const node of trajectoryNodes) {
    if (node.bucket !== 'attention' && node.bucket !== 'failed') continue;
    if (seenAttentionJobs.has(node.jobId)) continue;
    seenAttentionJobs.add(node.jobId);
    attentionItems.push({
      key: `task:${node.jobId}`,
      title: node.title,
      bucket: node.bucket,
      jobId: node.jobId,
      taskHref: node.taskHref,
      readiness: node.bucket === 'attention' ? 'human' : 'done',
      terminalReason: node.bucket === 'failed' ? 'failed' : undefined,
      backendSessionId: node.backendSessionId,
      isLocal: node.isLocal,
      rawTask: node.rawTask,
    });
  }

  // Merge milestones: prefer gateway todo milestones, and append terminal task milestones not already covered.
  const milestones = [...(todoSummary?.milestones ?? [])];
  const coveredJobs = new Set(milestones.map(m => m.taskHref).filter(Boolean));
  for (const node of trajectoryNodes) {
    if ((node.bucket === 'completed' || node.bucket === 'failed') && node.updatedAt && !coveredJobs.has(node.taskHref)) {
      milestones.push({
        id: `task-milestone:${node.jobId}:${node.bucket}`,
        kind: node.bucket === 'completed' ? 'todo_accepted' : 'todo_failed',
        at: node.updatedAt,
        originSessionId: sessionId,
        title: node.title,
        taskHref: node.taskHref,
      });
    }
  }
  milestones.sort((a, b) => (b.at < a.at ? -1 : b.at > a.at ? 1 : 0) || String(a.id).localeCompare(String(b.id)));

  const counts = {
    todoTotal: todoSummary?.total ?? todoItems.length,
    taskTotal: trajectoryNodes.length,
    runningTasks: taskBuckets.in_progress,
    attentionCount: attentionItems.length,
    completedCount: primaryBuckets.completed,
    effectiveTotal: progress.effectiveTotal,
    completionPercent: progress.completionPercent,
    supersededCount: primaryBuckets.superseded,
    crossMessageCount: crossMessages.length,
  };

  return {
    sessionId,
    trajectoryNodes,
    crossMessages,
    todoWaves,
    progress,
    buckets: primaryBuckets,
    attentionItems: attentionItems.slice(0, 6),
    milestones,
    watchdog: todoSummary?.watchdog ?? { nudgedOrigins: 0, totalNudgesInEpoch: 0, circuitOpenOrigins: [] },
    counts,
    hasActivity: counts.todoTotal > 0 || counts.taskTotal > 0 || counts.crossMessageCount > 0,
  };
}

/** Concise bilingual headline for the right-sidebar trajectory summary card. */
export function formatTrajectoryHeadline(model, lang = 'zh') {
  const zh = lang !== 'en';
  const { counts, buckets } = model;
  if (!model.hasActivity) {
    return zh ? '本会话尚未对外调度 A2A 任务' : 'No A2A multi-session activity yet';
  }
  const parts = [];
  if (counts.taskTotal > 0) {
    parts.push(zh ? `已调度 ${counts.taskTotal} 个子任务` : `${counts.taskTotal} dispatched`);
  }
  if (counts.effectiveTotal > 0) {
    parts.push(zh
      ? `完成 ${counts.completedCount}/${counts.effectiveTotal} (${counts.completionPercent}%)`
      : `${counts.completedCount}/${counts.effectiveTotal} done (${counts.completionPercent}%)`);
  }
  if (counts.attentionCount > 0) {
    parts.push(zh ? `${counts.attentionCount} 项待关注` : `${counts.attentionCount} need attention`);
  } else if (buckets.in_progress > 0) {
    parts.push(zh ? `${buckets.in_progress} 项运行中` : `${buckets.in_progress} running`);
  }
  return parts.join(' · ');
}
