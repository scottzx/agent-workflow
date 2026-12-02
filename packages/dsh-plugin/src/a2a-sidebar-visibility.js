/**
 * Client-side shared A2A task store and reversible sidebar visibility controller.
 *
 * Isolates the sidebar hiding mechanism into a thin, reversible wrapper around `ctx.sessions.list`
 * so A2A execution stays on ordinary DSH sessions (`sessionController`) without modifying
 * server-side `SessionHeader.origin` or DSH host code.
 *
 * Aggregates known A2A child sessions from BOTH `/workbench/ui/api/dsh/sessions` (in-process A2A
 * host) AND `/workbench/ui/api/tasks?limit=200` (`items[].backendSessionId`), so DSH Desktop
 * sharing `~/.dsh` with a separate `dsh web` A2A host (e.g. `:3466`) still recognizes, hides,
 * locally opens, and breadcrumbs every A2A child session.
 */
import { classifyTaskStatus } from './a2a-subagent-model.js';

export const HIDE_A2A_STORAGE_KEY = '1agents.dsh.hideA2ASessions';

const ACTIVE_POLL_MS = 6_000;
const IDLE_POLL_MS = 15_000;

function readInitialEnabled(storage) {
  try {
    const raw = storage?.getItem?.(HIDE_A2A_STORAGE_KEY);
    if (raw === 'false' || raw === '0') return false;
    if (raw === 'true' || raw === '1') return true;
  } catch { /* Storage can be unavailable in private or sandboxed contexts. */ }
  return true;
}

