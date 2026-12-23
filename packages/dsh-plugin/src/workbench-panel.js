/**
 * The A2A workbench sidebar panel inside the unified `@1agents/acp-service` client face.
 *
 * The page itself is served by the bundled `oneagents-dsh-a2a` host row at `/workbench/ui/`,
 * on the same origin as the DSH Web GUI. We probe `/workbench/ui/api/session` so the sidebar
 * entry appears only when `oneagents-dsh-a2a` is enabled on the host, and hides cleanly when
 * that component row is disabled.
 */
import { createElement as h, useEffect, useRef, useState } from 'react';
import { createA2ASidebarVisibility } from './a2a-sidebar-visibility.js';
import { mountA2ASubagentHeader, openSessionSafe } from './a2a-subagent-ui.js';
import { mountA2ATrajectorySidebar } from './a2a-trajectory-sidebar.js';

export const WORKBENCH_PANEL = 'oneagents-a2a-workbench';

const dictionaries = {
  zh: { workbench: 'A2A 工作台' },
  en: { workbench: 'A2A Workbench' },
};

const approvalsState = { pendingCount: 0, unreadCount: 0, byKind: {} };
const approvalsListeners = new Set();
const kindLabels = { process_request: '过程请求', review: '产物审核', handoff: '交接提议', proposal: '规范提议' };

function publishApprovals(next) {
  approvalsState.pendingCount = Math.max(0, Number(next.pendingCount) || 0);
  approvalsState.unreadCount = Math.max(0, Number(next.unreadCount) || 0);
  approvalsState.byKind = next.byKind && typeof next.byKind === 'object' ? next.byKind : {};
  if (approvalsState.pendingCount === 0) approvalsState.unreadCount = 0;
  for (const listener of approvalsListeners) listener(approvalsState);
}

function approvalsTitle(state) {
  if (!state.pendingCount) return '';
  const parts = Object.entries(state.byKind).filter(([, count]) => Number(count) > 0)
    .map(([kind, count]) => `${count} ${kindLabels[kind] || kind}`);
  const fresh = state.unreadCount > 0 ? `（${state.unreadCount} 条新${parts.length ? `：${parts.join('，')}` : ''}）` : (parts.length ? `（${parts.join('，')}）` : '');
  return `A2A 工作台 · ${state.pendingCount} 条待审批${fresh}`;
}

function badgeLabel(count) {
  if (count > 99) return '99+';
  return String(count);
}

function WorkbenchIcon({ size }) {
  const [state, setState] = useState(approvalsState);
  useEffect(() => {
    const listener = next => setState({ ...next, byKind: { ...next.byKind } });
    approvalsListeners.add(listener);
    return () => approvalsListeners.delete(listener);
  }, []);
  const pending = state.pendingCount;
  const title = approvalsTitle(state);
  const badge = pending > 0 ? badgeLabel(pending) : '';
  return h('span', {
    className: `oneagents-a2a-workbench-icon${state.unreadCount > 0 ? ' has-unread' : ''}`,
    title: title || undefined,
    style: { position: 'relative', display: 'inline-flex', width: size, height: size },
  },
  h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }), h('path', { d: 'M9 4v16M13 9h5M13 13h5' })),
  badge ? h('span', {
    'data-approvals-badge': badge,
    'data-unread': state.unreadCount > 0 ? 'true' : 'false',
    style: {
      position: 'absolute', top: -4, right: -6, minWidth: 14, height: 14, padding: '0 3px',
      borderRadius: 999, background: '#dc2626', color: '#fff', fontSize: 9, lineHeight: '14px',
      textAlign: 'center', fontWeight: 700,
      boxShadow: state.unreadCount > 0 ? '0 0 0 2px rgba(220,38,38,.45)' : 'none',
      animation: state.unreadCount > 0 ? 'oneagents-a2a-approvals-pulse 1.4s ease-in-out infinite' : 'none',
    },
  }, badge) : null);
}

