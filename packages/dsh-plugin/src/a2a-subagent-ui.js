/**
 * Parent-session header dropdown for A2A dispatched tasks, styled after DSH's
 * native subagent catalog while leaving A2A execution on ordinary DSH sessions.
 */
import { createElement as h, useEffect, useRef, useState } from 'react';
import { classifyTaskStatus, orderOriginTasks } from './a2a-subagent-model.js';

export { classifyTaskStatus, orderOriginTasks };
export const A2A_HEADER_ACTION_ID = 'oneagents-a2a-tasks';
export const A2A_SIDEBAR_COMMAND_NAME = 'a2a-sessions';
const DEFAULT_WORKBENCH_PANEL = 'oneagents-a2a-workbench';

const STYLE_ID = 'oneagents-a2a-subagent-ui-style';
const ACTIVE_POLL_MS = 6_000;
const IDLE_POLL_MS = 20_000;

const dictionaries = {
  zh: {
    triggerLabel: 'A2A 子任务',
    triggerTitle: '当前会话派发的 A2A 任务',
    panelTitle: 'A2A 子任务',
    refresh: '刷新',
    empty: '当前会话尚未派发 A2A 任务',
    runningSummary: '{count} 运行中',
    pendingSummary: '{count} 待处理',
    totalSummary: '共 {count} 项',
    localBadge: '本机',
    remoteBadge: '远端',
    statusWorking: '执行中',
    statusPending: '待审批',
    statusCompleted: '已完成',
    statusFailed: '异常',
    statusCanceled: '已取消',
    openLocalHint: '点击在当前窗口打开该会话',
    openRemoteHint: '远端任务，点击在 A2A 工作台查看',
    remoteNotice: '该任务运行在远端节点，请打开左侧「A2A 工作台」查看详情。',
    openError: '无法打开该任务对应的会话。',
    backToParent: '返回父会话',
    backToParentTitle: '切换回派发该 A2A 任务的父会话',
    hideSidebarLabel: '左侧边栏隐藏 A2A 会话',
    hiddenCount: '已隐藏 {count}',
    shownState: '已显示',
    commandLabel: 'A2A 侧边栏显示',
    commandDesc: '切换是否在左侧边栏隐藏本机 A2A 子会话',
    commandHide: '隐藏左侧边栏中的 A2A 会话',
    commandHideDetail: '在左侧工作区列表隐藏本机 A2A 派发会话，通过父会话顶栏进入',
    commandShow: '显示左侧边栏中的 A2A 会话',
    commandShowDetail: '在左侧工作区列表恢复显示全部本机 A2A 派发会话',
    justNow: '刚刚',
    minutesAgo: '{count} 分钟前',
    hoursAgo: '{count} 小时前',
    daysAgo: '{count} 天前',
  },
  en: {
    triggerLabel: 'A2A Tasks',
    triggerTitle: 'A2A tasks dispatched from this session',
    panelTitle: 'A2A Tasks',
    refresh: 'Refresh',
    empty: 'No A2A tasks dispatched from this session',
    runningSummary: '{count} running',
    pendingSummary: '{count} pending',
    totalSummary: '{count} total',
    localBadge: 'Local',
    remoteBadge: 'Remote',
    statusWorking: 'Running',
    statusPending: 'Needs attention',
    statusCompleted: 'Completed',
    statusFailed: 'Failed',
    statusCanceled: 'Canceled',
    openLocalHint: 'Open this session',
    openRemoteHint: 'Remote task — open in A2A Workbench',
    remoteNotice: 'This task runs on a remote host; open the A2A Workbench panel to inspect it.',
    openError: 'Could not open the session for this task.',
    backToParent: 'Parent',
    backToParentTitle: 'Return to the parent session that dispatched this A2A task',
    hideSidebarLabel: 'Hide A2A sessions in sidebar',
    hiddenCount: '{count} hidden',
    shownState: 'Shown',
    commandLabel: 'A2A Sidebar',
    commandDesc: 'Toggle hiding local A2A child sessions from the left sidebar',
    commandHide: 'Hide A2A sessions in left sidebar',
    commandHideDetail: 'Hide local A2A task sessions from the workspace sidebar; open them from the parent header',
    commandShow: 'Show A2A sessions in left sidebar',
    commandShowDetail: 'Show all local A2A task sessions in the workspace sidebar',
    justNow: 'just now',
    minutesAgo: '{count}m ago',
    hoursAgo: '{count}h ago',
    daysAgo: '{count}d ago',
  },
};