function writeEnabled(storage, enabled) {
  try {
    storage?.setItem?.(HIDE_A2A_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch { /* Ignore storage quota or sandbox errors. */ }
}

function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function sameMap(left, right) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

function tasksSignature(tasks) {
  return tasks.map(task => [
    task.jobId ?? '',
    task.originSessionId ?? '',
    task.backendSessionId ?? '',
    task.backendTaskId ?? '',
    task.parentJobRef?.jobId ?? '',
    task.execution?.roleId ?? '',
    task.execution?.targetName ?? '',
    task.execution?.serviceInfo?.connectionAlias ?? '',
    task.title ?? '',
    task.displayStatus ?? '',
    task.executionStatus ?? '',
    task.pendingReviewId ?? '',
    task.pendingProcessRequestId ?? '',
    task.pendingHandoffId ?? '',
    task.updatedAt ?? '',
  ].join('\u001f')).join('\u001e');
}

function parseTimestamp(iso) {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Create a shared A2A task/lineage store and reversible sidebar visibility controller
 * bound to a DSH client context.
 *
 * When `enabled` is true, known local A2A child sessions present in `ctx.sessions.list`
 * are projected with `origin: 'subagent'` (and `parentId` when known) solely in the
 * browser's snapshot, so DSH's workspace tree hides them cleanly (along with group counts
 * and search) while keeping the underlying session ordinary.
 *
 * @param {any} ctx - DSH client plugin context.
 * @param {{ fetchImpl?: typeof fetch; storage?: Storage; pollMs?: number }} [options]
 */
export function createA2ASidebarVisibility(ctx, options = {}) {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const storage = options.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const fixedPollMs = options.pollMs;

  let enabled = readInitialEnabled(storage);
  let dshSessionIds = new Set();
  let dshRunningIds = new Set();
  let sessionIds = new Set();
  let runningSessionIds = new Set();
  let tasks = [];
  let lastTasksSig = '';
  let notedParents = new Map();
  let parentBySessionId = new Map();
  let taskBySessionId = new Map();
  let available = false;
  let loading = false;
  let disposed = false;
  let version = 0;
  let pollTimer;
  let pollController;
  let pollIntervalMs = 0;
  let refreshSeq = 0;
  let active = false;

  const uiListeners = new Set();
  /** Map from subscriber listener -> underlying store unsubscribe fn for complete HMR teardown. */
  const listListeners = new Map();

  let patchedList;
  let origGetSnapshot;
  let origSubscribe;
  let origRawUnsub;
  let hadOwnGetSnapshot = false;
  let hadOwnSubscribe = false;
  let supported = false;
  let cachedRaw;
  let cachedVersion = -1;
  let cachedResult;
  let lastHiddenCount = 0;

  const readRawSnapshot = () => {
    if (origGetSnapshot && patchedList) {
      try { return origGetSnapshot.call(patchedList); } catch { return undefined; }
    }
    try { return ctx?.sessions?.list?.getSnapshot?.(); } catch { return undefined; }
  };

  const computeSnapshot = raw => {
    if (!raw || typeof raw !== 'object' || !raw.byId || typeof raw.byId !== 'object') {
      lastHiddenCount = 0;
      return raw;
    }
    if (cachedRaw === raw && cachedVersion === version && cachedResult !== undefined) {
      return cachedResult;
    }
    let hiddenCount = 0;
    let nextById;
    if (active && enabled && sessionIds.size > 0) {
      for (const id of sessionIds) {
        const entry = raw.byId[id];
        if (!entry || entry.origin === 'subagent') continue;
        hiddenCount += 1;
        if (!nextById) nextById = { ...raw.byId };
        const parentId = parentBySessionId.get(id);
        nextById[id] = {
          ...entry,
          origin: 'subagent',
          ...(parentId && !entry.parentId ? { parentId } : {}),
        };
      }
    }
    lastHiddenCount = hiddenCount;
    cachedRaw = raw;
    cachedVersion = version;
    cachedResult = nextById ? { ...raw, byId: nextById } : raw;
    return cachedResult;
  };

  const nudgeHostStore = () => {
    const refreshProjections = ctx?.sessions?.refreshProjections;
    if (typeof refreshProjections !== 'function') return;
    const raw = readRawSnapshot();
    const byId = raw?.byId;
    if (!byId || typeof byId !== 'object') return;
    // Nudge one relevant existing session so any pre-existing `origSubscribe` listener
    // (such as WorkspaceBrowser mounted before plugin apply) re-reads our patched snapshot.
    let targetId;
    for (const id of sessionIds) {
      if (byId[id]) { targetId = id; break; }
    }
    if (!targetId && Array.isArray(raw.ids)) {
      targetId = raw.ids.find(id => Boolean(byId[id]));
    }
    if (!targetId) return;
    try {
      void Promise.resolve(refreshProjections.call(ctx.sessions, targetId)).catch(() => {});
    } catch { /* Best-effort store nudge must never break visibility updates. */ }
  };

  const emitUi = () => {
    const snap = getSnapshot();
    for (const listener of [...uiListeners]) {
      try { listener(snap); } catch { /* Listener failure must not break other subscribers. */ }
    }
  };

  const notifyAll = (shouldNudge = false) => {
    version += 1;
    // Recompute hiddenCount immediately when list is readable so UI badges stay fresh.
    if (origGetSnapshot && patchedList) {
      try { computeSnapshot(origGetSnapshot.call(patchedList)); } catch { /* Ignore detached store reads. */ }
    }
    for (const listener of [...listListeners.keys()]) {
      try { listener(); } catch { /* Listener failure must not break other subscribers. */ }
    }
    if (shouldNudge) nudgeHostStore();
    emitUi();
  };

  const rebuildDerivedSets = () => {
    const nextSessionIds = new Set(dshSessionIds);
    const nextRunningIds = new Set(dshRunningIds);
    const nextParents = new Map(notedParents);
    const nextTasksBySession = new Map();
    const bestTsBySession = new Map();

    for (const item of tasks) {
      const childId = typeof item?.backendSessionId === 'string' ? item.backendSessionId.trim() : '';
      if (!childId) continue;
      nextSessionIds.add(childId);
      if (classifyTaskStatus(item) === 'working') {
        nextRunningIds.add(childId);
      }
      const ts = parseTimestamp(item.updatedAt);
      const prevTs = bestTsBySession.get(childId);
      if (prevTs === undefined || ts >= prevTs) {
        bestTsBySession.set(childId, ts);
        nextTasksBySession.set(childId, item);
        const originId = typeof item?.originSessionId === 'string' ? item.originSessionId.trim() : '';
        if (originId && originId !== childId) {
          nextParents.set(childId, originId);
        }
      }
    }

    const listChanged = !sameSet(nextSessionIds, sessionIds)
      || !sameSet(nextRunningIds, runningSessionIds)
      || !sameMap(nextParents, parentBySessionId);
    sessionIds = nextSessionIds;
    runningSessionIds = nextRunningIds;
    parentBySessionId = nextParents;
    taskBySessionId = nextTasksBySession;
    return listChanged;
  };

  const desiredPollMs = () => {
    if (fixedPollMs !== undefined) return fixedPollMs;
    const hasActive = tasks.some(task => {
      const kind = classifyTaskStatus(task);
      return kind === 'working' || kind === 'pending';
    }) || runningSessionIds.size > 0;
    return hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS;
  };

  const reschedulePoll = () => {
    if (!active || disposed) return;
    const nextMs = desiredPollMs();
    if (nextMs <= 0) {
      if (pollTimer !== undefined) { clearInterval(pollTimer); pollTimer = undefined; pollIntervalMs = 0; }
      return;
    }
    if (pollTimer !== undefined && pollIntervalMs === nextMs) return;
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollIntervalMs = nextMs;
    pollTimer = setInterval(() => { void refresh(); }, nextMs);
  };

  const installPatch = () => {
    if (patchedList) return;
    const list = ctx?.sessions?.list;
    if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') {
      supported = false;
      return;
    }
    const getDesc = Object.getOwnPropertyDescriptor(list, 'getSnapshot');
    const subDesc = Object.getOwnPropertyDescriptor(list, 'subscribe');
    if ((getDesc && !getDesc.writable && !getDesc.configurable) || (subDesc && !subDesc.writable && !subDesc.configurable)) {
      supported = false;
      return;
    }
    try {
      hadOwnGetSnapshot = Object.prototype.hasOwnProperty.call(list, 'getSnapshot');
      hadOwnSubscribe = Object.prototype.hasOwnProperty.call(list, 'subscribe');
      origGetSnapshot = list.getSnapshot;
      origSubscribe = list.subscribe;
      patchedList = list;
      list.getSnapshot = () => computeSnapshot(origGetSnapshot.call(list));
      list.subscribe = listener => {
        const unsub = origSubscribe.call(list, listener);
        listListeners.set(listener, typeof unsub === 'function' ? unsub : undefined);
        return () => {
          const savedUnsub = listListeners.get(listener);
          listListeners.delete(listener);
          if (typeof savedUnsub === 'function') savedUnsub();
        };
      };
      // Observe host session-list hydration so hiddenCount / localSessionCount badges update
      // as soon as DSH finishes loading `raw.byId` even if our poll finished earlier.
      const rawUnsub = origSubscribe.call(list, () => {
        if (disposed || !active) return;
        const prevHidden = lastHiddenCount;
        try { computeSnapshot(origGetSnapshot.call(list)); } catch { return; }
        if (lastHiddenCount !== prevHidden) emitUi();
      });
      origRawUnsub = typeof rawUnsub === 'function' ? rawUnsub : undefined;
      supported = true;
    } catch {
      if (typeof origRawUnsub === 'function') {
        try { origRawUnsub(); } catch { /* Ignore cleanup failure. */ }
      }
      origRawUnsub = undefined;
      origGetSnapshot = undefined;
      origSubscribe = undefined;
      hadOwnGetSnapshot = false;
      hadOwnSubscribe = false;
      patchedList = undefined;
      supported = false;
    }
  };

  const uninstallPatch = () => {
    if (!patchedList) return;
    if (typeof origRawUnsub === 'function') {
      try { origRawUnsub(); } catch { /* Ignore teardown unsubscribe errors. */ }
    }
    origRawUnsub = undefined;
    try {
      if (hadOwnGetSnapshot) patchedList.getSnapshot = origGetSnapshot;
      else delete patchedList.getSnapshot;
      if (hadOwnSubscribe) patchedList.subscribe = origSubscribe;
      else delete patchedList.subscribe;
    } catch { /* Ignore teardown restore errors on frozen objects. */ }
    const entries = [...listListeners.entries()];
    listListeners.clear();
    patchedList = undefined;
    origGetSnapshot = undefined;
    origSubscribe = undefined;
    hadOwnGetSnapshot = false;
    hadOwnSubscribe = false;
    supported = false;
    cachedRaw = undefined;
    cachedResult = undefined;
    lastHiddenCount = 0;
    for (const [listener, unsub] of entries) {
      try { if (typeof unsub === 'function') unsub(); } catch { /* Ignore teardown unsubscribe errors. */ }
      try { listener(); } catch { /* Ignore post-unmount listener errors. */ }
    }
  };

  const refresh = async () => {
    if (disposed || !active || !fetchImpl) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const seq = ++refreshSeq;
    pollController?.abort();
    const current = new AbortController();
    pollController = current;
    loading = true;
    emitUi();

    const safeJson = async url => {
      try {
        const response = await fetchImpl(url, { credentials: 'same-origin', signal: current.signal });
        if (!response || !response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    };

    try {
      const [sessionsBody, tasksBody] = await Promise.all([
        safeJson('/workbench/ui/api/dsh/sessions'),
        safeJson('/workbench/ui/api/tasks?limit=200'),
      ]);
      if (disposed || current.signal.aborted || seq !== refreshSeq) return;

      let changed = false;
      let listProjectionChanged = false;

      if (sessionsBody && typeof sessionsBody === 'object') {
        const nextAvailable = sessionsBody.available === true;
        const nextDshIds = new Set(
          Array.isArray(sessionsBody.sessionIds) ? sessionsBody.sessionIds.filter(id => typeof id === 'string' && id) : [],
        );
        const nextDshRunning = new Set(
          Array.isArray(sessionsBody.runningSessionIds) ? sessionsBody.runningSessionIds.filter(id => typeof id === 'string' && id) : [],
        );
        if (nextAvailable !== available || !sameSet(nextDshIds, dshSessionIds) || !sameSet(nextDshRunning, dshRunningIds)) {
          available = nextAvailable;
          dshSessionIds = nextDshIds;
          dshRunningIds = nextDshRunning;
          changed = true;
        }
      }

      if (tasksBody && Array.isArray(tasksBody.items)) {
        const nextTasks = tasksBody.items.filter(item => item && typeof item === 'object');
        const nextSig = tasksSignature(nextTasks);
        if (nextSig !== lastTasksSig) {
          tasks = nextTasks;
          lastTasksSig = nextSig;
          changed = true;
        }
      }

      if (changed) {
        listProjectionChanged = rebuildDerivedSets();
      }
      if (listProjectionChanged) {
        loading = false;
        notifyAll(true);
      }
      reschedulePoll();
    } catch {
      /* Network / abort failures leave current known set intact. */
    } finally {
      if (!disposed && seq === refreshSeq && loading) {
        loading = false;
        emitUi();
      }
    }
  };

  const onVisible = () => {
    if (typeof document === 'undefined' || !document.hidden) void refresh();
  };

  const start = () => {
    if (disposed || active) return;
    active = true;
    installPatch();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible);
    }
    void refresh();
    reschedulePoll();
    notifyAll(true);
  };

  const stop = () => {
    if (!active) return;
    active = false;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      pollIntervalMs = 0;
    }
    pollController?.abort();
    pollController = undefined;
    loading = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisible);
    }
    notifyAll(true);
  };

  const setEnabled = next => {
    const flag = Boolean(next);
    if (flag === enabled) return;
    enabled = flag;
    writeEnabled(storage, enabled);
    notifyAll(true);
  };

  const toggle = () => {
    setEnabled(!enabled);
  };

  const noteLocalSession = (sessionId, originSessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    let changed = false;
    if (!dshSessionIds.has(sessionId)) {
      dshSessionIds = new Set(dshSessionIds);
      dshSessionIds.add(sessionId);
      changed = true;
    }
    if (!sessionIds.has(sessionId)) {
      sessionIds = new Set(sessionIds);
      sessionIds.add(sessionId);
      changed = true;
    }
    if (typeof originSessionId === 'string' && originSessionId && originSessionId !== sessionId) {
      if (notedParents.get(sessionId) !== originSessionId) {
        notedParents = new Map(notedParents);
        notedParents.set(sessionId, originSessionId);
      }
      if (parentBySessionId.get(sessionId) !== originSessionId) {
        parentBySessionId = new Map(parentBySessionId);
        parentBySessionId.set(sessionId, originSessionId);
        changed = true;
      }
    }
    if (changed) notifyAll(true);
  };

  /**
   * True when `sessionId` can be opened directly in this DSH window (either registered on the
   * in-process A2A host OR present in this DSH workspace's shared session list, e.g. from `:3466`).
   */
  const isLocalSession = sessionId => {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (dshSessionIds.has(sessionId)) return true;
    const raw = readRawSnapshot();
    return Boolean(raw?.byId && raw.byId[sessionId]);
  };

  const getSessionTitle = sessionId => {
    if (typeof sessionId !== 'string' || !sessionId) return '';
    const raw = readRawSnapshot();
    const summary = raw?.byId?.[sessionId];
    const displayTitle = summary?.displayTitle;
    if (typeof displayTitle === 'string' && displayTitle.trim()) return displayTitle.trim();
    const rawTitle = summary?.title;
    if (typeof rawTitle === 'string' && rawTitle.trim()) return rawTitle.trim();
    const taskTitle = taskBySessionId.get(sessionId)?.title;
    if (typeof taskTitle === 'string' && taskTitle.trim()) return taskTitle.trim();
    return sessionId;
  };

  const getSnapshot = () => {
    const raw = readRawSnapshot();
    let hiddenCount = lastHiddenCount;
    let localSessionCount = 0;
    if (raw && raw.byId && typeof raw.byId === 'object') {
      for (const id of sessionIds) {
        const entry = raw.byId[id];
        if (entry && entry.origin !== 'subagent') localSessionCount += 1;
      }
      if (supported && origGetSnapshot && patchedList) {
        try {
          computeSnapshot(raw);
          hiddenCount = lastHiddenCount;
        } catch { /* Ignore detached store reads. */ }
      } else {
        hiddenCount = enabled ? localSessionCount : 0;
      }
    } else if (enabled) {
      hiddenCount = sessionIds.size;
      localSessionCount = sessionIds.size;
    } else {
      hiddenCount = 0;
      localSessionCount = sessionIds.size;
    }
    return {
      enabled,
      supported,
      available,
      active,
      loading,
      hiddenCount,
      localSessionCount,
      totalCount: sessionIds.size,
      sessionIds,
      dshSessionIds,
      runningSessionIds,
      tasks,
      parentBySessionId,
      taskBySessionId,
    };
  };

  const subscribe = listener => {
    uiListeners.add(listener);
    return () => { uiListeners.delete(listener); };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    stop();
    uninstallPatch();
    uiListeners.clear();
  };

  // Install the pass-through subscribe wrapper immediately during plugin apply so
  // React sidebar subscribers mounted before the async workbench probe resolves are captured.
  installPatch();

  return {
    start,
    stop,
    dispose,
    refresh,
    setEnabled,
    toggle,
    noteLocalSession,
    isLocalSession,
    getSessionTitle,
    getSnapshot,
    subscribe,
  };
}