export function registerWorkbenchPanel(ctx, options = {}) {
  const retryDelays = options.retryDelays ?? [1000, 3000];
  const standbyProbeMs = options.standbyProbeMs ?? 15_000;
  ctx.effect(() => ctx.locale.register('oneagentsA2A', dictionaries));
  const t = ctx.locale.bind('oneagentsA2A');

  let activeFrameWindow = null;
  let pendingWorkbenchHash = '';

  const readService = name => {
    if (typeof ctx.get === 'function') {
      try { return ctx.get(name); } catch { /* ignore strict proxy */ }
    }
    try { return ctx[name]; } catch { return undefined; }
  };

  const openWorkbenchHash = hash => {
    const safeHash = typeof hash === 'string' && hash.startsWith('#acp/') ? hash : '#acp/telemetry';
    pendingWorkbenchHash = safeHash;
    const layout = readService('layout');
    try { layout?.selectPanel?.(WORKBENCH_PANEL); } catch { /* ignore */ }
    if (activeFrameWindow && typeof activeFrameWindow.postMessage === 'function') {
      try { activeFrameWindow.postMessage({ type: '1agents:navigate-hash', hash: safeHash }, location.origin); }
      catch { /* frame not ready; onLoad will deliver */ }
    }
  };

  function WorkbenchPanel() {
    const frame = useRef(null);
    useEffect(() => {
      activeFrameWindow = frame.current?.contentWindow ?? null;
      const onMessage = event => {
        if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
        const { type, sessionId } = event.data ?? {};
        if (type === '1agents:open-session' && typeof sessionId === 'string' && sessionId) {
          void openSessionSafe(ctx, sessionId);
        }
      };
      window.addEventListener('message', onMessage);
      return () => {
        if (activeFrameWindow === frame.current?.contentWindow) activeFrameWindow = null;
        window.removeEventListener('message', onMessage);
      };
    }, []);
    return h('iframe', {
      ref: frame,
      src: pendingWorkbenchHash ? `/workbench/ui/${pendingWorkbenchHash}` : '/workbench/ui/',
      title: t('workbench'),
      onLoad: () => {
        activeFrameWindow = frame.current?.contentWindow ?? null;
        if (pendingWorkbenchHash && activeFrameWindow && typeof activeFrameWindow.postMessage === 'function') {
          try { activeFrameWindow.postMessage({ type: '1agents:navigate-hash', hash: pendingWorkbenchHash }, location.origin); }
          catch { /* ignore */ }
        }
      },
      style: { display: 'block', width: '100%', height: '100%', border: 0 },
    });
  }

  let disposed = false;
  let controller;
  let retryTimer;
  let standbyTimer;
  let standbyListening = false;
  let lastWakeProbeAt = 0;
  let approvalsUnsupported = false;
  let pollTimer;
  let pollController;
  let listening = false;
  let disposers = [];
  /** The gateway's read-only event stream, while the panel is mounted. */
  let eventSource;
  /** The session the stream is currently scoped to. */
  let eventOrigin = '';
  /** Unsubscribe from the host's active-session changes. */
  let activeSessionUnsub;
  const ownedVisibility = !options.visibility;
  const visibility = options.visibility ?? createA2ASidebarVisibility(ctx);

  /** The session this DSH window is showing; the stream and the task list are scoped to it. */
  const resolveCurrentSessionId = () => {
    try {
      const active = ctx?.sessions?.active?.getSnapshot?.() ?? ctx?.conversation?.activeSessionId;
      if (typeof active === 'string' && active.trim()) return active.trim();
      if (active && typeof active.id === 'string' && active.id.trim()) return active.id.trim();
    } catch { /* the host does not expose an active session */ }
    return '';
  };

  /** Parse one SSE frame payload; a malformed frame is ignored, never thrown at the panel. */
  const parseEventData = event => {
    try { return JSON.parse(String(event?.data ?? '{}')); } catch { return null; }
  };

  /**
   * Subscribe to the gateway's read-only event stream.
   *
   * The panel used to learn about a new A2A task only from its NEXT poll, so a task that started
   * right after a poll waited for the whole interval — minutes, once the read itself was slow.
   * The stream turns every task update into an immediate read, and the browser replays its
   * position with `Last-Event-ID` when it reconnects.
   */
  const startEventStream = () => {
    if (disposed) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (typeof EventSource === 'undefined') return;
    stopEventStream();
    const origin = resolveCurrentSessionId();
    eventOrigin = origin;
    const url = `/workbench/ui/api/events${origin ? `?originSessionId=${encodeURIComponent(origin)}` : ''}`;
    let source;
    try { source = new EventSource(url); } catch { return; }
    eventSource = source;
    const onTaskUpdated = () => { void visibility.refresh(); };
    const onSnapshot = event => {
      const data = parseEventData(event);
      if (Array.isArray(data?.tasks) && typeof visibility.applyTasks === 'function') visibility.applyTasks(data.tasks);
    };
    const onResync = () => { void visibility.refresh(); };
    source.addEventListener('task_updated', onTaskUpdated);
    source.addEventListener('snapshot', onSnapshot);
    source.addEventListener('resync_required', onResync);
    // The browser reconnects on its own and resumes at `Last-Event-ID`; nothing to do here.
    source.onerror = () => {};
  };

  const stopEventStream = () => {
    if (!eventSource) return;
    try { eventSource.close(); } catch { /* already closed */ }
    eventSource = undefined;
    eventOrigin = '';
  };

  /**
   * Follow the host's active session.
   *
   * The stream is scoped to the session the window is showing, so switching sessions must rebuild
   * it: otherwise the new session's `task_updated` frames never arrive and the panel waits for
   * the next poll. A host that does not expose an active-session stream keeps the mount-time scope.
   */
  const watchActiveSession = () => {
    if (activeSessionUnsub) return;
    const active = ctx?.sessions?.active;
    if (!active || typeof active.subscribe !== 'function') return;
    try {
      activeSessionUnsub = active.subscribe(() => {
        if (disposed) return;
        const origin = resolveCurrentSessionId();
        if (origin === eventOrigin) return;
        startEventStream();
        void visibility.refresh();
      });
    } catch { activeSessionUnsub = undefined; }
  };

  const onApprovalsMessage = event => {
    if (event.origin !== location.origin) return;
    const data = event.data ?? {};
    if (data.type !== '1agents:approvals-state') return;
    publishApprovals({ pendingCount: data.pendingCount, unreadCount: data.unreadCount, byKind: data.byKind });
  };
  const onVisible = () => { if (typeof document === 'undefined' || !document.hidden) pollApprovals(); };
  const onStandbyWake = () => {
    if (disposed || disposers.length > 0) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const now = Date.now();
    if (now - lastWakeProbeAt < 1000) return;
    lastWakeProbeAt = now;
    // Standby wake performs a single probe without re-arming the startup retry ladder.
    probe(retryDelays.length);
  };

  const stopStandby = () => {
    if (standbyTimer !== undefined) clearInterval(standbyTimer);
    standbyTimer = undefined;
    if (standbyListening) {
      window.removeEventListener?.('focus', onStandbyWake);
      document.removeEventListener?.('visibilitychange', onStandbyWake);
      standbyListening = false;
    }
  };

  const startStandby = () => {
    if (disposed || disposers.length > 0 || standbyListening) return;
    standbyListening = true;
    window.addEventListener?.('focus', onStandbyWake);
    document.addEventListener?.('visibilitychange', onStandbyWake);
    if (standbyProbeMs > 0) {
      standbyTimer = setInterval(() => {
        if (disposed || disposers.length > 0) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        // Single low-frequency probe while unmounted; do not re-enter the startup retry ladder.
        probe(retryDelays.length);
      }, standbyProbeMs);
    }
  };

  const pollApprovals = () => {
    if (disposed || approvalsUnsupported) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pollController?.abort();
    const current = new AbortController();
    pollController = current;
    void fetch('/workbench/ui/api/approvals?summary=1', { credentials: 'same-origin', signal: current.signal }).then(response => {
      if (disposed || current.signal.aborted) return null;
      if (response.status === 404) {
        // Distinguish hot-disabled workbench (session also 404 → unmount) from an older host lacking
        // the /approvals summary endpoint (session still alive → stop re-probing approvals until reset).
        probe(retryDelays.length, { onAlreadyMounted: () => { approvalsUnsupported = true; } });
        return null;
      }
      if (!response.ok) return null;
      return response.json();
    }).then(body => {
      if (!body || disposed || current.signal.aborted) return;
      const pendingCount = Number(body.totalPending ?? 0) || 0;
      publishApprovals({
        pendingCount,
        unreadCount: pendingCount === 0 ? 0 : approvalsState.unreadCount,
        byKind: body.counts && typeof body.counts === 'object' ? body.counts : {},
      });
    }, () => {});
  };

  const stopApprovals = () => {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = undefined;
    pollController?.abort();
    if (listening) {
      window.removeEventListener('message', onApprovalsMessage);
      document.removeEventListener?.('visibilitychange', onVisible);
      listening = false;
    }
  };

  const startApprovals = () => {
    if (listening) return;
    listening = true;
    window.addEventListener('message', onApprovalsMessage);
    document.addEventListener?.('visibilitychange', onVisible);
    pollApprovals();
    pollTimer = setInterval(pollApprovals, 10_000);
  };

  const unmount = () => {
    approvalsUnsupported = false;
    stopApprovals();
    stopEventStream();
    if (activeSessionUnsub) {
      try { activeSessionUnsub(); } catch { /* already detached */ }
      activeSessionUnsub = undefined;
    }
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
  };

  const mount = () => {
    if (disposed || disposers.length > 0) return;
    approvalsUnsupported = false;
    stopStandby();
    visibility.start();
    startApprovals();
    const disposeMain = ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: WORKBENCH_PANEL }, WorkbenchPanel));
    const disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
      { name: 'sidebar.panellist', id: WORKBENCH_PANEL, order: 20, label: () => t('workbench') },
      WorkbenchIcon,
    ));
    const disposeSubagentHeader = mountA2ASubagentHeader(ctx, visibility, { workbenchPanelId: WORKBENCH_PANEL });
    const disposeTrajectorySidebar = mountA2ATrajectorySidebar(ctx, visibility, { workbenchPanelId: WORKBENCH_PANEL, openWorkbenchHash });
    disposers = [() => visibility.stop(), disposeMain, disposeSidebar, disposeSubagentHeader, disposeTrajectorySidebar];
    startEventStream();
    watchActiveSession();
  };

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const scheduleAfterMiss = attempt => {
    if (attempt < retryDelays.length) {
      retryTimer = setTimeout(() => probe(attempt + 1), retryDelays[attempt]);
      return;
    }
    // Keep a lightweight visible-only standby watcher so hot-enabling `oneagents-dsh-a2a`
    // in Plugin Manager mounts the sidebar entry without restarting DSH.
    startStandby();
  };

  const probe = (attempt = 0, probeOptions = {}) => {
    if (disposed) return;
    clearRetry();
    controller?.abort();
    const current = new AbortController();
    controller = current;
    void fetch('/workbench/ui/api/session', { credentials: 'same-origin', signal: current.signal }).then(response => {
      if (disposed || current.signal.aborted) return;
      // Host workbench answers 200 (logged-in owner), 401 (login required), or 403 (non-owner);
      // 404 means the `oneagents-dsh-a2a` row is disabled or did not mount hostWorkbench.
      if (response.status !== 404) {
        if (disposers.length > 0) probeOptions.onAlreadyMounted?.();
        else mount();
        return;
      }
      unmount();
      scheduleAfterMiss(attempt);
    }, () => {
      if (disposed || current.signal.aborted) return;
      unmount();
      scheduleAfterMiss(attempt);
    });
  };

  ctx.on?.('connection/reset', () => {
    approvalsUnsupported = false;
    probe(0);
  });
  ctx.effect(() => () => {
    disposed = true;
    clearRetry();
    stopStandby();
    controller?.abort();
    unmount();
    if (ownedVisibility) visibility.dispose();
  });
  probe(0);
}