const STYLES = `
.oacp-a2a-hdr { position: relative; display: inline-flex; align-items: center; gap: 6px; }
.oacp-a2a-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 9px;
  border-radius: 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.24));
  background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary, inherit);
  font-size: 12px; font-weight: 500; line-height: 1; cursor: pointer; white-space: nowrap;
  transition: background-color .12s ease, border-color .12s ease;
}
.oacp-a2a-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12)); }
.oacp-a2a-btn[aria-expanded="true"] { border-color: var(--dsw-alias-state-business-primary, #3b82f6); }
.oacp-a2a-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px;
  padding: 0 4px; border-radius: 999px; font-size: 11px; font-weight: 600;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16)); color: var(--dsw-alias-label-secondary, inherit);
}
.oacp-a2a-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; display: inline-block; }
.oacp-a2a-dot-working { background: #3b82f6; box-shadow: 0 0 0 2px rgba(59,130,246,.28); }
.oacp-a2a-dot-pending { background: #dc2626; box-shadow: 0 0 0 2px rgba(220,38,38,.28); }
.oacp-a2a-dot-completed { background: #16a34a; }
.oacp-a2a-dot-failed { background: #ef4444; }
.oacp-a2a-dot-idle { background: #9ca3af; }
.oacp-a2a-menu {
  position: absolute; top: calc(100% + 6px); right: 0; z-index: 95; width: 340px; max-width: calc(100vw - 24px);
  border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #1f232b));
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: 0 12px 32px rgba(0,0,0,.22); overflow: hidden;
}
.oacp-a2a-menu-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18));
}
.oacp-a2a-menu-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.oacp-a2a-menu-title strong { font-size: 13px; font-weight: 600; }
.oacp-a2a-menu-title span { font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9)); }
.oacp-a2a-icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px;
  border-radius: 6px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary, inherit);
  cursor: pointer;
}
.oacp-a2a-icon-btn:hover { background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.15)); color: var(--dsw-alias-label-primary, inherit); }
.oacp-a2a-list { max-height: 360px; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 2px; }
.oacp-a2a-row {
  display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 8px 9px; border: 0; border-radius: 7px;
  background: transparent; color: inherit; text-align: left; cursor: pointer;
}
.oacp-a2a-row:hover { background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.14)); }
.oacp-a2a-row-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.oacp-a2a-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.oacp-a2a-row-title { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.oacp-a2a-pill {
  flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 500;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16)); color: var(--dsw-alias-label-secondary, inherit);
}
.oacp-a2a-pill-local { color: #2563eb; background: rgba(37,99,235,.12); }
.oacp-a2a-row-meta {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9));
}
.oacp-a2a-empty { padding: 18px 12px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9)); }
.oacp-a2a-notice {
  margin: 0 8px 6px; padding: 7px 9px; border-radius: 7px; font-size: 11.5px; line-height: 1.4;
  background: rgba(59,130,246,.1); color: var(--dsw-alias-label-primary, inherit);
}
.oacp-a2a-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18));
  font-size: 12px; color: var(--dsw-alias-label-secondary, inherit);
}
.oacp-a2a-toggle {
  display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 11px; cursor: pointer;
}
.oacp-a2a-toggle[aria-pressed="true"] {
  border-color: var(--dsw-alias-state-business-primary, #3b82f6);
  background: rgba(59,130,246,.12);
}
`;

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  if (typeof document.getElementById === 'function' && document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLES;
  document.head.append(style);
}

