/**
 * Left-sidebar ACP engine identity icons & unified 5-state indicator for DSH sessions.
 *
 * Visual contract (highest priority first):
 * 1. `warning`          (orange engine icon) : Main session has pending question/approval OR any A2A child is pending.
 * 2. `running`          (DSH native loading) : Main session itself is actively running (preserves DSH's native spinner).
 * 3. `children_running` (blue engine icon)   : Main session finished, while A2A or native subagent children are still running.
 * 4. `completed`        (green engine icon)  : Main + all child sessions finished, and user has not opened/viewed the session yet.
 * 5. `idle`             (white/neutral icon) : Completely finished and already viewed by the user.
 *
 * Uses official DSH slots (`sidebar.session.row.leading`, `sidebar.session.row.trailing`,
 * `sidebar.session.row.hover`) without activating/retaining listed sessions, and portals
 * non-destructively into the row's `.slot` only when DSH shows a non-loading status dot
 * (warning / done / native-subagent ongoing while main is idle).
 */
import { createElement as h, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import {
  ACP_ROW_BRIDGE_ID,
  ACP_ROW_HOVER_ID,
  ACP_ROW_LEADING_ID,
  ICON_ATTR,
  LEADING_ATTR,
  OVERRIDE_ATTR,
  childElementsOf,
  computeSessionRowState,
  createAcpSidebarStatusController,
  inspectRowSlot,
  resolveSessionEngine,
} from './acp-sidebar-status-model.js';

export {
  ACP_ROW_BRIDGE_ID,
  ACP_ROW_HOVER_ID,
  ACP_ROW_LEADING_ID,
  computeSessionRowState,
  createAcpSidebarStatusController,
  inspectRowSlot,
  resolveSessionEngine,
};

const STYLE_ID = 'oneagents-acp-sidebar-status-style';

function loadOptional(loader) {
  try { return loader(); } catch { return undefined; }
}

const reactDom = loadOptional(() => require('react-dom'));

const dictionaries = {
  zh: {
    stateWarning: '待处理 / 有提问',
    stateWarningChildren: '{count} 项子任务待处理',
    stateRunning: '运行中',
    stateChildrenRunning: '子会话运行中 ({count})',
    stateCompleted: '已全部完成',
    stateIdle: '空闲',
  },
  en: {
    stateWarning: 'Needs attention',
    stateWarningChildren: '{count} child task(s) need attention',
    stateRunning: 'Running',
    stateChildrenRunning: 'Child session running ({count})',
    stateCompleted: 'Completed',
    stateIdle: 'Idle',
  },
};

const STYLES = `
.oacp-row-icon {
  display: inline-flex; align-items: center; justify-content: center;
  position: relative; width: 16px; height: 16px; flex: none;
  transition: color .15s ease, opacity .15s ease;
}
.oacp-row-icon svg { width: 14px; height: 14px; display: block; flex: none; }
.oacp-row-icon[data-acp-state="idle"] {
  color: var(--dsw-alias-label-secondary, rgba(255, 255, 255, 0.72));
}
.oacp-row-icon[data-acp-state="children_running"] {
  color: var(--dsw-alias-state-business-primary, #3b82f6);
  animation: oacp-row-breathe 2.2s ease-in-out infinite;
}
.oacp-row-icon[data-acp-state="completed"] {
  color: var(--dsw-alias-state-success-primary, #22c55e);
}
.oacp-row-icon[data-acp-state="warning"] {
  color: var(--dsw-alias-state-warn-primary, #f59e0b);
}
@keyframes oacp-row-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.52; }
}
@media (prefers-reduced-motion: reduce) {
  .oacp-row-icon[data-acp-state="children_running"] { animation: none; }
}
[${OVERRIDE_ATTR}] > :not([${ICON_ATTR}]) { display: none !important; }
.oacp-row-hover {
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; line-height: 16px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.oacp-row-hover-name { font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.oacp-row-hover-sep { opacity: 0.45; }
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

/** Crisp 14×14 monochrome `currentColor` SVG marks per engine family. */
export function EngineGlyph({ engineId }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  };
  switch (engineId) {
    case 'claude':
      return h('svg', { ...common, strokeWidth: 2 },
        h('line', { x1: 12, y1: 3, x2: 12, y2: 21 }),
        h('line', { x1: 3, y1: 12, x2: 21, y2: 12 }),
        h('line', { x1: 5.6, y1: 5.6, x2: 18.4, y2: 18.4 }),
        h('line', { x1: 18.4, y1: 5.6, x2: 5.6, y2: 18.4 }),
      );
    case 'codex':
      return h('svg', { ...common, strokeWidth: 1.75 },
        h('polygon', { points: '12 2.5 20 7.2 20 16.8 12 21.5 4 16.8 4 7.2' }),
        h('circle', { cx: 12, cy: 12, r: 3.1 }),
        h('line', { x1: 12, y1: 2.5, x2: 12, y2: 8.9 }),
        h('line', { x1: 20, y1: 16.8, x2: 14.7, y2: 13.6 }),
        h('line', { x1: 4, y1: 16.8, x2: 9.3, y2: 13.6 }),
      );
    case 'antigravity':
      return h('svg', { ...common, strokeWidth: 1.95 },
        h('path', { d: 'M4.5 19.5L12 4.5l7.5 15' }),
        h('path', { d: 'M7.5 15.2c2.8-2.2 6.2-2.2 9 0' }),
        h('circle', { cx: 12, cy: 4.5, r: 1.3, fill: 'currentColor', stroke: 'none' }),
      );
    case 'gemini':
      return h('svg', { ...common, fill: 'currentColor', stroke: 'none' },
        h('path', { d: 'M12 2.2c.9 5.3 4.5 8.9 9.8 9.8-5.3.9-8.9 4.5-9.8 9.8-.9-5.3-4.5-8.9-9.8-9.8 5.3-.9 8.9-4.5 9.8-9.8Z' }),
      );
    case 'cursor':
      return h('svg', { ...common, strokeWidth: 1.8 },
        h('path', { d: 'M12 2.8L20 7.4v9.2L12 21.2 4 16.6V7.4L12 2.8Z' }),
        h('path', { d: 'M12 2.8v9.2l8-4.6M12 12L4 7.4' }),
      );
    case 'opencode':
      return h('svg', { ...common, strokeWidth: 1.85 },
        h('rect', { x: 3.2, y: 4.2, width: 17.6, height: 15.6, rx: 3.2 }),
        h('polyline', { points: '7.5 9.5 10.8 12 7.5 14.5' }),
        h('line', { x1: 12.8, y1: 14.5, x2: 16.5, y2: 14.5 }),
      );
    case 'kimi':
      return h('svg', { ...common, strokeWidth: 1.85 },
        h('path', { d: 'M19.2 14.8A7.6 7.6 0 0 1 9.2 4.8a7.8 7.8 0 1 0 10 10Z' }),
        h('circle', { cx: 17.5, cy: 6.5, r: 1.4, fill: 'currentColor', stroke: 'none' }),
      );
    case 'qwen':
      return h('svg', { ...common, strokeWidth: 2 },
        h('circle', { cx: 11.2, cy: 11.2, r: 6.8 }),
        h('line', { x1: 15.4, y1: 15.4, x2: 20.5, y2: 20.5 }),
      );
    case 'grok':
      return h('svg', { ...common, strokeWidth: 1.9 },
        h('circle', { cx: 12, cy: 12, r: 7.5 }),
        h('line', { x1: 5.5, y1: 18.5, x2: 18.5, y2: 5.5 }),
      );
    case 'acp':
      return h('svg', { ...common, strokeWidth: 1.85 },
        h('circle', { cx: 6.5, cy: 12, r: 2.8 }),
        h('circle', { cx: 17.5, cy: 12, r: 2.8 }),
        h('line', { x1: 9.3, y1: 12, x2: 14.7, y2: 12 }),
        h('circle', { cx: 12, cy: 5.5, r: 2 }),
      );
    case 'deepseek':
    default:
      return h('svg', { ...common, strokeWidth: 1.85 },
        h('path', { d: 'M3.5 14.5c2.2-5.6 7.6-8.3 12.6-6.2 1.8.8 3.2 2.2 4.4 4.1-2.5 4.4-7.4 6.6-12.5 5.4-1.8-.4-3.3-1.5-4.5-3.3Z' }),
        h('path', { d: 'M14.5 7.7c.3-1.8 1.5-3.2 3.2-3.7' }),
        h('circle', { cx: 14.8, cy: 11.7, r: 1, fill: 'currentColor', stroke: 'none' }),
      );
  }
}

function statusDescription(state, facts, t) {
  const childRunningCount = (facts.a2aWorkingCount ?? 0) + (facts.nativeRunningSubagents ?? 0);
  if (state === 'warning') {
    return (facts.a2aPendingCount ?? 0) > 0
      ? formatCopy(t, 'stateWarningChildren', { count: facts.a2aPendingCount })
      : t('stateWarning');
  }
  if (state === 'running') return t('stateRunning');
  if (state === 'children_running') return formatCopy(t, 'stateChildrenRunning', { count: childRunningCount });
  if (state === 'completed') return t('stateCompleted');
  return '';
}

function AcpStatusBadge({ engine, state, facts, t, isLeading }) {
  const desc = statusDescription(state, facts, t);
  const title = desc ? `${engine.label} · ${desc}` : engine.label;
  return h('span', {
    className: 'oacp-row-icon',
    [ICON_ATTR]: '',
    ...(isLeading ? { [LEADING_ATTR]: '' } : {}),
    'data-acp-engine': engine.id,
    'data-acp-state': state,
    role: 'img',
    'aria-label': title,
    title,
  }, h(EngineGlyph, { engineId: engine.id }));
}

/**
 * Mount the ACP engine icon + 5-state sidebar status system into DSH's Workspace browser slots.
 * Returns a disposer removing all slot registrations, observers, and controller subscriptions.
 */
export function mountAcpSidebarStatus(ctx, a2aVisibility, options = {}) {
  ensureStyles();
  const disposeLocale = ctx.locale?.register?.('oneagentsAcpSidebarStatus', dictionaries);
  const t = ctx.locale?.bind?.('oneagentsAcpSidebarStatus') ?? (key => dictionaries.zh[key] ?? key);
  const controller = createAcpSidebarStatusController(ctx, a2aVisibility, options);

  function AcpRowLeadingIcon({ sessionId }) {
    useSyncExternalStore(fn => controller.subscribe(fn), () => controller.getVersion());
    const facts = controller.getSessionFacts(sessionId);
    const state = computeSessionRowState({
      mainRunning: facts.mainRunning,
      nativeWarning: false,
      nativeDone: false,
      a2aPendingCount: facts.a2aPendingCount,
      a2aWorkingCount: facts.a2aWorkingCount,
      nativeRunningSubagents: facts.nativeRunningSubagents,
      unseenCompleted: facts.unseenCompleted,
    });
    const visualState = state === 'running' ? 'idle' : state;
    return h(AcpStatusBadge, { engine: facts.engine, state: visualState, facts, t, isLeading: true });
  }

  function AcpRowSlotBridge({ sessionId }) {
    useSyncExternalStore(fn => controller.subscribe(fn), () => controller.getVersion());
    const [anchorEl, setAnchorEl] = useState(null);
    const [slotEl, setSlotEl] = useState(null);
    const [slotInfo, setSlotInfo] = useState(() => ({
      hasLeadingIcon: false,
      hasNativeDot: false,
      nativeWarning: false,
      nativeDone: false,
    }));

    const syncSlotInfo = target => {
      const next = inspectRowSlot(target);
      setSlotInfo(prev => (
        prev.hasLeadingIcon === next.hasLeadingIcon
        && prev.hasNativeDot === next.hasNativeDot
        && prev.nativeWarning === next.nativeWarning
        && prev.nativeDone === next.nativeDone
          ? prev
          : next
      ));
    };

    const useIsoLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

    useIsoLayoutEffect(() => {
      const rowEl = anchorEl?.closest?.('[role="treeitem"]') ?? null;
      const foundSlot = rowEl?.firstElementChild ?? childElementsOf(rowEl)[0] ?? null;
      setSlotEl(prev => (prev === foundSlot ? prev : foundSlot));
      if (!foundSlot) return undefined;
      syncSlotInfo(foundSlot);
      if (typeof MutationObserver !== 'function') return undefined;
      const isOwnPortalNode = node => (
        Boolean(node && typeof node.getAttribute === 'function')
        && node.getAttribute(ICON_ATTR) !== null
        && node.getAttribute(LEADING_ATTR) === null
      );
      const observer = new MutationObserver(mutations => {
        const relevant = mutations.some(m => {
          if (m.type === 'attributes' && m.attributeName === OVERRIDE_ATTR) return false;
          if (m.target?.closest?.(`[${ICON_ATTR}]`)) return false;
          if (m.type === 'childList') {
            const changed = [...(m.addedNodes ?? []), ...(m.removedNodes ?? [])];
            if (changed.length > 0 && changed.every(isOwnPortalNode)) return false;
          }
          return true;
        });
        if (relevant) syncSlotInfo(foundSlot);
      });
      observer.observe(foundSlot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-state'],
      });
      return () => {
        observer.disconnect();
        try { foundSlot.removeAttribute?.(OVERRIDE_ATTR); } catch { /* Ignore teardown DOM error. */ }
      };
    }, [anchorEl, sessionId]);

    const facts = controller.getSessionFacts(sessionId);
    const state = computeSessionRowState({
      mainRunning: facts.mainRunning,
      nativeWarning: slotInfo.nativeWarning,
      nativeDone: slotInfo.nativeDone,
      a2aPendingCount: facts.a2aPendingCount,
      a2aWorkingCount: facts.a2aWorkingCount,
      nativeRunningSubagents: facts.nativeRunningSubagents,
      unseenCompleted: facts.unseenCompleted,
    });

    // Only override DSH's `.slot` when DSH rendered `<SessionStatusDots>` (not archived, not leading)
    // AND the session is NOT in `running` state (main-running keeps DSH's native loading spinner).
    const shouldOverride = Boolean(
      slotEl
      && slotInfo.hasNativeDot
      && !slotInfo.hasLeadingIcon
      && state !== 'running'
      && typeof reactDom?.createPortal === 'function',
    );

    useIsoLayoutEffect(() => {
      if (!slotEl) return undefined;
      if (shouldOverride) {
        slotEl.setAttribute?.(OVERRIDE_ATTR, '');
      } else {
        slotEl.removeAttribute?.(OVERRIDE_ATTR);
      }
      return () => {
        try { slotEl.removeAttribute?.(OVERRIDE_ATTR); } catch { /* Ignore teardown DOM error. */ }
      };
    }, [slotEl, shouldOverride]);

    return h('span', {
      ref: setAnchorEl,
      'data-oneagents-acp-bridge': '',
      style: { display: 'none' },
    }, shouldOverride
      ? reactDom.createPortal(
        h(AcpStatusBadge, { engine: facts.engine, state, facts, t, isLeading: false }),
        slotEl,
      )
      : null);
  }

  function AcpRowHoverSummary({ sessionId }) {
    useSyncExternalStore(fn => controller.subscribe(fn), () => controller.getVersion());
    const facts = controller.getSessionFacts(sessionId);
    const state = computeSessionRowState({
      mainRunning: facts.mainRunning,
      nativeWarning: false,
      nativeDone: false,
      a2aPendingCount: facts.a2aPendingCount,
      a2aWorkingCount: facts.a2aWorkingCount,
      nativeRunningSubagents: facts.nativeRunningSubagents,
      unseenCompleted: facts.unseenCompleted,
    });
    const desc = statusDescription(state, facts, t);
    return h('div', { className: 'oacp-row-hover', 'data-oneagents-acp-hover': '' },
      h(AcpStatusBadge, { engine: facts.engine, state: state === 'running' ? 'idle' : state, facts, t, isLeading: false }),
      h('span', { className: 'oacp-row-hover-name' }, facts.engine.label),
      desc ? h('span', { className: 'oacp-row-hover-sep', 'aria-hidden': true }, '·') : null,
      desc ? h('span', null, desc) : null,
    );
  }

  const cleanups = [];
  const registerSlot = (slotName, id, order, component) => {
    const reg = () => ctx.slots?.register?.({ name: slotName, id, order }, component);
    if (typeof ctx.slots?.inject === 'function') {
      const dispose = ctx.slots.inject(slotName, reg);
      if (typeof dispose === 'function') cleanups.push(dispose);
    } else {
      const dispose = reg();
      if (typeof dispose === 'function') cleanups.push(dispose);
    }
  };

  registerSlot('sidebar.session.row.leading', ACP_ROW_LEADING_ID, 0, AcpRowLeadingIcon);
  registerSlot('sidebar.session.row.trailing', ACP_ROW_BRIDGE_ID, 100, AcpRowSlotBridge);
  registerSlot('sidebar.session.row.hover', ACP_ROW_HOVER_ID, 10, AcpRowHoverSummary);

  return () => {
    for (const cleanup of cleanups) {
      try { cleanup(); } catch { /* Ignore teardown errors. */ }
    }
    controller.dispose();
    try { if (typeof disposeLocale === 'function') disposeLocale(); } catch { /* Ignore teardown errors. */ }
  };
}
