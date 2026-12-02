/**
 * Client-side visibility controller for hiding local A2A child sessions from DSH's left sidebar.
 *
 * Isolates the sidebar hiding mechanism into a thin, reversible wrapper around `ctx.sessions.list`
 * so A2A execution stays on ordinary DSH sessions (`sessionController`) without modifying
 * server-side `SessionHeader.origin` or DSH host code.
 */

export const HIDE_A2A_STORAGE_KEY = '1agents.dsh.hideA2ASessions';

const POLL_INTERVAL_MS = 10_000;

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

/**
 * Create a reversible sidebar visibility controller bound to a DSH client context.
 *
 * When `enabled` is true, known local A2A sessions are projected with `origin: 'subagent'`
 * solely in the browser's `ctx.sessions.list` snapshot, so DSH's workspace tree hides them
 * cleanly (along with group counts and search) while keeping the underlying session ordinary.
 *
 * @param {any} ctx - DSH client plugin context.
 * @param {{ fetchImpl?: typeof fetch; storage?: Storage; pollMs?: number }} [options]
 */
export function createA2ASidebarVisibility(ctx, options = {}) {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const storage = options.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const pollMs = options.pollMs ?? POLL_INTERVAL_MS;

  let enabled = readInitialEnabled(storage);
  let sessionIds = new Set();
  let runningSessionIds = new Set();
  let available = false;
  let disposed = false;
  let version = 0;
  let pollTimer;
  let pollController;
  let active = false;

  const uiListeners = new Set();
  const listListeners = new Set();

  let patchedList;
  let origGetSnapshot;
  let origSubscribe;
  let hadOwnGetSnapshot = false;
  let hadOwnSubscribe = false;
  let supported = false;
  let cachedRaw;
  let cachedVersion = -1;
  let cachedResult;
  let lastHiddenCount = 0;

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
        nextById[id] = { ...entry, origin: 'subagent' };
      }
    }
    lastHiddenCount = hiddenCount;
    cachedRaw = raw;
    cachedVersion = version;
    cachedResult = nextById ? { ...raw, byId: nextById } : raw;
    return cachedResult;
  };

  const notifyAll = () => {
    version += 1;
    // Recompute hiddenCount immediately when list is readable so UI badges stay fresh.
    if (origGetSnapshot && patchedList) {
      try { computeSnapshot(origGetSnapshot.call(patchedList)); } catch { /* Ignore detached store reads. */ }
    }
    for (const listener of [...listListeners]) {
      try { listener(); } catch { /* Listener failure must not break other subscribers. */ }
    }
    const snap = getSnapshot();
    for (const listener of [...uiListeners]) {
      try { listener(snap); } catch { /* Listener failure must not break other subscribers. */ }
    }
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
        listListeners.add(listener);
        const unsub = origSubscribe.call(list, listener);
        return () => {
          listListeners.delete(listener);
          if (typeof unsub === 'function') unsub();
        };
      };
      supported = true;
    } catch {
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
    try {
      if (hadOwnGetSnapshot) patchedList.getSnapshot = origGetSnapshot;
      else delete patchedList.getSnapshot;
      if (hadOwnSubscribe) patchedList.subscribe = origSubscribe;
      else delete patchedList.subscribe;
    } catch { /* Ignore teardown restore errors on frozen objects. */ }
    const pending = [...listListeners];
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
    for (const listener of pending) {
      try { listener(); } catch { /* Ignore post-unmount listener errors. */ }
    }
  };

  const refresh = async () => {
    if (disposed || !active || !fetchImpl) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pollController?.abort();
    const current = new AbortController();
    pollController = current;
    try {
      const response = await fetchImpl('/workbench/ui/api/dsh/sessions', {
        credentials: 'same-origin',
        signal: current.signal,
      });
      if (!response.ok || disposed || current.signal.aborted) return;
      const body = await response.json();
      if (!body || disposed || current.signal.aborted) return;
      const nextAvailable = body.available === true;
      const nextIds = new Set(Array.isArray(body.sessionIds) ? body.sessionIds.filter(id => typeof id === 'string' && id) : []);
      const nextRunning = new Set(Array.isArray(body.runningSessionIds) ? body.runningSessionIds.filter(id => typeof id === 'string' && id) : []);
      if (nextAvailable !== available || !sameSet(nextIds, sessionIds) || !sameSet(nextRunning, runningSessionIds)) {
        available = nextAvailable;
        sessionIds = nextIds;
        runningSessionIds = nextRunning;
        notifyAll();
      }
    } catch { /* Network / abort failures leave current known set intact. */ }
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
    if (pollMs > 0) {
      pollTimer = setInterval(() => { void refresh(); }, pollMs);
    }
    notifyAll();
  };

  const stop = () => {
    if (!active) return;
    active = false;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    pollController?.abort();
    pollController = undefined;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisible);
    }
    notifyAll();
  };

  const setEnabled = next => {
    const flag = Boolean(next);
    if (flag === enabled) return;
    enabled = flag;
    writeEnabled(storage, enabled);
    notifyAll();
  };

  const toggle = () => {
    setEnabled(!enabled);
  };

  const noteLocalSession = sessionId => {
    if (typeof sessionId !== 'string' || !sessionId || sessionIds.has(sessionId)) return;
    sessionIds = new Set(sessionIds);
    sessionIds.add(sessionId);
    notifyAll();
  };

  const getSnapshot = () => {
    let hiddenCount = lastHiddenCount;
    if (supported && origGetSnapshot && patchedList) {
      try {
        computeSnapshot(origGetSnapshot.call(patchedList));
        hiddenCount = lastHiddenCount;
      } catch { /* Ignore detached store reads. */ }
    } else if (enabled) {
      hiddenCount = sessionIds.size;
    } else {
      hiddenCount = 0;
    }
    return {
      enabled,
      supported,
      available,
      active,
      hiddenCount,
      totalCount: sessionIds.size,
      sessionIds,
      runningSessionIds,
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
    getSnapshot,
    subscribe,
  };
}
