/**
 * Native-aligned A2A subagent UI inside DSH:
 * 1. Parent-session header count pill + portaled fixed dropdown (`conversation.session.header.actions`)
 * 2. Child-session native breadcrumb & sibling switcher (`conversation.session.header.lineage`)
 * 3. Sidebar hide/show options inside DSH's "View options" (视图选项) menu + `/a2a-sessions` command
 *
 * Leaves A2A execution on ordinary DSH sessions while borrowing DSH's native subagent navigation UX.
 */
import { createElement as h, useEffect, useRef, useState } from 'react';
import {
  activeTaskTimeAnchor,
  attemptRoundOf,
  classifyTaskStatus,
  collectReachableOriginTasks,
  mapTaskToPanelStatus,
  orderOriginTasks,
  resolveAncestorChain,
} from './a2a-subagent-model.js';
import { isSuperAgentSession } from './a2a-sidebar-visibility.js';

export {
  activeTaskTimeAnchor,
  attemptRoundOf,
  classifyTaskStatus,
  collectReachableOriginTasks,
  mapTaskToPanelStatus,
  orderOriginTasks,
  resolveAncestorChain,
};
export const A2A_PANEL_ACTIVITY_ID = 'a2a-tasks';
export const A2A_HEADER_ACTION_ID = 'oneagents-a2a-tasks';
export const A2A_HEADER_LINEAGE_ID = 'oneagents-a2a-lineage';
export const A2A_SIDEBAR_COMMAND_NAME = 'a2a-sessions';
const DEFAULT_WORKBENCH_PANEL = 'oneagents-a2a-workbench';
const SUBAGENT_CHAT_ADDRESS = 'dsh-resource://subagentchat/session/';

const STYLE_ID = 'oneagents-a2a-subagent-ui-style';
const VIEW_OPTIONS_ATTR = 'data-oneagents-a2a-view-options';

function loadOptional(loader) {
  try { return loader(); } catch { return undefined; }
}

const reactDom = loadOptional(() => require('react-dom'));

function renderPortal(node) {
  if (typeof reactDom?.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
    return reactDom.createPortal(node, document.body);
  }
  return node;
}

const dictionaries = {
  zh: {
    triggerLabel: 'A2A 子任务',
    triggerTitle: '当前会话派发的 A2A 任务',
    panelTitle: 'A2A 子任务',
    siblingsTitle: '同级 A2A 子任务',
    refresh: '刷新',
    empty: '当前会话尚未派发 A2A 任务',
    runningSummary: '{count} 运行中',
    pendingSummary: '{count} 待处理',
    totalSummary: '共 {count} 项',
    localBadge: '本机',
    remoteBadge: '远端',
    statusWorking: '执行中',
    statusWaiting: '排队中',
    statusPending: '待审批',
    statusCompleted: '已完成',
    statusFailed: '异常',
    statusCanceled: '已取消',
    statusInactive: '未活跃',
    roundBadge: '第 {count} 轮',
    openLocalHint: '点击在当前窗口打开该会话',
    openRemoteHint: '远端任务，点击在 A2A 工作台查看',
    openSidebar: '在右侧栏打开',
    openSidebarAria: '在右侧栏打开 {label}',
    hoverRole: '执行角色：{role}',
    hoverFrom: '来自：{path}',
    remoteNotice: '该任务运行在远端节点，请打开左侧「A2A 工作台」查看详情。',
    openError: '无法打开该任务对应的会话。',
    backToParent: '返回父会话',
    backToParentTitle: '切换回派发该 A2A 任务的父会话',
    switcherAria: '切换同级 A2A 子任务，当前 {title}',
    hideSidebarLabel: '左侧边栏隐藏 A2A 会话',
    hiddenCount: '已隐藏 {count}',
    shownState: '已显示',
    viewOptionsSection: 'A2A 子会话',
    viewOptionsHide: '隐藏 A2A 子会话',
    viewOptionsHideCount: '隐藏 A2A 子会话 ({count})',
    viewOptionsShow: '显示全部 A2A 子会话',
    viewOptionsSuperAgentSection: 'SuperAgent 会话',
    viewOptionsSuperAgentHide: '隐藏 SuperAgent 会话',
    viewOptionsSuperAgentHideCount: '隐藏 SuperAgent 会话 ({count})',
    viewOptionsSuperAgentShow: '显示全部 SuperAgent 会话',
    commandLabel: 'A2A 侧边栏显示',
    commandDesc: '切换是否在左侧边栏隐藏本机 A2A 子会话',
    commandHide: '隐藏左侧边栏中的 A2A 会话',
    commandHideDetail: '在左侧工作区列表隐藏本机 A2A 派发会话，通过父会话顶栏进入',
    commandShow: '显示左侧边栏中的 A2A 会话',
    commandShowDetail: '在左侧工作区列表恢复显示全部本机 A2A 派发会话',
    commandSuperAgentLabel: 'SuperAgent 侧边栏显示',
    commandSuperAgentDesc: '切换是否在左侧边栏隐藏 SuperAgent 常驻与历史会话',
    commandSuperAgentHide: '隐藏左侧边栏中的 SuperAgent 会话',
    commandSuperAgentHideDetail: '在左侧工作区列表隐藏 resident、dsh-superagent-* 及换壳历史会话',
    commandSuperAgentShow: '显示左侧边栏中的 SuperAgent 会话',
    commandSuperAgentShowDetail: '在左侧工作区列表恢复显示全部 SuperAgent 会话',
    justNow: '刚刚',
    minutesAgo: '{count} 分钟前',
    hoursAgo: '{count} 小时前',
    daysAgo: '{count} 天前',
  },
  en: {
    triggerLabel: 'A2A Tasks',
    triggerTitle: 'A2A tasks dispatched from this session',
    panelTitle: 'A2A Tasks',
    siblingsTitle: 'Sibling A2A Tasks',
    refresh: 'Refresh',
    empty: 'No A2A tasks dispatched from this session',
    runningSummary: '{count} running',
    pendingSummary: '{count} pending',
    totalSummary: '{count} total',
    localBadge: 'Local',
    remoteBadge: 'Remote',
    statusWorking: 'Running',
    statusWaiting: 'Waiting',
    statusPending: 'Needs attention',
    statusCompleted: 'Completed',
    statusFailed: 'Failed',
    statusCanceled: 'Canceled',
    statusInactive: 'Inactive',
    roundBadge: 'Round {count}',
    openLocalHint: 'Open this session',
    openRemoteHint: 'Remote task — open in A2A Workbench',
    openSidebar: 'Open in right sidebar',
    openSidebarAria: 'Open {label} in right sidebar',
    hoverRole: 'Target: {role}',
    hoverFrom: 'From: {path}',
    remoteNotice: 'This task runs on a remote host; open the A2A Workbench panel to inspect it.',
    openError: 'Could not open the session for this task.',
    backToParent: 'Parent',
    backToParentTitle: 'Return to the parent session that dispatched this A2A task',
    switcherAria: 'Switch sibling A2A task, current {title}',
    hideSidebarLabel: 'Hide A2A sessions in sidebar',
    hiddenCount: '{count} hidden',
    shownState: 'Shown',
    viewOptionsSection: 'A2A Sessions',
    viewOptionsHide: 'Hide A2A sessions',
    viewOptionsHideCount: 'Hide A2A sessions ({count})',
    viewOptionsShow: 'Show all A2A sessions',
    viewOptionsSuperAgentSection: 'SuperAgent Sessions',
    viewOptionsSuperAgentHide: 'Hide SuperAgent sessions',
    viewOptionsSuperAgentHideCount: 'Hide SuperAgent sessions ({count})',
    viewOptionsSuperAgentShow: 'Show all SuperAgent sessions',
    commandLabel: 'A2A Sidebar',
    commandDesc: 'Toggle hiding local A2A child sessions from the left sidebar',
    commandHide: 'Hide A2A sessions in left sidebar',
    commandHideDetail: 'Hide local A2A task sessions from the workspace sidebar; open them from the parent header',
    commandShow: 'Show A2A sessions in left sidebar',
    commandShowDetail: 'Show all local A2A task sessions in the workspace sidebar',
    commandSuperAgentLabel: 'SuperAgent Sidebar',
    commandSuperAgentDesc: 'Toggle hiding SuperAgent resident and retired sessions from the left sidebar',
    commandSuperAgentHide: 'Hide SuperAgent sessions in left sidebar',
    commandSuperAgentHideDetail: 'Hide resident, dsh-superagent-*, and rotated SuperAgent sessions from the workspace sidebar',
    commandSuperAgentShow: 'Show SuperAgent sessions in left sidebar',
    commandSuperAgentShowDetail: 'Show all SuperAgent sessions in the workspace sidebar',
    justNow: 'just now',
    minutesAgo: '{count}m ago',
    hoursAgo: '{count}h ago',
    daysAgo: '{count}d ago',
  },
};

