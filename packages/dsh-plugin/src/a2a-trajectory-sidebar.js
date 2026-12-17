/**
 * DSH 0.3 right-sidebar "A2A Trajectory" tab (`@1agents/dsh-a2a-trajectory-sidebar`).
 *
 * Rather than maintaining a second bespoke UI, this right-sidebar tab embeds the existing
 * same-origin workbench page in compact trajectory mode (`/workbench/ui/?embed=trajectory&sessionId=...`),
 * allowing the user to switch freely between the workbench's native "会话与协作" (`#acp/telemetry`)
 * and "待办" (`#acp/todos`) views while automatically tracking the active DSH session and DSH theme.
 *
 * Mounts via optional Cordis injection (`sidebarRightTabs` + `commandUi` + `sidebar.right.pane.tab`
 * slots) so DSH 0.3+ hosts get the native right-sidebar tab while DSH 0.2 hosts degrade cleanly.
 */
import { createElement as h, useEffect, useRef } from 'react';
import { openSessionSafe } from './a2a-subagent-ui.js';

export const A2A_TRAJECTORY_TAB_ID = '@1agents/dsh-a2a-trajectory-sidebar';
export const A2A_TRAJECTORY_TAB_KIND = 'a2a-trajectory';
export const A2A_TRAJECTORY_COMMAND = 'a2a-trajectory';

const dictionaries = {
  zh: {
    tabTitle: 'A2A 调度轨迹',
    commandLabel: '打开 A2A 调度轨迹',
    commandDesc: '在右侧边栏查看当前会话的「会话与协作」与「待办」视图',
  },
  en: {
    tabTitle: 'A2A Trajectory',
    commandLabel: 'Open A2A Trajectory',
    commandDesc: 'Open Sessions & Todos workbench views in the right sidebar',
  },
};

function TrajectoryIcon({ size = 14, className, style } = {}) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    ...(className ? { className } : {}),
    ...(style ? { style } : {}),
  },
  h('circle', { cx: 5, cy: 12, r: 2.5 }),
  h('circle', { cx: 19, cy: 6, r: 2.5 }),
  h('circle', { cx: 19, cy: 18, r: 2.5 }),
  h('path', { d: 'M7.5 11.2 16.5 6.8M7.5 12.8 16.5 17.2' }));
}

function resolveSessionId(ctx, props) {
  if (typeof props?.sessionId === 'string' && props.sessionId) return props.sessionId;
  const active = ctx.sessions?.active?.getSnapshot?.() ?? ctx.conversation?.activeSessionId;
  if (typeof active === 'string' && active) return active;
  if (active && typeof active.id === 'string') return active.id;
  return '';
}

function readService(ctx, name) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name);
      if (value !== undefined) return value;
    } catch { /* ignore strict proxy */ }
  }
  try { return ctx[name]; } catch { return undefined; }
}

/** Build the same-origin embedded workbench URL for the right-sidebar trajectory tab. */
export function buildTrajectoryEmbedUrl(sessionId, hash = '#acp/telemetry') {
  const safeHash = typeof hash === 'string' && hash.startsWith('#acp/') ? hash : '#acp/telemetry';
  const params = new URLSearchParams({ embed: 'trajectory' });
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (sid) params.set('sessionId', sid);
  return `/workbench/ui/?${params.toString()}${safeHash}`;
}

/** Open or focus the A2A Trajectory right-sidebar tab for `sessionId` (with DSH 0.2 fallback). */
export function openTrajectorySidebarTab(ctx, sessionId, openWorkbenchHash) {
  const sidebarRight = readService(ctx, 'sidebarRight');
  if (sessionId && typeof sidebarRight?.openTabIn === 'function') {
    sidebarRight.openTabIn(sessionId, A2A_TRAJECTORY_TAB_KIND);
    return true;
  }
  if (typeof sidebarRight?.openTab === 'function') {
    sidebarRight.openTab(A2A_TRAJECTORY_TAB_KIND);
    return true;
  }
  if (typeof sidebarRight?.openResource === 'function') {
    sidebarRight.openResource(`sidebar://${A2A_TRAJECTORY_TAB_KIND}`);
    return true;
  }
  if (typeof openWorkbenchHash === 'function') {
    openWorkbenchHash('#acp/telemetry');
    return true;
  }
  return false;
}

/**
 * Mount the DSH 0.3 right-sidebar "A2A Trajectory" tab and `/a2a-trajectory` command.
 * Reuses `/workbench/ui/?embed=trajectory` so Sessions & Todos stay a single UI source of truth.
 */