function formatCopy(t, key, vars = {}) {
  let text = String(t(key) ?? key);
  for (const [name, value] of Object.entries(vars)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

function statusLabel(kind, t) {
  switch (kind) {
    case 'working': return t('statusWorking');
    case 'pending': return t('statusPending');
    case 'completed': return t('statusCompleted');
    case 'failed': return t('statusFailed');
    default: return t('statusCanceled');
  }
}

function relativeTime(iso, t, now = Date.now()) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return t('justNow');
  if (diffSec < 3600) return formatCopy(t, 'minutesAgo', { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return formatCopy(t, 'hoursAgo', { count: Math.floor(diffSec / 3600) });
  return formatCopy(t, 'daysAgo', { count: Math.floor(diffSec / 86400) });
}

function targetHint(task) {
  const exec = task.execution;
  if (!exec) return '';
  return exec.roleId || exec.targetName || exec.agentPreset || '';
}

function remoteAlias(task) {
  return task.execution?.serviceInfo?.connectionAlias || task.execution?.service || '';
}

function SubagentBranchIcon() {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('circle', { cx: 6, cy: 6, r: 2.5 }),
  h('circle', { cx: 18, cy: 6, r: 2.5 }),
  h('circle', { cx: 12, cy: 18, r: 2.5 }),
  h('path', { d: 'M8.2 7.2L11 15.6M15.8 7.2L13 15.6' }));
}

function RefreshIcon() {
  return h('svg', {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
  h('polyline', { points: '21 3 21 9 15 9' }));
}

function BackArrowIcon() {
  return h('svg', {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('path', { d: 'M15 18l-6-6 6-6' }));
}

/**
 * Mount the header A2A tasks dropdown + command-palette sidebar toggle.
 * Returns a disposer cleanly removing all slots, commands, and timers.
 *
 * @param {any} ctx - DSH client context.
 * @param {ReturnType<import('./a2a-sidebar-visibility.js').createA2ASidebarVisibility>} visibility
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
export function mountA2ASubagentHeader(ctx, visibility, options = {}) {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const workbenchPanelId = options.workbenchPanelId ?? DEFAULT_WORKBENCH_PANEL;
  ensureStyles();
  const disposeLocale = ctx.locale?.register?.('oneagentsA2ASubagent', dictionaries);
  const t = ctx.locale?.bind?.('oneagentsA2ASubagent') ?? (key => dictionaries.zh[key] ?? key);

  function A2AHeaderAction({ sessionId }) {
    const [tasks, setTasks] = useState([]);
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const [notice, setNotice] = useState('');
    const [parentOriginId, setParentOriginId] = useState('');
    const [vis, setVis] = useState(() => visibility.getSnapshot());
    const rootRef = useRef(null);
    const mountedRef = useRef(true);
    const loadSeqRef = useRef(0);

    useEffect(() => {
      mountedRef.current = true;
      setVis(visibility.getSnapshot());
      const unsub = visibility.subscribe(next => {
        if (mountedRef.current) setVis(next);
      });
      return () => {
        mountedRef.current = false;
        unsub();
      };
    }, []);

    const loadTasks = async signal => {
      if (!fetchImpl || !sessionId) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const seq = ++loadSeqRef.current;
      try {
        setLoading(true);
        const response = await fetchImpl(
          '/workbench/ui/api/tasks?limit=200',
          { credentials: 'same-origin', signal },
        );
        if (!response.ok || !mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return;
        const body = await response.json();
        if (!mountedRef.current || signal?.aborted || seq !== loadSeqRef.current) return;
        const allItems = Array.isArray(body?.items) ? body.items : [];
        const owned = allItems.filter(item => item?.originSessionId === sessionId);
        setTasks(owned);
        const parentMatch = allItems.find(item => item?.backendSessionId === sessionId && typeof item.originSessionId === 'string' && item.originSessionId && item.originSessionId !== sessionId);
        if (parentMatch) setParentOriginId(parentMatch.originSessionId);
      } catch { /* Transient fetch failures leave the last known task list intact. */ }
      finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
      }
    };

    // Reset state and fetch whenever session changes.
    useEffect(() => {
      setOpen(false);
      setNotice('');
      setTasks([]);
      setParentOriginId('');
      if (!sessionId || !fetchImpl) return;
      const controller = new AbortController();
      void loadTasks(controller.signal);
      const isChild = visibility.getSnapshot().sessionIds.has(sessionId);
      if (isChild) {
        void fetchImpl(`/workbench/ui/api/dsh/sessions/${encodeURIComponent(sessionId)}`, {
          credentials: 'same-origin',
          signal: controller.signal,
        })
          .then(res => (res.ok ? res.json() : null))
          .then(info => {
            const jobId = info?.task?.jobId;
            if (!jobId || controller.signal.aborted) return null;
            return fetchImpl(`/workbench/ui/api/tasks/${encodeURIComponent(jobId)}`, {
              credentials: 'same-origin',
              signal: controller.signal,
            }).then(res => (res.ok ? res.json() : null));
          })
          .then(detail => {
            if (!mountedRef.current || controller.signal.aborted) return;
            const origin = detail?.originSessionId;
            if (typeof origin === 'string' && origin && origin !== sessionId) setParentOriginId(origin);
          })
          .catch(() => {});
      }
      return () => { controller.abort(); };
    }, [sessionId]);

    // Adaptive polling: faster when dropdown is open or tasks are active.
    const hasActive = tasks.some(task => {
      const kind = classifyTaskStatus(task);
      return kind === 'working' || kind === 'pending';
    });
    useEffect(() => {
      if (!sessionId || !fetchImpl) return;
      const interval = open || hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      const timer = setInterval(() => {
        void loadTasks();
      }, interval);
      return () => { clearInterval(timer); };
    }, [sessionId, open, hasActive]);

    // Dismiss on Escape or outside click while open.
    useEffect(() => {
      if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      const onKey = event => {
        if (event.key === 'Escape') setOpen(false);
      };
      const onPointerDown = event => {
        const container = rootRef.current;
        if (container && typeof container.contains === 'function' && !container.contains(event.target)) {
          setOpen(false);
        }
      };
      document.addEventListener('keydown', onKey);
      document.addEventListener('pointerdown', onPointerDown);
      return () => {
        document.removeEventListener('keydown', onKey);
        document.removeEventListener('pointerdown', onPointerDown);
      };
    }, [open]);

    const openTask = async task => {
      setNotice('');
      const localIds = visibility.getSnapshot().sessionIds;
      let targetSessionId = task.backendSessionId && localIds.has(task.backendSessionId)
        ? task.backendSessionId
        : undefined;
      if (!targetSessionId && task.backendTaskId && fetchImpl) {
        try {
          const response = await fetchImpl(`/workbench/ui/api/dsh/tasks/${encodeURIComponent(task.backendTaskId)}`, {
            credentials: 'same-origin',
          });
          if (response.ok) {
            const resolved = await response.json();
            if (resolved?.available === true && typeof resolved.sessionId === 'string' && resolved.sessionId) {
              targetSessionId = resolved.sessionId;
              visibility.noteLocalSession(targetSessionId);
            }
          }
        } catch { /* Fall through to remote / workbench handling. */ }
      }
      if (targetSessionId) {
        setOpen(false);
        ctx.uiWorkspace?.openSession?.(targetSessionId);
        return;
      }
      // Remote task: switch to the A2A Workbench panel via DSH's real layout service,
      // otherwise show an inline hint.
      const layout = ctx.get?.('layout') ?? ctx.layout;
      if (typeof layout?.selectPanel === 'function') {
        setOpen(false);
        layout.selectPanel(workbenchPanelId);
        return;
      }
      setNotice(task.backendTaskId ? t('remoteNotice') : t('openError'));
    };

    const ordered = orderOriginTasks(tasks);
    const runningCount = tasks.filter(task => classifyTaskStatus(task) === 'working').length;
    const pendingCount = tasks.filter(task => classifyTaskStatus(task) === 'pending').length;

    if (tasks.length === 0 && !parentOriginId) return null;

    const summaryParts = [];
    if (runningCount > 0) summaryParts.push(formatCopy(t, 'runningSummary', { count: runningCount }));
    if (pendingCount > 0) summaryParts.push(formatCopy(t, 'pendingSummary', { count: pendingCount }));
    summaryParts.push(formatCopy(t, 'totalSummary', { count: tasks.length }));

    return h('div', { ref: rootRef, className: 'oacp-a2a-hdr', 'data-oneagents-a2a-header': '' },
      parentOriginId
        ? h('button', {
          type: 'button',
          className: 'oacp-a2a-btn',
          title: t('backToParentTitle'),
          'data-a2a-back-parent': parentOriginId,
          onClick: () => { ctx.uiWorkspace?.openSession?.(parentOriginId); },
        }, h(BackArrowIcon), h('span', null, t('backToParent')))
        : null,
      tasks.length > 0
        ? h('button', {
          type: 'button',
          className: 'oacp-a2a-btn',
          title: t('triggerTitle'),
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          'data-a2a-tasks-trigger': '',
          onClick: () => {
            const next = !open;
            setOpen(next);
            setNotice('');
            if (next) {
              void loadTasks();
              void visibility.refresh();
            }
          },
        },
        h(SubagentBranchIcon),
        h('span', null, t('triggerLabel')),
        pendingCount > 0
          ? h('span', { className: 'oacp-a2a-dot oacp-a2a-dot-pending', 'data-a2a-indicator': 'pending' })
          : runningCount > 0
            ? h('span', { className: 'oacp-a2a-dot oacp-a2a-dot-working', 'data-a2a-indicator': 'working' })
            : null,
        h('span', { className: 'oacp-a2a-count', 'data-a2a-count': String(tasks.length) },
          runningCount > 0 ? `${runningCount}/${tasks.length}` : String(tasks.length)))
        : null,
      open
        ? h('div', { className: 'oacp-a2a-menu', role: 'menu', 'data-a2a-tasks-menu': '' },
          h('div', { className: 'oacp-a2a-menu-head' },
            h('div', { className: 'oacp-a2a-menu-title' },
              h('strong', null, t('panelTitle')),
              h('span', null, summaryParts.join(' · '))),
            h('button', {
              type: 'button',
              className: 'oacp-a2a-icon-btn',
              title: t('refresh'),
              disabled: loading,
              onClick: () => { void loadTasks(); void visibility.refresh(); },
            }, h(RefreshIcon))),
          notice ? h('div', { className: 'oacp-a2a-notice', role: 'status' }, notice) : null,
          h('div', { className: 'oacp-a2a-list' },
            ordered.length === 0
              ? h('div', { className: 'oacp-a2a-empty' }, t('empty'))
              : ordered.map(({ task, depth }) => {
                const kind = classifyTaskStatus(task);
                const isLocal = Boolean(task.backendSessionId && vis.sessionIds.has(task.backendSessionId));
                const alias = remoteAlias(task);
                const role = targetHint(task);
                const when = relativeTime(task.updatedAt, t);
                const badgeText = isLocal
                  ? t('localBadge')
                  : alias
                    ? `${t('remoteBadge')} · ${alias}`
                    : t('remoteBadge');
                return h('button', {
                  key: task.jobId,
                  type: 'button',
                  role: 'menuitem',
                  className: 'oacp-a2a-row',
                  style: depth > 0 ? { paddingLeft: `${9 + depth * 14}px` } : undefined,
                  title: isLocal ? t('openLocalHint') : t('openRemoteHint'),
                  'data-a2a-task-row': task.jobId,
                  'data-a2a-locality': isLocal ? 'local' : 'remote',
                  onClick: () => openTask(task),
                },
                h('span', { className: `oacp-a2a-dot oacp-a2a-dot-${kind}`, style: { marginTop: '5px' } }),
                h('div', { className: 'oacp-a2a-row-body' },
                  h('div', { className: 'oacp-a2a-row-top' },
                    h('span', { className: 'oacp-a2a-row-title' }, task.title || task.jobId),
                    h('span', { className: `oacp-a2a-pill${isLocal ? ' oacp-a2a-pill-local' : ''}` }, badgeText)),
                  h('div', { className: 'oacp-a2a-row-meta' },
                    h('span', null, statusLabel(kind, t)),
                    role ? h('span', null, `· ${role}`) : null,
                    when ? h('span', null, `· ${when}`) : null)));
              })),
          h('div', { className: 'oacp-a2a-foot' },
            h('span', null, t('hideSidebarLabel')),
            h('button', {
              type: 'button',
              className: 'oacp-a2a-toggle',
              'aria-pressed': vis.enabled ? 'true' : 'false',
              'data-a2a-sidebar-toggle': '',
              onClick: () => { visibility.toggle(); },
            }, vis.enabled
              ? formatCopy(t, 'hiddenCount', { count: vis.hiddenCount })
              : t('shownState'))))
        : null);
  }

  const disposers = [];
  if (typeof disposeLocale === 'function') disposers.push(disposeLocale);

  const disposeHeader = ctx.slots?.inject?.('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: A2A_HEADER_ACTION_ID,
    order: 12,
    inject: sessionId => ({ sessionId }),
  }, A2AHeaderAction));
  if (typeof disposeHeader === 'function') disposers.push(disposeHeader);

  if (typeof ctx.commandUi?.register === 'function') {
    const disposeCommand = ctx.commandUi.register({
      name: A2A_SIDEBAR_COMMAND_NAME,
      label: () => t('commandLabel'),
      description: () => t('commandDesc'),
      available: () => true,
      ui: {
        kind: 'popupSelect',
        options: async () => {
          const snap = visibility.getSnapshot();
          return [
            {
              id: 'hide',
              label: t('commandHide'),
              detail: t('commandHideDetail'),
              active: snap.enabled,
            },
            {
              id: 'show',
              label: t('commandShow'),
              detail: t('commandShowDetail'),
              active: !snap.enabled,
            },
          ];
        },
        onSelect: async option => {
          visibility.setEnabled(option.id === 'hide');
        },
      },
    });
    if (typeof disposeCommand === 'function') disposers.push(disposeCommand);
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose?.(); } catch { /* Ignore teardown errors. */ }
    }
  };
}