const STYLES = `
.oacp-a2a-hdr { position: relative; display: inline-flex; align-items: center; gap: 4px; }
.oacp-a2a-btn {
  position: relative;
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 4px;
  border-radius: 6px; border: 1px solid transparent;
  background: transparent; color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px; font-weight: 500; line-height: 1; cursor: pointer; white-space: nowrap;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
/* Header chips stay logo + count. The words remain for the accessible name and tooltip. */
.oacp-a2a-label {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.oacp-a2a-btn:hover, .oacp-a2a-btn[aria-expanded="true"] {
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.oacp-a2a-btn[aria-expanded="true"] { border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.24)); }
.oacp-a2a-count {
  display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px;
  padding: 0 4px; border-radius: 999px; font-size: 11px; font-weight: 600;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16)); color: var(--dsw-alias-label-primary, inherit);
}
.oacp-a2a-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; display: inline-block; }
.oacp-a2a-dot-working { background: #3b82f6; box-shadow: 0 0 0 2px rgba(59,130,246,.28); }
.oacp-a2a-dot-pending { background: #dc2626; box-shadow: 0 0 0 2px rgba(220,38,38,.28); }
.oacp-a2a-dot-completed { background: #16a34a; }
.oacp-a2a-dot-failed { background: #ef4444; }
.oacp-a2a-dot-idle { background: #9ca3af; }
.oacp-a2a-crumb {
  display: inline-flex; align-items: center; gap: 2px; min-width: 0; max-width: 100%;
  font-size: 13px; line-height: 1.3;
}
.oacp-a2a-crumb-parent {
  display: inline-flex; align-items: center; max-width: 180px; height: 26px; padding: 0 6px;
  border: 0; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9));
  font-size: inherit; font-weight: 500; cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  transition: background-color .12s ease, color .12s ease;
}
.oacp-a2a-crumb-parent:hover {
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.oacp-a2a-crumb-current {
  display: inline-flex; align-items: center; max-width: 240px; height: 26px; padding: 0 6px;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: inherit; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.oacp-a2a-crumb-sep {
  color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.55));
  user-select: none; padding: 0 1px; flex: none;
}
.oacp-a2a-switcher {
  display: inline-flex; align-items: center; gap: 4px; max-width: 240px; height: 26px; padding: 0 7px;
  border: 0; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: inherit; font-weight: 600; cursor: pointer; min-width: 0;
  transition: background-color .12s ease;
}
.oacp-a2a-switcher:hover, .oacp-a2a-switcher[aria-expanded="true"] {
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.14));
}
.oacp-a2a-switcher-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oacp-a2a-menu {
  box-sizing: border-box;
  position: fixed; z-index: 1200; width: 340px; max-width: calc(100vw - 24px);
  border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28));
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #1f232b));
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0,0,0,.28)); overflow: hidden;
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
.oacp-a2a-list { max-height: min(360px, calc(100dvh - 140px)); overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 2px; }
.oacp-a2a-row {
  display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 8px 9px; border: 0; border-radius: 7px;
  background: transparent; color: inherit; text-align: left; cursor: pointer;
}
.oacp-a2a-row:hover { background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.14)); }
.oacp-a2a-row[aria-current="page"] { background: rgba(59,130,246,.1); }
.oacp-a2a-row-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.oacp-a2a-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.oacp-a2a-row-title { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.oacp-a2a-pill {
  flex: none; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 500;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16)); color: var(--dsw-alias-label-secondary, inherit);
}
.oacp-a2a-pill-local { color: #2563eb; background: rgba(37,99,235,.12); }
.oacp-a2a-pill-round { color: #7c3aed; background: rgba(124,58,237,.12); }
.oacp-a2a-row-meta {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  font-size: 11px; color: var(--dsw-alias-label-secondary, rgba(128,128,128,.9));
}
.oacp-a2a-check { flex: none; color: #3b82f6; margin-top: 2px; }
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
.oacp-a2a-vo-group { display: flex; flex-direction: column; }
.oacp-a2a-vo-sep {
  height: 0.5px; margin: 3px 8px;
  background: var(--dsw-alias-border-l2, rgba(128,128,128,.2));
}
.oacp-a2a-vo-label {
  padding: 3px 8px; font-size: 11px; line-height: 15px;
  color: var(--dsw-alias-label-tertiary, rgba(128,128,128,.85)); user-select: none;
}
.oacp-a2a-vo-wrap { position: relative; }
.oacp-a2a-vo-item {
  display: flex; align-items: center; gap: 6px; width: 100%; box-sizing: border-box;
  min-height: 30px; padding: 4px 8px; border: none; border-radius: var(--dsw-radius-md, 8px);
  background: transparent; color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
}
@media (hover: hover) {
  .oacp-a2a-vo-item:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14));
  }
}
.oacp-a2a-vo-item:focus-visible:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); outline: none;
}
.oacp-a2a-vo-item-icon {
  display: inline-flex; flex: none; width: 14px; height: 14px; align-items: center; justify-content: center;
  color: var(--dsw-alias-menu-icon, var(--dsw-alias-label-tertiary, inherit));
}
.oacp-a2a-vo-item-icon svg, .oacp-a2a-vo-item-check svg { width: 14px; height: 14px; }
.oacp-a2a-vo-item-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oacp-a2a-vo-item-check {
  display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; flex: none;
  color: var(--dsw-alias-label-primary, inherit);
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

function panelStatusLabel(status, t) {
  switch (status) {
    case 'running': return t('statusWorking');
    case 'attention': return t('statusPending');
    case 'waiting': return t('statusWaiting');
    case 'done': return t('statusCompleted');
    case 'failed': return t('statusFailed');
    case 'canceled': return t('statusCanceled');
    default: return t('statusInactive');
  }
}

function parseTimestampMs(iso) {
  if (typeof iso === 'number' && Number.isFinite(iso)) return iso;
  if (typeof iso !== 'string' || !iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const activatedChatBindings = new WeakSet();

/**
 * Activate DSH 0.3's `'chat'` target on a session's `BoundConversation` via public API.
 *
 * Historical A2A child sessions can have a stale `session_projcache` stuck at `blank: true`
 * even though their event log has turns. In DSH 0.3, `DefaultConversationViews` returns `null`
 * whenever `session.blank && conversation.activeTargets.size === 0`, preventing `<Chat>` from
 * mounting and calling `activate('chat')` (a chicken-and-egg deadlock that keeps the main pane
 * stuck on the "Start conversation" hero). Subscribing once to `target('chat')` calls
 * `BoundConversation.activate('chat')`, keeping `'chat'` active after immediate unsubscribe;
 * genuinely empty sessions keep `isActive === false` so there is no side effect on real blanks.
 */
export function activateSessionChatView(ctx, sessionId) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  try {
    const sessions = readService(ctx, 'sessions');
    const uiConversation = readService(ctx, 'uiConversation');
    const getBinding = sessions?.binding;
    const getConv = uiConversation?.binding;
    if (typeof getBinding !== 'function' || typeof getConv !== 'function') return false;
    const sessionBinding = getBinding.call(sessions, sessionId);
    if (!sessionBinding || (typeof sessionBinding !== 'object' && typeof sessionBinding !== 'function')) {
      return false;
    }
    if (activatedChatBindings.has(sessionBinding)) return true;
    const conv = getConv.call(uiConversation, sessionBinding);
    const target = conv?.target?.('chat');
    if (typeof target?.subscribe !== 'function') return false;
    const unsub = target.subscribe(() => {});
    if (typeof unsub === 'function') {
      try { unsub(); } catch { /* Ignore unsubscribe errors. */ }
    }
    activatedChatBindings.add(sessionBinding);
    return true;
  } catch {
    return false;
  }
}

function readService(ctx, name) {
  if (!ctx) return undefined;
  if (typeof ctx.get === 'function') {
    try {
      const viaGet = ctx.get(name);
      if (viaGet !== undefined) return viaGet;
    } catch { /* Ignore Cordis proxy lookup errors. */ }
  }
  try { return ctx[name]; } catch { return undefined; }
}

function ensureSessionSummaryRegistered(ctx, sessionId, options = {}) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  const sessions = readService(ctx, 'sessions');
  if (typeof sessions?.handleSessionAdded !== 'function') return false;
  try {
    // Register a minimal summary without `parentSessionId` so `dsh-client-sessions`
    // opens it via `{ kind: 'session', sessionId }` (ordinary session RPC, not native
    // `subagentCatalog`), while `origin: 'subagent'` keeps it out of the top-level sidebar.
    const title = typeof options?.title === 'string' && options.title.trim() ? options.title.trim() : undefined;
    sessions.handleSessionAdded({
      sessionId,
      updatedAt: Date.now(),
      running: false,
      blank: options?.executed === false,
      agentAvailable: false,
      origin: 'subagent',
      ...(title ? { title, displayTitle: title } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function notifyEmbedParentSession(sessionId, options) {
  if (options?.fromEmbedParent) return;
  const win = globalThis.window;
  if (!win || !win.__DSH_EMBED_MODE__ || !win.parent || win.parent === win) return;
  if (typeof win.parent.postMessage !== 'function') return;
  try {
    win.parent.postMessage(
      {
        type: 'dreammate:embed-session-selected',
        targetKey: typeof win.__DSH_EMBED_MODE__.targetKey === 'string' ? win.__DSH_EMBED_MODE__.targetKey : '',
        sessionId,
        urgent: false,
      },
      win.location?.origin || '*',
    );
  } catch { /* Best-effort cross-frame handoff hint. */ }
}

/**
 * Safely open a DSH session in the main workspace view.
 * Refreshes session list / stale `blank: true` projections before calling `uiWorkspace.openSession`,
 * registers unlisted local A2A sessions (e.g. isolation-worktree sessions outside user workspaces)
 * via `sessions.handleSessionAdded` when needed, and activates DSH 0.3's `'chat'` target so
 * `ConversationMainPanel` does not stay locked on the blank "Start conversation" hero.
 */
export async function openSessionSafe(ctx, sessionId, options = {}) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  notifyEmbedParentSession(sessionId, options);
  const getSummary = () => ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId];
  if (!getSummary() && typeof ctx.sessions?.refresh === 'function') {
    try { await ctx.sessions.refresh(); } catch { /* Best-effort session list sync. */ }
  }
  const currentSummary = getSummary();
  if ((!currentSummary || currentSummary.blank === true) && typeof ctx.sessions?.refreshProjections === 'function') {
    try { await ctx.sessions.refreshProjections(sessionId); } catch { /* Best-effort projection sync. */ }
  }
  const uiWorkspace = readService(ctx, 'uiWorkspace');
  if (typeof uiWorkspace?.openSession !== 'function') return false;
  try {
    uiWorkspace.openSession(sessionId);
    activateSessionChatView(ctx, sessionId);
    return true;
  } catch {
    if (typeof ctx.sessions?.refresh === 'function') {
      try { await ctx.sessions.refresh(); } catch { /* Ignore. */ }
    }
    if (!getSummary()) {
      ensureSessionSummaryRegistered(ctx, sessionId, options);
    }
    if (typeof ctx.sessions?.refreshProjections === 'function') {
      try { await ctx.sessions.refreshProjections(sessionId); } catch { /* Ignore. */ }
    }
    try {
      uiWorkspace.openSession(sessionId);
      activateSessionChatView(ctx, sessionId);
      return true;
    } catch {
      if (ensureSessionSummaryRegistered(ctx, sessionId, options)) {
        try {
          uiWorkspace.openSession(sessionId);
          activateSessionChatView(ctx, sessionId);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
}

/**
 * Open a local A2A child session inside DSH 0.3's right sidebar (`subagentchat` resource),
 * matching native SubagentRowActions (`dsh-resource://subagentchat/session/<id>`).
 */
