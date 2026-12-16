/**
 * Client-side shared A2A task store and reversible sidebar visibility controller.
 *
 * Isolates the sidebar hiding mechanism into a thin, reversible browser-side projection on
 * `ctx.sessions.list` so A2A execution stays on ordinary DSH sessions (`sessionController`)
 * without modifying server-side `SessionHeader.origin` or DSH host code.
 *
 * When DSH's `createSnapshotStore` exposes `.update` / `.set` (real DSH 0.2.2-rc.5+), we sync
 * the immutable projection through the store itself (tracking original fields in `markedByUs`
 * for 100% clean restore on toggle-off / dispose) so even core plugins like
 * `dsh-client-ui-workspace` that subscribed BEFORE our plugin loaded re-render immediately.
 * When `.update` / `.set` are absent, falls back cleanly to wrapping `getSnapshot` / `subscribe`.
 */
import { classifyTaskStatus } from './a2a-subagent-model.js';

export const HIDE_A2A_STORAGE_KEY = '1agents.dsh.hideA2ASessions';

const ACTIVE_POLL_MS = 6_000;
const IDLE_POLL_MS = 15_000;
const TASKS_PAGE_SIZE = 200;
const MAX_TASKS_PAGES = 5;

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

function hasExecutedTask(task) {
  if (!task || typeof task !== 'object') return false;
  if (classifyTaskStatus(task) !== 'idle') return true;
  const status = String(task.displayStatus ?? task.executionStatus ?? '').toLowerCase();
  return status === 'canceled';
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
  let executedSessionIds = new Set();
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
  let syncingStore = false;

  const uiListeners = new Set();
  /** Map from subscriber listener -> underlying store unsubscribe fn for complete HMR teardown. */
  const listListeners = new Map();
  /** Original metadata for sessions whose in-memory store entry we projected, for exact restore. */
  const markedByUs = new Map();

  let patchedList;
  let origGetSnapshot;
  let origSubscribe;
  let origUpdate;
  let origSet;
  let origRawUnsub;
  let hadOwnGetSnapshot = false;
  let hadOwnSubscribe = false;
  let supported = false;
  let directStoreSync = false;
  let cachedRaw;
  let cachedVersion = -1;
  let cachedResult;
  let lastHiddenCount = 0;

  const readStoreSnapshot = () => {
    if (origGetSnapshot && patchedList) {
      try { return origGetSnapshot.call(patchedList); } catch { return undefined; }
    }
    try { return ctx?.sessions?.list?.getSnapshot?.(); } catch { return undefined; }
  };

  /**
   * Build the next immutable `SessionListState` for direct store sync (`origUpdate` / `origSet`).
   * Only touches ordinary sessions in `sessionIds` (never overwrites real native subagents),
   * and restores every entry in `markedByUs` when hiding is turned off or disposed.
   */
  const applyProjectionToState = state => {
    if (!state || typeof state !== 'object' || !state.byId || typeof state.byId !== 'object') {
      return { state, changed: false, hiddenCount: 0 };
    }
    const byId = state.byId;
    let nextById;
    let hiddenCount = 0;

    if (active && enabled && sessionIds.size > 0) {
      for (const [id, orig] of [...markedByUs.entries()]) {
        if (sessionIds.has(id)) continue;
        markedByUs.delete(id);
        const entry = byId[id];
        if (!entry) continue;
        if (!nextById) nextById = { ...byId };
        const restored = { ...entry };
        if (orig.hadOrigin) restored.origin = orig.origin; else delete restored.origin;
        if (orig.hadParentId) restored.parentId = orig.parentId; else delete restored.parentId;
        if (orig.hadBlank) restored.blank = orig.blank; else delete restored.blank;
        nextById[id] = restored;
      }
      for (const id of sessionIds) {
        const entry = byId[id];
        if (!entry) continue;
        const alreadyMarked = markedByUs.has(id);
        if (!alreadyMarked && entry.origin === 'subagent') continue;
        if (!alreadyMarked) {
          markedByUs.set(id, {
            hadOrigin: Object.prototype.hasOwnProperty.call(entry, 'origin'),
            origin: entry.origin,
            hadParentId: Object.prototype.hasOwnProperty.call(entry, 'parentId'),
            parentId: entry.parentId,
            hadBlank: Object.prototype.hasOwnProperty.call(entry, 'blank'),
            blank: entry.blank,
          });
        }
        hiddenCount += 1;
        const orig = markedByUs.get(id);
        const desiredParent = orig?.hadParentId && orig.parentId
          ? orig.parentId
          : parentBySessionId.get(id);
        const needsOrigin = entry.origin !== 'subagent';
        const needsParent = Boolean(desiredParent && entry.parentId !== desiredParent);
        const clearStaleBlank = entry.blank === true && hasExecutedTask(taskBySessionId.get(id));
        if (needsOrigin || needsParent || clearStaleBlank) {
          if (!nextById) nextById = { ...byId };
          nextById[id] = {
            ...entry,
            origin: 'subagent',
            ...(desiredParent ? { parentId: desiredParent } : {}),
            ...(clearStaleBlank ? { blank: false } : {}),
          };
        }
      }
    } else if (markedByUs.size > 0) {
      for (const [id, orig] of [...markedByUs.entries()]) {
        markedByUs.delete(id);
        const entry = byId[id];
        if (!entry) continue;
        if (!nextById) nextById = { ...byId };
        const restored = { ...entry };
        if (orig.hadOrigin) restored.origin = orig.origin; else delete restored.origin;
        if (orig.hadParentId) restored.parentId = orig.parentId; else delete restored.parentId;
        if (orig.hadBlank) restored.blank = orig.blank; else delete restored.blank;
        nextById[id] = restored;
      }
    }

    if (!nextById) return { state, changed: false, hiddenCount };
    return { state: { ...state, byId: nextById }, changed: true, hiddenCount };
  };

  /**
   * Synchronize projected `origin: 'subagent'` / `parentId` directly into DSH's in-memory
   * `createSnapshotStore`, synchronously waking every pre-existing subscriber (such as
   * `WorkspaceBrowser` mounted before this plugin applied).
   *
   * Prefers `origSet(nextState)` (real DSH `createSnapshotStore.set` = `i.setState(o, true)`),
   * which replaces the snapshot cleanly without immer `autoFreeze` side effects and avoids
   * DSH's `update(recipe)` contract (`produce(state, draft => { recipe(draft) })`) discarding
   * return values. If a store exposes only `update` (no `set`), mutates the immer `draft` in place.
   */
  const syncHostStore = () => {
    if (!directStoreSync || !patchedList || syncingStore) return false;
    syncingStore = true;
    let mutated = false;
    try {
      if (typeof origSet === 'function' && typeof origGetSnapshot === 'function') {
        const prev = origGetSnapshot.call(patchedList);
        const result = applyProjectionToState(prev);
        lastHiddenCount = result.hiddenCount;
        if (result.changed) {
          mutated = true;
          origSet.call(patchedList, result.state);
        }
      } else if (typeof origUpdate === 'function') {
        origUpdate.call(patchedList, draft => {
          const result = applyProjectionToState(draft);
          lastHiddenCount = result.hiddenCount;
          if (result.changed && draft && typeof draft === 'object') {
            mutated = true;
            draft.byId = result.state.byId;
          }
        });
      }
    } catch { /* Ignore detached store update errors. */ }
    finally {
      syncingStore = false;
    }
    return mutated;
  };

  /** Fallback derived snapshot projection when the store does not expose `.update` / `.set`. */
  const computeSnapshot = raw => {
    if (directStoreSync) return raw;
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
        const clearStaleBlank = entry.blank === true && hasExecutedTask(taskBySessionId.get(id));
        nextById[id] = {
          ...entry,
          origin: 'subagent',
          ...(parentId && !entry.parentId ? { parentId } : {}),
          ...(clearStaleBlank ? { blank: false } : {}),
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
    const raw = readStoreSnapshot();
    const byId = raw?.byId;
    if (!byId || typeof byId !== 'object') return;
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
    if (directStoreSync) {
      syncHostStore();
    } else {
      if (origGetSnapshot && patchedList) {
        try { computeSnapshot(origGetSnapshot.call(patchedList)); } catch { /* Ignore detached store reads. */ }
      }
      for (const listener of [...listListeners.keys()]) {
        try { listener(); } catch { /* Listener failure must not break other subscribers. */ }
      }
      if (shouldNudge) nudgeHostStore();
    }
    emitUi();
  };

  const rebuildDerivedSets = () => {
    const nextSessionIds = new Set(dshSessionIds);
    const nextExecutedIds = new Set();
    const nextRunningIds = new Set(dshRunningIds);
    const nextParents = new Map(notedParents);
    const nextTasksBySession = new Map();
    const bestTsBySession = new Map();

    for (const item of tasks) {
      const childId = typeof item?.backendSessionId === 'string' ? item.backendSessionId.trim() : '';
      if (!childId) continue;
      nextSessionIds.add(childId);
      if (hasExecutedTask(item)) {
        nextExecutedIds.add(childId);
      }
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
      || !sameSet(nextExecutedIds, executedSessionIds)
      || !sameSet(nextRunningIds, runningSessionIds)
      || !sameMap(nextParents, parentBySessionId);
    sessionIds = nextSessionIds;
    executedSessionIds = nextExecutedIds;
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
    const canDirectSync = typeof list.update === 'function' || typeof list.set === 'function';
    const getDesc = Object.getOwnPropertyDescriptor(list, 'getSnapshot');
    const subDesc = Object.getOwnPropertyDescriptor(list, 'subscribe');
    const canWrapProps = !(getDesc && !getDesc.writable && !getDesc.configurable)
      && !(subDesc && !subDesc.writable && !subDesc.configurable);
    if (!canDirectSync && !canWrapProps) {
      supported = false;
      return;
    }
    try {
      patchedList = list;
      origGetSnapshot = list.getSnapshot;
      origSubscribe = list.subscribe;
      origUpdate = typeof list.update === 'function' ? list.update : undefined;
      origSet = typeof list.set === 'function' ? list.set : undefined;
      directStoreSync = canDirectSync;

      if (!directStoreSync && canWrapProps) {
        hadOwnGetSnapshot = Object.prototype.hasOwnProperty.call(list, 'getSnapshot');
        hadOwnSubscribe = Object.prototype.hasOwnProperty.call(list, 'subscribe');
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
      }

      // Observe host session-list updates (e.g. `ClientSessions.projectList()`):
      // - In direct-sync mode, re-apply our reversible projection whenever DSH pushes fresh rows.
      // - In wrapper mode, update UI badges when `raw.byId` hydrates.
      const rawUnsub = origSubscribe.call(list, () => {
        if (disposed || !active || syncingStore) return;
        const prevHidden = lastHiddenCount;
        if (directStoreSync) {
          const changed = syncHostStore();
          if (changed || lastHiddenCount !== prevHidden) emitUi();
        } else {
          try { computeSnapshot(origGetSnapshot.call(list)); } catch { return; }
          if (lastHiddenCount !== prevHidden) emitUi();
        }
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
      origUpdate = undefined;
      origSet = undefined;
      hadOwnGetSnapshot = false;
      hadOwnSubscribe = false;
      directStoreSync = false;
      patchedList = undefined;
      supported = false;
    }
  };

  const uninstallPatch = () => {
    if (!patchedList) return;
    if (directStoreSync) {
      // Ensure every session we marked is cleanly restored before releasing the store.
      active = false;
      syncHostStore();
    }
    if (typeof origRawUnsub === 'function') {
      try { origRawUnsub(); } catch { /* Ignore teardown unsubscribe errors. */ }
    }
    origRawUnsub = undefined;
    if (!directStoreSync) {
      try {
        if (hadOwnGetSnapshot) patchedList.getSnapshot = origGetSnapshot;
        else delete patchedList.getSnapshot;
        if (hadOwnSubscribe) patchedList.subscribe = origSubscribe;
        else delete patchedList.subscribe;
      } catch { /* Ignore teardown restore errors on frozen objects. */ }
    }
    const entries = [...listListeners.entries()];
    listListeners.clear();
    markedByUs.clear();
    patchedList = undefined;
    origGetSnapshot = undefined;
    origSubscribe = undefined;
    origUpdate = undefined;
    origSet = undefined;
    hadOwnGetSnapshot = false;
    hadOwnSubscribe = false;
    directStoreSync = false;
    supported = false;
    cachedRaw = undefined;
    cachedResult = undefined;
    lastHiddenCount = 0;
    for (const [listener, unsub] of entries) {
      try { if (typeof unsub === 'function') unsub(); } catch { /* Ignore teardown unsubscribe errors. */ }
      try { listener(); } catch { /* Ignore post-unmount listener errors. */ }
    }
  };

  const fetchAllTasks = async signal => {
    const safeJson = async url => {
      try {
        const response = await fetchImpl(url, { credentials: 'same-origin', signal });
        if (!response || !response.ok) return null;
        return await response.json();
      } catch {
        return null;
      }
    };
    const first = await safeJson(`/workbench/ui/api/tasks?limit=${TASKS_PAGE_SIZE}`);
    if (!first || !Array.isArray(first.items)) return null;
    const collected = [...first.items];
    const total = typeof first.total === 'number' && Number.isFinite(first.total) ? first.total : collected.length;
    const cappedTotal = Math.min(total, TASKS_PAGE_SIZE * MAX_TASKS_PAGES);
    if (cappedTotal > collected.length && !signal.aborted) {
      const offsets = [];
      for (let offset = TASKS_PAGE_SIZE; offset < cappedTotal; offset += TASKS_PAGE_SIZE) {
        offsets.push(offset);
      }
      const extraPages = await Promise.all(
        offsets.map(offset => safeJson(`/workbench/ui/api/tasks?limit=${TASKS_PAGE_SIZE}&offset=${offset}`)),
      );
      if (signal.aborted) return null;
      const seen = new Set(collected.map(item => item?.jobId).filter(Boolean));
      for (const page of extraPages) {
        if (!page || !Array.isArray(page.items)) continue;
        for (const item of page.items) {
          if (!item || typeof item !== 'object') continue;
          if (item.jobId && seen.has(item.jobId)) continue;
          if (item.jobId) seen.add(item.jobId);
          collected.push(item);
        }
      }
    }
    return collected;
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
      const [sessionsBody, allTaskItems] = await Promise.all([
        safeJson('/workbench/ui/api/dsh/sessions'),
        fetchAllTasks(current.signal),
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

      if (Array.isArray(allTaskItems)) {
        const nextTasks = allTaskItems.filter(item => item && typeof item === 'object');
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
    const snap = readStoreSnapshot();
    return Boolean(snap?.byId && snap.byId[sessionId]);
  };

  const getSessionTitle = sessionId => {
    if (typeof sessionId !== 'string' || !sessionId) return '';
    const snap = readStoreSnapshot();
    const summary = snap?.byId?.[sessionId];
    const displayTitle = summary?.displayTitle;
    if (typeof displayTitle === 'string' && displayTitle.trim()) return displayTitle.trim();
    const rawTitle = summary?.title;
    if (typeof rawTitle === 'string' && rawTitle.trim()) return rawTitle.trim();
    const taskTitle = taskBySessionId.get(sessionId)?.title;
    if (typeof taskTitle === 'string' && taskTitle.trim()) return taskTitle.trim();
    return sessionId;
  };

  const getSnapshot = () => {
    const snap = readStoreSnapshot();
    let hiddenCount = lastHiddenCount;
    let localSessionCount = 0;
    if (snap && snap.byId && typeof snap.byId === 'object') {
      for (const id of sessionIds) {
        const entry = snap.byId[id];
        if (!entry) continue;
        if (markedByUs.has(id) || entry.origin !== 'subagent') localSessionCount += 1;
      }
      if (directStoreSync) {
        let liveMarked = 0;
        for (const id of markedByUs.keys()) {
          if (snap.byId[id]) liveMarked += 1;
        }
        hiddenCount = active && enabled ? liveMarked : 0;
      } else if (supported && origGetSnapshot && patchedList) {
        try {
          computeSnapshot(snap);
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
      executedSessionIds,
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