export function mountA2ATrajectorySidebar(ctx, _visibility, options = {}) {
  const openWorkbenchHash = typeof options.openWorkbenchHash === 'function' ? options.openWorkbenchHash : undefined;
  const disposeLocale = ctx.locale?.register?.('oneagentsA2ATrajectory', dictionaries);
  const t = typeof ctx.locale?.bind === 'function'
    ? ctx.locale.bind('oneagentsA2ATrajectory')
    : (key => dictionaries.zh[key] ?? key);

  function A2ATrajectorySidebarTitle() {
    return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
      h(TrajectoryIcon, { size: 13 }),
      t('tabTitle'));
  }

  function A2ATrajectorySidebarTab(props) {
    const sessionId = resolveSessionId(ctx, props);
    const frame = useRef(null);
    const initialSrc = useRef(buildTrajectoryEmbedUrl(sessionId));
    const latestSessionRef = useRef(sessionId);
    latestSessionRef.current = sessionId;

    const postSession = sid => {
      const targetWin = frame.current?.contentWindow;
      if (!targetWin || typeof targetWin.postMessage !== 'function') return;
      try {
        targetWin.postMessage({ type: '1agents:set-session', sessionId: sid || '' }, location.origin);
      } catch { /* ignore detached frame */ }
    };

    useEffect(() => {
      postSession(sessionId);
    }, [sessionId]);

    useEffect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
      const onMessage = event => {
        if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === '1agents:open-session' && typeof data.sessionId === 'string' && data.sessionId) {
          void openSessionSafe(ctx, data.sessionId);
          return;
        }
        if (data.type === '1agents:open-workbench') {
          const hash = typeof data.hash === 'string' && data.hash.startsWith('#acp/') ? data.hash : '#acp/telemetry';
          openWorkbenchHash?.(hash);
        }
      };
      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, []);

    return h('iframe', {
      ref: frame,
      src: initialSrc.current,
      title: t('tabTitle'),
      'data-a2a-trajectory-sidebar': sessionId || '',
      onLoad: () => postSession(latestSessionRef.current),
      style: {
        width: '100%',
        height: '100%',
        border: 0,
        display: 'block',
        background: 'var(--dsw-alias-bg-base, transparent)',
      },
    });
  }

  const disposers = [];
  if (typeof disposeLocale === 'function') disposers.push(disposeLocale);

  const registerRightTab = service => {
    if (!service || typeof service.register !== 'function') return undefined;
    return service.register({
      id: A2A_TRAJECTORY_TAB_ID,
      kind: A2A_TRAJECTORY_TAB_KIND,
      keepMounted: true,
      priority: 'extension',
      title: () => t('tabTitle'),
      guide: [{
        id: 'open',
        order: 25,
        title: () => t('tabTitle'),
        description: () => t('commandDesc'),
        icon: TrajectoryIcon,
      }],
    });
  };

  if (typeof ctx.inject === 'function') {
    const fork = ctx.inject(['sidebarRightTabs'], scope => {
      const service = readService(scope, 'sidebarRightTabs');
      const unregister = registerRightTab(service);
      if (unregister) {
        if (typeof scope.effect === 'function') scope.effect(() => unregister);
        else disposers.push(unregister);
      }
    });
    if (typeof fork === 'function') disposers.push(fork);
    else if (typeof fork?.dispose === 'function') disposers.push(() => fork.dispose());
  } else {
    const unregister = registerRightTab(readService(ctx, 'sidebarRightTabs'));
    if (typeof unregister === 'function') disposers.push(unregister);
  }

  const disposeTabBody = ctx.slots?.inject?.('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: A2A_TRAJECTORY_TAB_ID,
  }, A2ATrajectorySidebarTab));
  if (typeof disposeTabBody === 'function') disposers.push(disposeTabBody);

  const disposeTabTitle = ctx.slots?.inject?.('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title',
    key: A2A_TRAJECTORY_TAB_ID,
  }, A2ATrajectorySidebarTitle));
  if (typeof disposeTabTitle === 'function') disposers.push(disposeTabTitle);

  const registerCommand = service => {
    if (!service || typeof service.register !== 'function') return undefined;
    return service.register({
      name: A2A_TRAJECTORY_COMMAND,
      label: () => t('commandLabel'),
      description: () => t('commandDesc'),
      available: () => true,
      execute: () => {
        const sid = resolveSessionId(ctx, {});
        openTrajectorySidebarTab(ctx, sid, openWorkbenchHash);
      },
    });
  };

  if (typeof ctx.inject === 'function') {
    const cmdFork = ctx.inject(['commandUi'], scope => {
      const unregister = registerCommand(readService(scope, 'commandUi'));
      if (unregister) {
        if (typeof scope.effect === 'function') scope.effect(() => unregister);
        else disposers.push(unregister);
      }
    });
    if (typeof cmdFork === 'function') disposers.push(cmdFork);
    else if (typeof cmdFork?.dispose === 'function') disposers.push(() => cmdFork.dispose());
  } else {
    const disposeCommand = registerCommand(readService(ctx, 'commandUi'));
    if (typeof disposeCommand === 'function') disposers.push(disposeCommand);
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose?.(); } catch { /* ignore teardown error */ }
    }
  };
}