export async function openSessionAsideSafe(ctx, sessionId, options = {}) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  notifyEmbedParentSession(sessionId, options);
  const getSummary = () => ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId];
  if (!getSummary() && typeof ctx.sessions?.refresh === 'function') {
    try { await ctx.sessions.refresh(); } catch { /* Ignore. */ }
  }
  if (!getSummary()) {
    ensureSessionSummaryRegistered(ctx, sessionId, options);
  }
  const currentSummary = getSummary();
  if ((!currentSummary || currentSummary.blank === true) && typeof ctx.sessions?.refreshProjections === 'function') {
    try { await ctx.sessions.refreshProjections(sessionId); } catch { /* Ignore. */ }
  }
  const sidebarRight = readService(ctx, 'sidebarRight');
  if (typeof sidebarRight?.openResource === 'function') {
    try {
      sidebarRight.openResource(`${SUBAGENT_CHAT_ADDRESS}${encodeURIComponent(sessionId)}`, {
        kind: 'subagentchat',
        preferNewPane: true,
      });
      activateSessionChatView(ctx, sessionId);
      return true;
    } catch { /* Fall through to main workspace open. */ }
  }
  return openSessionSafe(ctx, sessionId, options);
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

function computeFixedMenuCoords(triggerEl, align, menuEl) {
  if (!triggerEl || typeof triggerEl.getBoundingClientRect !== 'function') {
    return { top: 44, left: 16 };
  }
  const rect = triggerEl.getBoundingClientRect();
  const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 800;
  const measured = menuEl && typeof menuEl.getBoundingClientRect === 'function' ? menuEl.getBoundingClientRect() : null;
  const menuWidth = measured && measured.width > 0 ? measured.width : Math.min(340, Math.max(220, vw - 24));
  const menuHeight = measured && measured.height > 0 ? measured.height : Math.min(440, Math.max(200, vh - 48));
  const rawLeft = align === 'left' ? rect.left : rect.right - menuWidth;
  const left = Math.max(12, Math.min(rawLeft, vw - menuWidth - 12));
  const preferredTop = rect.bottom + 6;
  const fitsBelow = preferredTop + menuHeight <= vh - 12;
  const aboveTop = rect.top - menuHeight - 6;
  const rawTop = fitsBelow ? preferredTop : (aboveTop >= 12 ? aboveTop : vh - menuHeight - 12);
  const top = Math.max(12, Math.min(rawTop, Math.max(12, vh - menuHeight - 12)));
  return { top: Math.round(top), left: Math.round(left) };
}

function SubagentBranchIcon({ size = 14 } = {}) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: size >= 16 ? 1.6 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('circle', { cx: 6, cy: 6, r: 2.5 }),
  h('circle', { cx: 18, cy: 6, r: 2.5 }),
  h('circle', { cx: 12, cy: 18, r: 2.5 }),
  h('path', { d: 'M8.2 7.2L11 15.6M15.8 7.2L13 15.6' }));
}

function A2AActivityIcon() {
  return h(SubagentBranchIcon, { size: 16 });
}

function ChevronRightIcon() {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('polyline', { points: '9 6 15 12 9 18' }));
}

function ChevronDownIcon() {
  return h('svg', {
    width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    style: { flex: 'none', opacity: 0.72 },
  },
  h('polyline', { points: '6 9 12 15 18 9' }));
}

function CheckIcon() {
  return h('svg', {
    width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    className: 'oacp-a2a-check',
  },
  h('polyline', { points: '20 6 9 17 4 12' }));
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

const EYE_OFF_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
const EYE_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const CHECK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

const NOOP_USE_SESSION = selector => selector(undefined);

function getClassString(el) {
  if (!el || typeof el !== 'object') return '';
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('class');
    if (typeof attr === 'string' && attr.trim()) return attr.trim();
  }
  return typeof el.className === 'string' ? el.className.trim() : '';
}

function childElementsOf(el) {
  if (!el || !el.children) return [];
  return Array.isArray(el.children) ? el.children : Array.from(el.children);
}

function tagOf(el) {
  return typeof el?.tagName === 'string' ? el.tagName.toLowerCase() : '';
}

/**
 * Inspect DSH's rendered `<Menu dense>` DOM to mount inside `.viewport` (`[role="presentation"]`)
 * and inherit the exact native CSS module class names + check SVG of sibling menu items.
 * Falls back cleanly to our `--dsw-*`-aligned `.oacp-a2a-vo-*` classes when native nodes are absent.
 */
function inspectNativeViewOptionsMenu(menuEl) {
  const directChildren = childElementsOf(menuEl);
  const viewport = directChildren.find(child =>
    child?.getAttribute?.('role') === 'presentation'
    && (child.querySelector?.('[role="menuitem"]') || child.querySelector?.('[role="separator"]'))
  ) ?? directChildren.find(child => child?.getAttribute?.('role') === 'presentation')
    ?? menuEl;

  const viewportChildren = childElementsOf(viewport);
  const sepEl = viewport.querySelector?.('[role="separator"]') ?? null;
  const labelEl = viewportChildren.find(child =>
    child?.getAttribute?.('role') === 'presentation'
    && !child.querySelector?.('[role="menuitem"]')
  ) ?? null;

  const nativeBtns = (typeof viewport.querySelectorAll === 'function'
    ? Array.from(viewport.querySelectorAll('[role="menuitem"]'))
    : []
  ).filter(btn => tagOf(btn) === 'button' && !btn.getAttribute?.('data-a2a-vo-option'));

  const directSvgOf = btn => childElementsOf(btn).find(child => tagOf(child) === 'svg') ?? null;
  const selectedBtn = nativeBtns.find(btn => Boolean(directSvgOf(btn))) ?? null;
  // Prefer an unselected native item so we inherit pure `.item` without `.selected`/`.selectedFill`.
  const plainBtn = nativeBtns.find(btn => !directSvgOf(btn)) ?? nativeBtns[0] ?? null;

  const parentOfPlain = plainBtn?.parentElement ?? plainBtn?.parentNode ?? null;
  const itemWrapEl = parentOfPlain && parentOfPlain !== viewport && parentOfPlain !== menuEl
    ? parentOfPlain
    : null;

  const plainChildren = childElementsOf(plainBtn);
  const iconEl = plainChildren.find(child =>
    tagOf(child) === 'span' && child.getAttribute?.('aria-hidden') === 'true'
  ) ?? null;
  const textEl = plainChildren.find(child =>
    tagOf(child) === 'span' && child !== iconEl
  ) ?? null;
  const nativeCheckSvg = selectedBtn ? directSvgOf(selectedBtn) : null;

  return {
    viewport,
    sepClass: getClassString(sepEl),
    labelClass: getClassString(labelEl),
    itemWrapClass: getClassString(itemWrapEl),
    itemClass: getClassString(plainBtn),
    iconClass: getClassString(iconEl),
    textClass: getClassString(textEl),
    checkClass: getClassString(nativeCheckSvg),
    nativeCheckSvg,
  };
}

function dismissHostMenu(menuEl) {
  const doc = menuEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.dispatchEvent !== 'function') return;
  try {
    // DSH `<Menu>` listens on `document` capture-phase `keydown` for `Escape` to run `onClose()`
    // and restore focus to the anchor button.
    const event = typeof KeyboardEvent === 'function'
      ? new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      : { type: 'keydown', key: 'Escape', bubbles: true, cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    doc.dispatchEvent(event);
  } catch { /* Ignore menu dismiss errors in non-browser environments. */ }
}

function resolveNativeLineage(ctx) {
  const entries = ctx.slots?.entries?.('conversation.session.header.lineage');
  if (!Array.isArray(entries) && !(entries && typeof entries[Symbol.iterator] === 'function')) return undefined;
  const candidates = [...entries].filter(entry => entry?.options?.id !== A2A_HEADER_LINEAGE_ID);
  return candidates.find(entry => entry?.locale === 'subagent' || entry?.options?.locale === 'subagent')
    ?? candidates.sort((a, b) => (a?.options?.priority ?? 0) - (b?.options?.priority ?? 0))[0];
}

/**
 * Identify DSH's portaled Workspace "View options" (视图选项) menu (`WorkspaceBrowser.tsx:ViewOptionsMenu`),
 * whose `listClassName` includes `viewOptionsMenu`.
 */
export function isViewOptionsMenuElement(node) {
  if (!node || typeof node !== 'object' || typeof node.getAttribute !== 'function') return false;
  if (node.getAttribute('role') !== 'menu') return false;
  const cls = typeof node.className === 'string' ? node.className : (node.getAttribute('class') ?? '');
  if (cls.includes('viewOptionsMenu')) return true;
  // Resilient text fallback if CSS module class naming changes in a future DSH build.
  const text = typeof node.textContent === 'string' ? node.textContent : '';
  const lower = text.toLowerCase();
  return (text.includes('隐藏已归档') && text.includes('分组方式'))
    || (lower.includes('hide archived') && lower.includes('group by'));
}

/**
 * Inject our A2A hide/show options directly into DSH's portaled "View options" (视图选项)
 * dropdown menu alongside group/order/archived filters.
 * Mounts inside DSH's `.viewport` (`[role="presentation"]`), inherits native sibling item
 * classes and check SVG so visual styling matches 1:1, dismisses the menu via `Escape` on
 * selection, and cleans up completely on disposal.
 */
export function installViewOptionsToggle(visibility, t) {
  if (typeof document === 'undefined' || !document.body) return () => {};
  const mountedWrappers = new Set();
  const wrapperMeta = new WeakMap();

  const hasSuperAgentToggle = typeof visibility?.setSuperAgentEnabled === 'function';

  const syncButtonCheck = (btn, checked, native, checkAttr = 'data-a2a-vo-check') => {
    const existing = btn.querySelector?.(`[${checkAttr}]`);
    if (!checked) {
      existing?.remove?.();
      return;
    }
    if (existing) return;
    if (native?.nativeCheckSvg && typeof native.nativeCheckSvg.cloneNode === 'function') {
      const cloned = native.nativeCheckSvg.cloneNode(true);
      cloned.setAttribute?.(checkAttr, '');
      cloned.setAttribute?.('aria-hidden', 'true');
      btn.append(cloned);
      return;
    }
    const check = document.createElement('span');
    check.className = native?.checkClass || 'oacp-a2a-vo-item-check';
    check.setAttribute(checkAttr, '');
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = CHECK_SVG;
    btn.append(check);
  };

  const updateWrapper = (wrapper, snap) => {
    const native = wrapperMeta.get(wrapper);
    const hideBtn = wrapper.querySelector?.('[data-a2a-vo-option="hide"]');
    const showBtn = wrapper.querySelector?.('[data-a2a-vo-option="show"]');
    if (hideBtn) {
      hideBtn.setAttribute('aria-checked', snap.enabled ? 'true' : 'false');
      const textEl = hideBtn.querySelector?.('[data-a2a-vo-text]');
      if (textEl) {
        textEl.textContent = snap.localSessionCount > 0
          ? formatCopy(t, 'viewOptionsHideCount', { count: snap.localSessionCount })
          : t('viewOptionsHide');
      }
      syncButtonCheck(hideBtn, snap.enabled, native, 'data-a2a-vo-check');
    }
    if (showBtn) {
      showBtn.setAttribute('aria-checked', snap.enabled ? 'false' : 'true');
      syncButtonCheck(showBtn, !snap.enabled, native, 'data-a2a-vo-check');
    }
    if (hasSuperAgentToggle) {
      const saEnabled = snap.superAgentEnabled !== false;
      const saCount = Number.isFinite(snap.superAgentSessionCount) ? snap.superAgentSessionCount : 0;
      const saHideBtn = wrapper.querySelector?.('[data-sa-vo-option="hide"]');
      const saShowBtn = wrapper.querySelector?.('[data-sa-vo-option="show"]');
      if (saHideBtn) {
        saHideBtn.setAttribute('aria-checked', saEnabled ? 'true' : 'false');
        const textEl = saHideBtn.querySelector?.('[data-sa-vo-text]');
        if (textEl) {
          textEl.textContent = saCount > 0
            ? formatCopy(t, 'viewOptionsSuperAgentHideCount', { count: saCount })
            : t('viewOptionsSuperAgentHide');
        }
        syncButtonCheck(saHideBtn, saEnabled, native, 'data-sa-vo-check');
      }
      if (saShowBtn) {
        saShowBtn.setAttribute('aria-checked', saEnabled ? 'false' : 'true');
        syncButtonCheck(saShowBtn, !saEnabled, native, 'data-sa-vo-check');
      }
    }
  };

  const makeOptionRow = (optionId, iconSvg, labelText, native, menuEl, onPick, attrPrefix = 'data-a2a-vo') => {
    const itemWrap = document.createElement('div');
    itemWrap.className = native.itemWrapClass || 'oacp-a2a-vo-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = native.itemClass || 'oacp-a2a-vo-item';
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute(`${attrPrefix}-option`, optionId);

    const icon = document.createElement('span');
    icon.className = native.iconClass || 'oacp-a2a-vo-item-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = iconSvg;

    const text = document.createElement('span');
    text.className = native.textClass || 'oacp-a2a-vo-item-text';
    text.setAttribute(`${attrPrefix}-text`, '');
    text.textContent = labelText;

    btn.append(icon, text);
    // Keep click bubbling to DSH's `<Menu>` list handler (`afterSelection` focus hook) and
    // dispatch `Escape` so DSH's menu closes cleanly like native `onSelect` options.
    btn.addEventListener('click', event => {
      event.preventDefault?.();
      onPick();
      dismissHostMenu(menuEl);
    });
    itemWrap.append(btn);
    return itemWrap;
  };

  const attachToMenu = menuEl => {
    if (!menuEl || menuEl.querySelector?.(`[${VIEW_OPTIONS_ATTR}]`)) return;
    const native = inspectNativeViewOptionsMenu(menuEl);

    const wrapper = document.createElement('div');
    wrapper.className = 'oacp-a2a-vo-group';
    wrapper.setAttribute(VIEW_OPTIONS_ATTR, '');

    const sep = document.createElement('div');
    sep.className = native.sepClass || 'oacp-a2a-vo-sep';
    sep.setAttribute('role', 'separator');

    const label = document.createElement('div');
    label.className = native.labelClass || 'oacp-a2a-vo-label';
    label.setAttribute('role', 'presentation');
    label.textContent = t('viewOptionsSection');

    const hideRow = makeOptionRow('hide', EYE_OFF_SVG, t('viewOptionsHide'), native, menuEl, () => visibility.setEnabled(true), 'data-a2a-vo');
    const showRow = makeOptionRow('show', EYE_SVG, t('viewOptionsShow'), native, menuEl, () => visibility.setEnabled(false), 'data-a2a-vo');

    wrapper.append(sep, label, hideRow, showRow);
    if (hasSuperAgentToggle) {
      const saSep = document.createElement('div');
      saSep.className = native.sepClass || 'oacp-a2a-vo-sep';
      saSep.setAttribute('role', 'separator');

      const saLabel = document.createElement('div');
      saLabel.className = native.labelClass || 'oacp-a2a-vo-label';
      saLabel.setAttribute('role', 'presentation');
      saLabel.textContent = t('viewOptionsSuperAgentSection');

      const saHideRow = makeOptionRow('hide', EYE_OFF_SVG, t('viewOptionsSuperAgentHide'), native, menuEl, () => visibility.setSuperAgentEnabled(true), 'data-sa-vo');
      const saShowRow = makeOptionRow('show', EYE_SVG, t('viewOptionsSuperAgentShow'), native, menuEl, () => visibility.setSuperAgentEnabled(false), 'data-sa-vo');
      wrapper.append(saSep, saLabel, saHideRow, saShowRow);
    }
    wrapperMeta.set(wrapper, native);
    native.viewport.append(wrapper);
    mountedWrappers.add(wrapper);
    updateWrapper(wrapper, visibility.getSnapshot());
  };

  const scanNode = node => {
    if (!node || typeof node !== 'object') return;
    if (isViewOptionsMenuElement(node)) {
      attachToMenu(node);
      return;
    }
    if (typeof node.querySelectorAll === 'function') {
      for (const candidate of node.querySelectorAll('[role="menu"]')) {
        if (isViewOptionsMenuElement(candidate)) attachToMenu(candidate);
      }
    }
  };

  const pruneDetached = () => {
    for (const wrapper of [...mountedWrappers]) {
      if (wrapper.isConnected === false) mountedWrappers.delete(wrapper);
    }
  };

  const unsubVis = visibility.subscribe(snap => {
    pruneDetached();
    for (const wrapper of mountedWrappers) updateWrapper(wrapper, snap);
  });

  // Scan any already-open View Options menu on mount.
  scanNode(document.body);

  let observer;
  if (typeof MutationObserver === 'function') {
    // DSH's `<Menu portal>` mounts its overlay as a direct child of `document.body`;
    // observing only direct `childList` avoids scanning unrelated DOM mutations in chat streams.
    observer = new MutationObserver(mutations => {
      pruneDetached();
      for (const mutation of mutations) {
        for (const added of mutation.addedNodes ?? []) scanNode(added);
      }
    });
    observer.observe(document.body, { childList: true });
  }

  return () => {
    observer?.disconnect?.();
    unsubVis();
    for (const wrapper of [...mountedWrappers]) {
      try { wrapper.remove?.(); } catch { /* Ignore teardown DOM errors. */ }
    }
    mountedWrappers.clear();
  };
}

/**
 * Mount the A2A header actions dropdown (portaled fixed), native header breadcrumb switcher,
 * View Options menu integration, and command-palette sidebar toggle.
 * Returns a disposer cleanly removing all slots, commands, observers, and listeners.
 *
 * @param {any} ctx - DSH client context.
 * @param {ReturnType<import('./a2a-sidebar-visibility.js').createA2ASidebarVisibility>} visibility
 * @param {{ fetchImpl?: typeof fetch; workbenchPanelId?: string }} [options]
 */
export function mountA2ASubagentHeader(ctx, visibility, options = {}) {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const workbenchPanelId = options.workbenchPanelId ?? DEFAULT_WORKBENCH_PANEL;
  ensureStyles();
  const disposeLocale = ctx.locale?.register?.('oneagentsA2ASubagent', dictionaries);
  const t = ctx.locale?.bind?.('oneagentsA2ASubagent') ?? (key => dictionaries.zh[key] ?? key);

  let lineageSlotMounted = false;
  let sessionPanelMounted = false;
  const panelMountListeners = new Set();
  const setSessionPanelMounted = next => {
    const value = Boolean(next);
    if (sessionPanelMounted === value) return;
    sessionPanelMounted = value;
    for (const listener of panelMountListeners) {
      try { listener(sessionPanelMounted); } catch { /* Ignore listener errors. */ }
    }
  };
  const useSessionPanelMounted = () => {
    const [mounted, setMounted] = useState(() => sessionPanelMounted);
    useEffect(() => {
      setMounted(sessionPanelMounted);
      panelMountListeners.add(setMounted);
      return () => { panelMountListeners.delete(setMounted); };
    }, []);
    return mounted;
  };

  const resolveLocalTaskSessionId = async task => {
    if (!task) return undefined;
    if (task.backendSessionId && visibility.isLocalSession(task.backendSessionId)) {
      return task.backendSessionId;
    }
    if (task.backendTaskId && fetchImpl) {
      try {
        const response = await fetchImpl(`/workbench/ui/api/dsh/tasks/${encodeURIComponent(task.backendTaskId)}`, {
          credentials: 'same-origin',
        });
        if (response.ok) {
          const resolved = await response.json();
          if (resolved?.available === true && typeof resolved.sessionId === 'string' && resolved.sessionId) {
            visibility.noteLocalSession(resolved.sessionId, task.originSessionId);
            return resolved.sessionId;
          }
        }
      } catch { /* Fall through to remote / workbench handling. */ }
    }
    if (task.backendSessionId && task.execution?.serviceInfo?.locality === 'loopback') {
      if (typeof ctx.sessions?.refresh === 'function') {
        try { await ctx.sessions.refresh(); } catch { /* Best-effort sync. */ }
      }
      if (visibility.isLocalSession(task.backendSessionId)) {
        return task.backendSessionId;
      }
    }
    return undefined;
  };

  const openTaskFromUi = async (task, setNotice = () => {}, closeMenu = () => {}) => {
    setNotice('');
    const targetSessionId = await resolveLocalTaskSessionId(task);
    if (targetSessionId) {
      closeMenu();
      const executed = visibility.getSnapshot().executedSessionIds?.has(targetSessionId) ?? true;
      const opened = await openSessionSafe(ctx, targetSessionId, { title: task?.title, executed });
      if (!opened) setNotice(t('openError'));
      return;
    }
    const layout = readService(ctx, 'layout');
    if (typeof layout?.selectPanel === 'function') {
      try {
        layout.selectPanel(workbenchPanelId);
        closeMenu();
        return;
      } catch { /* Fall through to inline notice. */ }
    }
    setNotice(task?.backendTaskId ? t('remoteNotice') : t('openError'));
  };

  const openTaskSessionOnly = async task => {
    const targetSessionId = await resolveLocalTaskSessionId(task);
    if (!targetSessionId) return false;
    const executed = visibility.getSnapshot().executedSessionIds?.has(targetSessionId) ?? true;
    return openSessionSafe(ctx, targetSessionId, { title: task?.title, executed });
  };

  const openTaskAsideFromUi = async (task, dismissOverlay) => {
    const targetSessionId = await resolveLocalTaskSessionId(task);
    if (targetSessionId) {
      const executed = visibility.getSnapshot().executedSessionIds?.has(targetSessionId) ?? true;
      await openSessionAsideSafe(ctx, targetSessionId, { title: task?.title, executed });
      dismissOverlay?.();
      return;
    }
    await openTaskFromUi(task, () => {}, () => dismissOverlay?.());
  };

  /** Shared portaled dropdown menu + trigger for both parent count pill and breadcrumb sibling switcher. */
  function A2ATaskDropdown({
    tasks,
    vis,
    variant,
    align = 'right',
    currentSessionId,
    displayTitle,
    openTitle,
    titleKey,
  }) {
    const [open, setOpen] = useState(false);
    const [notice, setNotice] = useState('');
    const [coords, setCoords] = useState(() => ({ top: 44, left: 16 }));
    const rootRef = useRef(null);
    const triggerRef = useRef(null);
    const menuRef = useRef(null);
    const hoverOpenTimer = useRef(undefined);
    const hoverCloseTimer = useRef(undefined);
    const pinnedRef = useRef(false);

    const clearHoverTimers = () => {
      if (hoverOpenTimer.current !== undefined) { clearTimeout(hoverOpenTimer.current); hoverOpenTimer.current = undefined; }
      if (hoverCloseTimer.current !== undefined) { clearTimeout(hoverCloseTimer.current); hoverCloseTimer.current = undefined; }
    };

    const syncCoords = () => {
      setCoords(computeFixedMenuCoords(triggerRef.current, align, menuRef.current));
    };

    const openMenu = (pinned = false) => {
      clearHoverTimers();
      if (pinned) pinnedRef.current = true;
      syncCoords();
      setOpen(true);
    };

    const closeMenu = () => {
      clearHoverTimers();
      pinnedRef.current = false;
      setOpen(false);
    };

    const scheduleHoverOpen = () => {
      clearHoverTimers();
      if (open) return;
      hoverOpenTimer.current = setTimeout(() => {
        hoverOpenTimer.current = undefined;
        openMenu(false);
      }, 150);
    };

    const scheduleHoverClose = () => {
      clearHoverTimers();
      if (pinnedRef.current) return;
      hoverCloseTimer.current = setTimeout(() => {
        hoverCloseTimer.current = undefined;
        setOpen(false);
      }, 140);
    };

    useEffect(() => () => clearHoverTimers(), []);

    useEffect(() => {
      setOpen(false);
      setNotice('');
      pinnedRef.current = false;
    }, [currentSessionId, variant]);

    useEffect(() => {
      if (!open) return;
      syncCoords();
      const onKey = event => {
        if (event.key === 'Escape') closeMenu();
      };
      const onPointerDown = event => {
        const inRoot = rootRef.current && typeof rootRef.current.contains === 'function' && rootRef.current.contains(event.target);
        const inMenu = menuRef.current && typeof menuRef.current.contains === 'function' && menuRef.current.contains(event.target);
        if (!inRoot && !inMenu) closeMenu();
      };
      const onReposition = () => syncCoords();
      document?.addEventListener?.('keydown', onKey);
      document?.addEventListener?.('pointerdown', onPointerDown);
      window?.addEventListener?.('resize', onReposition);
      window?.addEventListener?.('scroll', onReposition, true);
      return () => {
        document?.removeEventListener?.('keydown', onKey);
        document?.removeEventListener?.('pointerdown', onPointerDown);
        window?.removeEventListener?.('resize', onReposition);
        window?.removeEventListener?.('scroll', onReposition, true);
      };
    }, [open, align]);

    const ordered = orderOriginTasks(tasks);
    const runningCount = tasks.filter(task => classifyTaskStatus(task) === 'working').length;
    const pendingCount = tasks.filter(task => classifyTaskStatus(task) === 'pending').length;

    const summaryParts = [];
    if (runningCount > 0) summaryParts.push(formatCopy(t, 'runningSummary', { count: runningCount }));
    if (pendingCount > 0) summaryParts.push(formatCopy(t, 'pendingSummary', { count: pendingCount }));
    summaryParts.push(formatCopy(t, 'totalSummary', { count: tasks.length }));

    const onTriggerClick = () => {
      clearHoverTimers();
      if (variant === 'switcher' && typeof openTitle === 'function') {
        closeMenu();
        openTitle();
        return;
      }
      if (open && pinnedRef.current) {
        closeMenu();
        return;
      }
      openMenu(true);
      setNotice('');
      void visibility.refresh();
    };

    const menuNode = open
      ? h('div', {
        ref: menuRef,
        className: 'oacp-a2a-menu',
        style: { top: `${coords.top}px`, left: `${coords.left}px` },
        role: 'menu',
        'data-a2a-tasks-menu': '',
        onPointerEnter: event => { if (event?.pointerType !== 'touch') clearHoverTimers(); },
        onPointerLeave: scheduleHoverClose,
      },
      h('div', { className: 'oacp-a2a-menu-head' },
        h('div', { className: 'oacp-a2a-menu-title' },
          h('strong', null, t(titleKey || 'panelTitle')),
          h('span', null, summaryParts.join(' · '))),
        h('button', {
          type: 'button',
          className: 'oacp-a2a-icon-btn',
          title: t('refresh'),
          disabled: vis.loading,
          onClick: () => { void visibility.refresh(); },
        }, h(RefreshIcon))),
      notice ? h('div', { className: 'oacp-a2a-notice', role: 'status' }, notice) : null,
      h('div', { className: 'oacp-a2a-list' },
        ordered.length === 0
          ? h('div', { className: 'oacp-a2a-empty' }, t('empty'))
          : ordered.map(({ task, depth }) => {
            const kind = classifyTaskStatus(task);
            const isLocal = Boolean(task.backendSessionId && visibility.isLocalSession(task.backendSessionId));
            const isCurrent = Boolean(currentSessionId && task.backendSessionId === currentSessionId);
            const alias = remoteAlias(task);
            const role = targetHint(task);
            const round = attemptRoundOf(task);
            const roundText = round ? formatCopy(t, 'roundBadge', { count: round }) : '';
            const whenSource = kind === 'working' ? activeTaskTimeAnchor(task) : task.updatedAt;
            const when = relativeTime(whenSource, t);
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
              'aria-current': isCurrent ? 'page' : undefined,
              style: depth > 0 ? { paddingLeft: `${9 + depth * 14}px` } : undefined,
              title: isLocal ? t('openLocalHint') : t('openRemoteHint'),
              'data-a2a-task-row': task.jobId,
              'data-a2a-locality': isLocal ? 'local' : 'remote',
              onClick: () => openTaskFromUi(task, setNotice, closeMenu),
            },
            h('span', { className: `oacp-a2a-dot oacp-a2a-dot-${kind}`, style: { marginTop: '5px' } }),
            h('div', { className: 'oacp-a2a-row-body' },
              h('div', { className: 'oacp-a2a-row-top' },
                h('span', { className: 'oacp-a2a-row-title' }, task.title || task.jobId),
                roundText ? h('span', { className: 'oacp-a2a-pill oacp-a2a-pill-round', 'data-a2a-round-badge': String(round) }, roundText) : null,
                h('span', { className: `oacp-a2a-pill${isLocal ? ' oacp-a2a-pill-local' : ''}` }, badgeText)),
              h('div', { className: 'oacp-a2a-row-meta' },
                h('span', null, statusLabel(kind, t)),
                role ? h('span', null, `· ${role}`) : null,
                when ? h('span', null, `· ${when}`) : null)),
            isCurrent ? h(CheckIcon) : null);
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
      : null;

    return h('div', {
      ref: rootRef,
      className: 'oacp-a2a-hdr',
      onPointerLeave: scheduleHoverClose,
    },
    variant === 'switcher'
      ? h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'oacp-a2a-switcher',
        'aria-haspopup': 'menu',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': formatCopy(t, 'switcherAria', { title: displayTitle || currentSessionId }),
        'data-a2a-breadcrumb-switcher': currentSessionId,
        onPointerEnter: event => { if (event?.pointerType !== 'touch') scheduleHoverOpen(); },
        onClick: onTriggerClick,
      },
      h('span', { className: 'oacp-a2a-switcher-title' }, displayTitle || currentSessionId),
      h(ChevronDownIcon))
      : h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'oacp-a2a-btn',
        title: t('triggerTitle'),
        'aria-haspopup': 'menu',
        'aria-expanded': open ? 'true' : 'false',
        'data-a2a-tasks-trigger': '',
        onPointerEnter: event => { if (event?.pointerType !== 'touch') scheduleHoverOpen(); },
        onClick: onTriggerClick,
      },
      h(SubagentBranchIcon),
      h('span', { className: 'oacp-a2a-label' }, t('triggerLabel')),
      pendingCount > 0
        ? h('span', { className: 'oacp-a2a-dot oacp-a2a-dot-pending', 'data-a2a-indicator': 'pending' })
        : runningCount > 0
          ? h('span', { className: 'oacp-a2a-dot oacp-a2a-dot-working', 'data-a2a-indicator': 'working' })
          : null,
      h('span', { className: 'oacp-a2a-count', 'data-a2a-count': String(tasks.length) },
        runningCount > 0 ? `${runningCount}/${tasks.length}` : String(tasks.length))),
    menuNode ? renderPortal(menuNode) : null);
  }

  /**
   * Look up originSessionId via `/workbench/ui/api/dsh/sessions/:id` -> `/workbench/ui/api/tasks/:jobId`
   * when an older local A2A child session fell outside the paged `/tasks` window.
   */
  function useFallbackParentDiscovery(sessionId, vis) {
    useEffect(() => {
      if (!sessionId || !fetchImpl) return;
      if (vis.parentBySessionId.has(sessionId)) return;
      if (!vis.dshSessionIds.has(sessionId)) return;
      const controller = new AbortController();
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
          if (controller.signal.aborted) return;
          const origin = detail?.originSessionId;
          if (typeof origin === 'string' && origin && origin !== sessionId) {
            visibility.noteLocalSession(sessionId, origin);
          }
        })
        .catch(() => {});
      return () => { controller.abort(); };
    }, [sessionId, vis.dshSessionIds, vis.parentBySessionId]);
  }

  /** Parent-session header action pill (`conversation.session.header.actions`, DSH 0.2 fallback). */
  function A2AHeaderAction({ sessionId }) {
    const [vis, setVis] = useState(() => visibility.getSnapshot());
    const panelMounted = useSessionPanelMounted();
    const mountedRef = useRef(true);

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

    useFallbackParentDiscovery(sessionId, vis);

    const tasks = vis.tasks.filter(item => item?.originSessionId === sessionId);
    const parentOriginId = vis.parentBySessionId.get(sessionId) ?? '';

    if (lineageSlotMounted && parentOriginId) {
      return null;
    }

    // In DSH 0.3+, Session Panel & Session Island host the A2A tasks list natively (matching Subagents).
    const showTasksDropdown = !panelMounted && tasks.length > 0;
    if (!showTasksDropdown && !parentOriginId) return null;

    return h('div', { className: 'oacp-a2a-hdr', 'data-oneagents-a2a-header': '' },
      parentOriginId
        ? h('button', {
          type: 'button',
          className: 'oacp-a2a-btn',
          title: t('backToParentTitle'),
          'data-a2a-back-parent': parentOriginId,
          onClick: () => { void openSessionSafe(ctx, parentOriginId); },
        }, h(BackArrowIcon), h('span', { className: 'oacp-a2a-label' }, t('backToParent')))
        : null,
      showTasksDropdown
        ? h(A2ATaskDropdown, {
          tasks,
          vis,
          variant: 'count',
          align: 'right',
          currentSessionId: sessionId,
          titleKey: 'panelTitle',
        })
        : null);
  }

  /**
   * Keyed row action button for DSH 0.3 Session Panel (`conversation.session.panel.activity.item.actions`),
   * matching native `SubagentRowActions`: local A2A child sessions show a right-chevron button that opens
   * the session in the right sidebar (`dsh-resource://subagentchat/session/<id>`).
   */
  function A2ARowActions({ itemId, dismissOverlay }) {
    const [vis, setVis] = useState(() => visibility.getSnapshot());
    const mountedRef = useRef(true);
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

    const task = vis.tasks.find(item => item?.jobId === itemId);
    if (!task) return null;
    const isLocal = Boolean(task.backendSessionId && visibility.isLocalSession(task.backendSessionId));
    if (!isLocal) return null;
    const label = task.title || task.jobId;
    return h('button', {
      type: 'button',
      title: t('openSidebar'),
      'aria-label': formatCopy(t, 'openSidebarAria', { label }),
      'data-a2a-open-aside': task.backendSessionId,
      onClick: event => {
        event?.stopPropagation?.();
        void openTaskAsideFromUi(task, dismissOverlay);
      },
    }, h(ChevronRightIcon));
  }

  /**
   * Native breadcrumb integration (`conversation.session.header.lineage`):
   * - Delegates real native/mirrored DSH subagents directly to DSH's `SubagentHeaderLineage`.
   * - For A2A child sessions, checks whether DSH's `ConversationSessionHeader.deriveAncestry`
   *   already derived & rendered the parent crumb (`byId[id].origin === 'subagent'` with host
   *   `parentId` present in `byId`). When DSH already rendered the parent, renders only the
   *   current segment switcher (`Child ⌄`); when hiding is off (or parent is absent from `byId`),
   *   renders the full clickable `Parent / Child ⌄` trail.
   */
  function A2AHeaderLineage(props) {
    const { lineageSessionId, displayTitle, openTitle } = props;
    const [vis, setVis] = useState(() => visibility.getSnapshot());
    const panelMounted = useSessionPanelMounted();
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      setVis(visibility.getSnapshot());
      const unsubVis = visibility.subscribe(next => {
        if (mountedRef.current) setVis(next);
      });
      return () => {
        mountedRef.current = false;
        unsubVis();
      };
    }, []);

    useFallbackParentDiscovery(lineageSessionId, vis);

    const readSession = typeof props.useSession === 'function' ? props.useSession : NOOP_USE_SESSION;
    const isNativeSubagent = Boolean(readSession(session => session?.subagent !== null && session?.subagent !== undefined));
    const parentId = typeof lineageSessionId === 'string' ? vis.parentBySessionId.get(lineageSessionId) : undefined;
    const projectedById = ctx.sessions?.list?.getSnapshot?.()?.byId;
    const selfSummary = typeof lineageSessionId === 'string' ? projectedById?.[lineageSessionId] : undefined;

    if (!parentId || isNativeSubagent) {
      const isHiddenRootProjection = Boolean(
        !parentId
        && !isNativeSubagent
        && typeof lineageSessionId === 'string'
        && selfSummary?.origin === 'subagent'
        && !selfSummary?.parentId
        && (
          (vis.superAgentEnabled && isSuperAgentSession(lineageSessionId, selfSummary, vis.residentShellIds))
          || (vis.enabled && vis.sessionIds?.has?.(lineageSessionId))
        ),
      );
      if (isHiddenRootProjection) {
        const rootLabel = displayTitle || visibility.getSessionTitle(lineageSessionId);
        if (typeof openTitle === 'function') {
          return h('button', {
            type: 'button',
            className: 'oacp-a2a-crumb-parent',
            title: t('backToParentTitle'),
            'data-a2a-breadcrumb-parent': lineageSessionId,
            onClick: () => { openTitle(); },
          }, rootLabel);
        }
        return h('span', {
          className: 'oacp-a2a-crumb-current',
          'data-a2a-breadcrumb-root': lineageSessionId,
        }, rootLabel);
      }
      const native = resolveNativeLineage(ctx);
      return native && typeof native.component === 'function' ? h(native.component, props) : null;
    }

    const siblings = vis.tasks.filter(item => item?.originSessionId === parentId);
    const ownChildren = openTitle === undefined
      ? vis.tasks.filter(item => item?.originSessionId === lineageSessionId)
      : [];

    // Mirror DSH 0.2.2-rc.5 `ConversationSession.tsx` (`deriveAncestry`):
    // use the host snapshot's own effective `parentId` when `origin === 'subagent'`.
    const hostParentId = selfSummary?.origin === 'subagent' ? selfSummary.parentId : undefined;
    const hostDerivedParent = Boolean(hostParentId && projectedById?.[hostParentId]);

    const ancestors = hostDerivedParent || typeof openTitle === 'function'
      ? []
      : resolveAncestorChain(lineageSessionId, vis.parentBySessionId);
    const currentTask = vis.taskBySessionId.get(lineageSessionId);
    const currentLabel = displayTitle || currentTask?.title || visibility.getSessionTitle(lineageSessionId);

    const children = [];
    for (const ancestorId of ancestors) {
      const ancestorTitle = visibility.getSessionTitle(ancestorId);
      children.push(
        h('button', {
          key: `ancestor:${ancestorId}`,
          type: 'button',
          className: 'oacp-a2a-crumb-parent',
          title: t('backToParentTitle'),
          'data-a2a-breadcrumb-parent': ancestorId,
          onClick: () => { void openSessionSafe(ctx, ancestorId); },
        }, ancestorTitle),
        h('span', { key: `sep:${ancestorId}`, className: 'oacp-a2a-crumb-sep', 'aria-hidden': true }, '/'),
      );
    }

    children.push(
      h(A2ATaskDropdown, {
        key: `switcher:${lineageSessionId}`,
        tasks: siblings,
        vis,
        variant: 'switcher',
        align: 'left',
        currentSessionId: lineageSessionId,
        displayTitle: currentLabel,
        openTitle,
        titleKey: 'siblingsTitle',
      }),
    );

    if (!panelMounted && openTitle === undefined && ownChildren.length > 0) {
      children.push(
        h(A2ATaskDropdown, {
          key: `children:${lineageSessionId}`,
          tasks: ownChildren,
          vis,
          variant: 'count',
          align: 'left',
          currentSessionId: lineageSessionId,
          titleKey: 'panelTitle',
        }),
      );
    }

    return h('div', { className: 'oacp-a2a-crumb', 'data-oneagents-a2a-lineage': lineageSessionId }, ...children);
  }

  const disposers = [];
  if (typeof disposeLocale === 'function') disposers.push(disposeLocale);

  // Also activate `'chat'` ONLY for retained A2A child sessions whose task actually
  // executed (never for ordinary or genuinely blank user sessions in `dshSessionIds`,
  // which must keep DSH 0.3's "Start conversation" hero & agent-preset picker).
  const activateRetainedA2ASessions = () => {
    const byId = ctx.sessions?.list?.getSnapshot?.()?.byId;
    if (!byId || typeof byId !== 'object') return;
    const visSnap = visibility.getSnapshot();
    const executedIds = visSnap?.executedSessionIds;
    if (!executedIds || executedIds.size === 0) return;
    for (const id of executedIds) {
      const row = byId[id];
      const retainedBy = row?.retainedBy;
      if (retainedBy && typeof retainedBy === 'object'
        && Object.values(retainedBy).some(count => typeof count === 'number' && count > 0)) {
        activateSessionChatView(ctx, id);
      }
    }
  };
  if (typeof ctx.sessions?.list?.subscribe === 'function') {
    const offRetainedList = ctx.sessions.list.subscribe(activateRetainedA2ASessions);
    if (typeof offRetainedList === 'function') disposers.push(offRetainedList);
  }
  const offRetainedVis = visibility.subscribe(activateRetainedA2ASessions);
  if (typeof offRetainedVis === 'function') disposers.push(offRetainedVis);
  activateRetainedA2ASessions();

  // DSH 0.3+ Session Panel integration: mirrors native `@deepseek-ai/dsh-client-ui-subagent`
  // (`sessionPanelActivities`, keyed icon slot, keyed right-sidebar action slot).
  const buildSessionPanelItems = (visSnap, sessionId, openHandlers) => {
    const reachable = collectReachableOriginTasks(visSnap.tasks, sessionId);
    const items = [];
    for (const { task, ancestors } of reachable) {
      const status = mapTaskToPanelStatus(task);
      const isLocal = Boolean(task.backendSessionId && visibility.isLocalSession(task.backendSessionId));
      const alias = remoteAlias(task);
      const role = targetHint(task);
      const localityLabel = isLocal
        ? t('localBadge')
        : alias
          ? `${t('remoteBadge')} · ${alias}`
          : t('remoteBadge');
      const round = attemptRoundOf(task);
      const roundText = round ? formatCopy(t, 'roundBadge', { count: round }) : '';
      const time = status === 'running' || status === 'waiting'
        ? (parseTimestampMs(activeTaskTimeAnchor(task)) ?? parseTimestampMs(task.updatedAt))
        : (parseTimestampMs(task.updatedAt) ?? parseTimestampMs(task.createdAt));
      const title = task.title || task.jobId;
      let action;
      if (isLocal) {
        const handlerKey = `${task.jobId}:${task.backendSessionId ?? ''}:${task.backendTaskId ?? ''}`;
        let onClick = openHandlers.get(handlerKey);
        if (onClick === undefined) {
          const boundTask = task;
          onClick = () => { void openTaskSessionOnly(boundTask); };
          openHandlers.set(handlerKey, onClick);
        }
        action = { kind: 'goto', onClick };
      }
      const description = [];
      if (role) description.push(formatCopy(t, 'hoverRole', { role }));
      if (ancestors.length > 0) description.push(formatCopy(t, 'hoverFrom', { path: ancestors.join(' / ') }));
      if (status === 'attention' || status === 'failed') {
        const detailSummary = (typeof task.progressSummary === 'string' && task.progressSummary.trim())
          || (typeof task.error?.message === 'string' && task.error.message.trim())
          || (typeof task.diagnostic === 'string' && task.diagnostic.trim())
          || '';
        if (detailSummary) description.push(detailSummary);
      }
      items.push({
        id: task.jobId,
        status,
        text: roundText ? `${title} · ${roundText}` : title,
        time,
        ...(action ? { action } : {}),
        details: {
          title,
          statusText: [panelStatusLabel(status, t), roundText, localityLabel].filter(Boolean).join(' · '),
          ...(description.length > 0 ? { description } : {}),
        },
      });
    }
    return items;
  };

  const sessionPanelProvider = {
    id: A2A_PANEL_ACTIVITY_ID,
    order: 210,
    title: () => t('panelTitle'),
    observe: sessionId => {
      let cachedTasks;
      let cachedSessionIds;
      let cachedDshSessionIds;
      let cachedParents;
      let cachedSessions;
      let cachedLocaleRev = -1;
      let cached = [];
      const openHandlers = new Map();
      return {
        getSnapshot: () => {
          const visSnap = visibility.getSnapshot();
          const sessionsSnap = ctx.sessions?.list?.getSnapshot?.();
          const localeRev = ctx.locale?.getSnapshot?.()?.revision ?? 0;
          if (visSnap.tasks !== cachedTasks
            || visSnap.sessionIds !== cachedSessionIds
            || visSnap.dshSessionIds !== cachedDshSessionIds
            || visSnap.parentBySessionId !== cachedParents
            || sessionsSnap !== cachedSessions
            || localeRev !== cachedLocaleRev) {
            cachedTasks = visSnap.tasks;
            cachedSessionIds = visSnap.sessionIds;
            cachedDshSessionIds = visSnap.dshSessionIds;
            cachedParents = visSnap.parentBySessionId;
            cachedSessions = sessionsSnap;
            cachedLocaleRev = localeRev;
            cached = buildSessionPanelItems(visSnap, sessionId, openHandlers);
          }
          return cached;
        },
        subscribe: listener => {
          const offs = [visibility.subscribe(listener)];
          if (typeof ctx.sessions?.list?.subscribe === 'function') offs.push(ctx.sessions.list.subscribe(listener));
          if (typeof ctx.locale?.subscribe === 'function') offs.push(ctx.locale.subscribe(listener));
          return () => {
            for (const off of offs) {
              try { off?.(); } catch { /* Ignore unsubscribe errors. */ }
            }
          };
        },
      };
    },
  };

  if (typeof ctx.inject === 'function') {
    const fork = ctx.inject(['sessionPanelActivities'], scope => {
      const service = scope?.sessionPanelActivities ?? scope?.get?.('sessionPanelActivities');
      if (!service || typeof service.register !== 'function') return;
      const unregister = service.register(sessionPanelProvider);
      setSessionPanelMounted(true);
      const cleanup = () => {
        setSessionPanelMounted(false);
        unregister?.();
      };
      if (typeof scope.effect === 'function') scope.effect(() => cleanup);
      else disposers.push(cleanup);
    });
    if (typeof fork === 'function') disposers.push(fork);
    else if (typeof fork?.dispose === 'function') disposers.push(() => fork.dispose());
  } else if (typeof ctx.sessionPanelActivities?.register === 'function') {
    const unregister = ctx.sessionPanelActivities.register(sessionPanelProvider);
    setSessionPanelMounted(true);
    disposers.push(() => {
      setSessionPanelMounted(false);
      unregister?.();
    });
  }

  const disposePanelIcon = ctx.slots?.inject?.('conversation.session.panel.activity.icon', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.icon',
    key: A2A_PANEL_ACTIVITY_ID,
  }, A2AActivityIcon));
  if (typeof disposePanelIcon === 'function') disposers.push(disposePanelIcon);

  const disposePanelActions = ctx.slots?.inject?.('conversation.session.panel.activity.item.actions', () => ctx.slots.register({
    name: 'conversation.session.panel.activity.item.actions',
    key: A2A_PANEL_ACTIVITY_ID,
  }, A2ARowActions));
  if (typeof disposePanelActions === 'function') disposers.push(disposePanelActions);

  const disposeHeader = ctx.slots?.inject?.('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: A2A_HEADER_ACTION_ID,
    order: 11,
    inject: sessionId => ({ sessionId }),
  }, A2AHeaderAction));
  if (typeof disposeHeader === 'function') disposers.push(disposeHeader);

  const disposeLineage = ctx.slots?.inject?.('conversation.session.header.lineage', () => {
    const native = resolveNativeLineage(ctx);
    const priority = (native?.options?.priority ?? 0) - 1;
    lineageSlotMounted = true;
    const unregister = ctx.slots.register({
      name: 'conversation.session.header.lineage',
      id: A2A_HEADER_LINEAGE_ID,
      priority,
      ...(native?.locale ? { locale: native.locale } : {}),
      ...(native?.inject ? { inject: native.inject } : {}),
    }, A2AHeaderLineage);
    return () => {
      lineageSlotMounted = false;
      unregister?.();
    };
  });
  if (typeof disposeLineage === 'function') disposers.push(disposeLineage);

  const disposeViewOptions = installViewOptionsToggle(visibility, t);
  if (typeof disposeViewOptions === 'function') disposers.push(disposeViewOptions);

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

    if (typeof visibility?.setSuperAgentEnabled === 'function') {
      const disposeSuperAgentCommand = ctx.commandUi.register({
        name: 'superagent-sidebar',
        label: () => t('commandSuperAgentLabel'),
        description: () => t('commandSuperAgentDesc'),
        available: () => true,
        ui: {
          kind: 'popupSelect',
          options: async () => {
            const snap = visibility.getSnapshot();
            const saEnabled = snap.superAgentEnabled !== false;
            return [
              {
                id: 'hide',
                label: t('commandSuperAgentHide'),
                detail: t('commandSuperAgentHideDetail'),
                active: saEnabled,
              },
              {
                id: 'show',
                label: t('commandSuperAgentShow'),
                detail: t('commandSuperAgentShowDetail'),
                active: !saEnabled,
              },
            ];
          },
          onSelect: async option => {
            visibility.setSuperAgentEnabled(option.id === 'hide');
          },
        },
      });
      if (typeof disposeSuperAgentCommand === 'function') disposers.push(disposeSuperAgentCommand);
    }
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose?.(); } catch { /* Ignore teardown errors. */ }
    }
  };
}
