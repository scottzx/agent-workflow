/**
 * Left-sidebar ACP engine brand icons & bottom-right corner 5-state indicator for DSH sessions.
 *
 * Visual contract:
 * - Main icon always renders the authentic agent/brand icon (Claude, Codex/OpenAI, Antigravity,
 *   Gemini, Cursor, OpenCode, Kimi, Qwen, Grok, Copilot, Trae, Kiro, OpenClaw, CodeBuddy,
 *   native DeepSeek, or generic ACP) without tinting the icon itself.
 * - Session status is communicated via a crisp bottom-right corner indicator (highest priority first):
 *   1. `warning`          (orange corner dot)      : Main session pending question/approval OR any A2A child pending.
 *   2. `running`          (DSH native loading)     : Main session itself is actively running (preserves native spinner).
 *   3. `children_running` (DSH-style loading spin) : Main session finished, while A2A or native subagent children still run.
 *   4. `completed`        (green corner dot)       : Main + all child sessions finished and not yet viewed by user.
 *   5. `idle`             (no corner indicator)    : Completely finished and already viewed by the user.
 *
 * `children_running` / `running` badges share the exact loading-spinner design language of DSH's
 * native `StateDot` `ongoing` state (thin brand-blue arc + faint full track, 1.5s spin/dash loop,
 * reduced-motion aware) so sub-agent activity reads consistently with the host UI.
 *
 * Uses official DSH slots (`sidebar.session.row.leading`, `sidebar.session.row.trailing`,
 * `sidebar.session.row.hover`) without activating/retaining listed sessions, and portals
 * non-destructively into the row's `.slot` only when DSH shows a non-loading status dot.
 */
import { createElement as h, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import {
  ACP_HEADER_LOGO_ID,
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
  ACP_HEADER_LOGO_ID,
  ACP_ROW_BRIDGE_ID,
  ACP_ROW_HOVER_ID,
  ACP_ROW_LEADING_ID,
  computeSessionRowState,
  createAcpSidebarStatusController,
  inspectRowSlot,
  resolveSessionEngine,
};

const STYLE_ID = 'oneagents-acp-sidebar-status-style';
let gradientSeq = 0;
let activeMountCount = 0;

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
  color: var(--dsw-alias-label-primary, #e5e7eb);
}
.oacp-row-icon > svg { width: 14px; height: 14px; display: block; flex: none; }
.oacp-row-status-dot {
  position: absolute; right: -1px; bottom: -1px;
  width: 6px; height: 6px; border-radius: 999px;
  box-sizing: border-box; pointer-events: none;
  box-shadow: 0 0 0 1.5px var(--oacp-badge-ring, var(--dsw-specific-sidebar-fill, #1f2024));
}
.oacp-row-status-dot[data-acp-status-dot="warning"] {
  background: var(--dsw-alias-state-warn-primary, #f59e0b);
}
.oacp-row-status-dot[data-acp-status-dot="completed"] {
  background: var(--dsw-alias-state-success-primary, #22c55e);
}
.oacp-row-status-spinner {
  position: absolute; right: -2px; bottom: -2px;
  width: 9px; height: 9px;
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; box-sizing: border-box; pointer-events: none;
  background: var(--oacp-badge-ring, var(--dsw-specific-sidebar-fill, #1f2024));
  box-shadow: 0 0 0 1px var(--oacp-badge-ring, var(--dsw-specific-sidebar-fill, #1f2024));
  color: var(--dsw-alias-state-business-primary, #3b82f6);
}
.oacp-row-status-spinner > svg { width: 9px; height: 9px; display: block; flex: none; }
.oacp-spinner-motion { transform-origin: center; animation: oacp-spinner-spin 1.5s linear infinite; }
.oacp-spinner-track, .oacp-spinner-arc { fill: none; stroke: currentColor; stroke-width: 3; stroke-linecap: round; }
.oacp-spinner-track { opacity: 0.25; }
.oacp-spinner-arc { stroke-dasharray: 14 150; animation: oacp-spinner-dash 1.5s ease-in-out infinite; }
@keyframes oacp-spinner-spin { to { transform: rotate(360deg); } }
@keyframes oacp-spinner-dash {
  0% { stroke-dasharray: 14 150; stroke-dashoffset: 0; }
  50% { stroke-dasharray: 28 150; stroke-dashoffset: -6; }
  100% { stroke-dasharray: 14 150; stroke-dashoffset: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .oacp-spinner-motion { animation: none; }
  .oacp-spinner-arc { animation: none; stroke-dasharray: 20 150; stroke-dashoffset: -3; }
}
[${OVERRIDE_ATTR}] > [data-state] { display: none !important; }
.oacp-header-logo {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; flex: none;
  color: var(--dsw-alias-label-primary, inherit);
}
.oacp-header-logo > svg { width: 16px; height: 16px; display: block; flex: none; }
/* The host preset chip repeats a generic glyph plus "ACP · Name". Once the
   real engine mark is mounted, that chip is only an accessible leftover. */
[data-slot="conversation.session.header.actions"]:has([data-oneagents-header-logo]) > span:not([data-oneagents-header-logo]) {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
  clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.oacp-row-hover {
  --oacp-badge-ring: var(--dsw-alias-hovercard-bg, #1f2024);
  display: flex; align-items: center; gap: 6px;
  font-size: 12px; line-height: 16px;
  color: var(--dsw-alias-hovercard-label-secondary, var(--dsw-alias-label-secondary, inherit));
}
.oacp-row-hover .oacp-row-icon {
  color: var(--dsw-alias-hovercard-label-primary, #f9fafb);
}
.oacp-row-hover-name {
  font-weight: 500;
  color: var(--dsw-alias-hovercard-label-primary, var(--dsw-alias-label-primary, inherit));
}
.oacp-row-hover-sep { opacity: 0.45; }
`;

function ensureStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  const existing = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
  if (existing) {
    // DSH plugin hot-reload keeps the previous <style> node alive; refresh its text in place so
    // upgraded CSS (e.g. the new loading spinner) applies immediately without a full Cmd+R reload.
    existing.textContent = STYLES;
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLES;
  document.head.append(style);
}

function removeStyles() {
  if (typeof document === 'undefined' || !document.head) return;
  try {
    const existing = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
    if (!existing) return;
    if (typeof existing.remove === 'function') existing.remove();
    else existing.parentNode?.removeChild?.(existing);
  } catch { /* Ignore teardown DOM error. */ }
}

function formatCopy(t, key, vars = {}) {
  let text = String(t(key) ?? key);
  for (const [name, value] of Object.entries(vars)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

const SVG_BASE = {
  width: 14,
  height: 14,
  viewBox: '0 0 24 24',
  'aria-hidden': true,
};

const CLAUDE_PATH = 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';

const CODEX_PATH = 'M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z';

const ANTIGRAVITY_PATH = 'M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z';

const GEMINI_PATH = 'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z';

const DEEPSEEK_PATH = 'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z';

const CURSOR_PATH = 'M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z';

const OPENCODE_PATH = 'M16 6H8v12h8V6zm4 16H4V2h16v20z';

const KIMI_DOT_PATH = 'M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z';
const KIMI_K_PATH = 'M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z';

const QWEN_PATH = 'M19.713 2.825h-5.907c0-.251-.066-.503-.196-.728L12.819.728A1.46 1.46 0 0 0 11.559 0h-1.58c-.52 0-1 .275-1.26.728l-2.42 4.19a1.45 1.45 0 0 0 0 1.453l.791 1.37c.26.448.74.727 1.26.727h11.36c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-.79-1.37a1.46 1.46 0 0 0-1.26-.728zM.195 9.905l2.951 5.115a1.46 1.46 0 0 0-.531.531l-.791 1.37a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h4.84c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451L5.086 7.083a1.46 1.46 0 0 0-1.26-.728h-1.58c-.52 0-1 .276-1.26.728l-.79 1.37a1.45 1.45 0 0 0 0 1.452m15.888 13.367 2.951-5.115c.217.125.469.196.728.196h1.582c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-2.42-4.191a1.46 1.46 0 0 0-1.259-.728h-1.582c-.52 0-1 .276-1.259.728l-5.678 9.838a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h1.582c.52 0 1-.275 1.26-.728z';

const GROK_PATH = 'M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815';

const COPILOT_PATH = 'M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z';

const TRAE_PATH = 'M24 20.541H3.428v-3.426H0V3.4h24V20.54zM3.428 17.115h17.144V6.827H3.428v10.288zm8.573-5.196l-2.425 2.424-2.424-2.424 2.424-2.424 2.425 2.424zm6.857-.001l-2.424 2.423-2.425-2.423 2.425-2.425 2.424 2.425z';

const KIRO_PATH = 'M4.594 6.677C6.67-2.226 18.746-2.211 21.16 6.632c.353 1.297 1.725 7.582-1.673 13.747-1.545 2.797-5.841 5.49-6.99 1.883C8.6 25.477 3.315 24.1 5.789 18.609l-.318.143c-3.57 1.305-3.863-1.208-3.173-2.513.45-.84.727-1.335.937-1.897.353-.975.458-1.568.593-2.498.27-1.837.277-3.607.765-5.167zm8.37.01a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.214-.705 1.214-1.89 0-.622-.127-1.125-.367-1.455a1.014 1.014 0 00-.855-.435zm4.08 0a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.215-.705 1.215-1.89 0-.622-.128-1.125-.368-1.455a1.014 1.014 0 00-.855-.435z';

const OPENCLAW_BODY_PATH = 'M12 2.568c-6.33 0-9.495 5.275-9.495 9.495 0 4.22 3.165 8.44 6.33 9.494v2.11h2.11v-2.11s1.055.422 2.11 0v2.11h2.11v-2.11c3.165-1.055 6.33-5.274 6.33-9.494S18.33 2.568 12 2.568z';
const OPENCLAW_CLAWS_PATH = 'M3.56 9.953C.396 8.898-.66 11.008.396 13.118c1.055 2.11 3.164 1.055 4.22-1.055.632-1.477 0-2.11-1.056-2.11zm16.88 0c3.164-1.055 4.22 1.055 3.164 3.165-1.055 2.11-3.164 1.055-4.22-1.055-.632-1.477 0-2.11 1.056-2.11z';

const CODEBUDDY_BG_PATH = 'M18.821 0H5.18A5.179 5.179 0 000 5.179V18.82A5.179 5.179 0 005.179 24H18.82A5.179 5.179 0 0024 18.821V5.18A5.179 5.179 0 0018.821 0z';
const CODEBUDDY_FG_PATH = 'M18.777 1.647c.28-.02.536.114.972.51 1.018.926 2.437 2.828 3.318 4.452l.34.631.482.24.11.06v3.638a5.206 5.206 0 00-5.32-1.23c-.491.166-1.021.471-2.08 1.082l-6.09 3.516c-1.057.61-1.586.916-1.975 1.259a5.208 5.208 0 00-1.493 5.572c.165.49.471 1.02 1.082 2.08l.315.543h-3.26c-.685 0-1.34-.135-1.939-.377-.169-.956-.009-1.789.469-2.335.158-.18.164-.189.13-.493a11.846 11.846 0 01-.057-1.711l.02-.444-.667-1.18C2.1 15.622 1.445 14.078 1.192 12.9c-.133-.647-.125-.934.04-1.146.1-.128.427-.261.822-.334.994-.175 3.162-.017 5.575.41l.25.043.551-.487c.915-.81 1.522-1.264 2.641-1.962 1.167-.73 2.484-1.331 3.967-1.807l.476-.152.261-.688c.937-2.471 1.896-4.293 2.58-4.9.235-.21.25-.22.422-.23z';

/** Authentic 14×14 official brand SVG marks per agent family (offline inline, zero network fetches). */
export function EngineGlyph({ engineId }) {
  // Unique per-instance gradient id prevents SVG `url(#...)` breakage if another row is hidden.
  const [gradId] = useState(() => `oacp-brand-grad-${++gradientSeq}`);

  switch (engineId) {
    case 'claude':
      return h('svg', SVG_BASE,
        h('path', { d: CLAUDE_PATH, fill: '#D97757', fillRule: 'nonzero' }),
      );
    case 'codex':
      return h('svg', SVG_BASE,
        h('path', { d: CODEX_PATH, fill: 'currentColor' }),
      );
    case 'antigravity':
      return h('svg', SVG_BASE,
        h('defs', null,
          h('linearGradient', { id: gradId, x1: '1', y1: '22', x2: '23', y2: '2', gradientUnits: 'userSpaceOnUse' },
            h('stop', { offset: '0%', stopColor: '#4285F4' }),
            h('stop', { offset: '36%', stopColor: '#34A853' }),
            h('stop', { offset: '68%', stopColor: '#FBBC05' }),
            h('stop', { offset: '100%', stopColor: '#EA4335' }),
          ),
        ),
        h('path', { d: ANTIGRAVITY_PATH, fill: `url(#${gradId})`, fillRule: 'evenodd' }),
      );
    case 'gemini':
      return h('svg', SVG_BASE,
        h('defs', null,
          h('linearGradient', { id: gradId, x1: '2', y1: '20', x2: '22', y2: '4', gradientUnits: 'userSpaceOnUse' },
            h('stop', { offset: '0%', stopColor: '#FBBC05' }),
            h('stop', { offset: '35%', stopColor: '#34A853' }),
            h('stop', { offset: '70%', stopColor: '#4285F4' }),
            h('stop', { offset: '100%', stopColor: '#9B72CB' }),
          ),
        ),
        h('path', { d: GEMINI_PATH, fill: `url(#${gradId})` }),
      );
    case 'cursor':
      return h('svg', SVG_BASE,
        h('path', { d: CURSOR_PATH, fill: 'currentColor', fillRule: 'evenodd' }),
      );
    case 'opencode':
      return h('svg', SVG_BASE,
        h('path', { d: OPENCODE_PATH, fill: 'currentColor', fillRule: 'evenodd' }),
      );
    case 'kimi':
      return h('svg', SVG_BASE,
        h('path', { d: KIMI_DOT_PATH, fill: '#1783FF' }),
        h('path', { d: KIMI_K_PATH, fill: 'currentColor' }),
      );
    case 'qwen':
      return h('svg', SVG_BASE,
        h('path', { d: QWEN_PATH, fill: '#615CED' }),
      );
    case 'grok':
      return h('svg', SVG_BASE,
        h('path', { d: GROK_PATH, fill: 'currentColor', fillRule: 'evenodd' }),
      );
    case 'copilot':
      return h('svg', SVG_BASE,
        h('path', { d: COPILOT_PATH, fill: 'currentColor', fillRule: 'evenodd' }),
      );
    case 'trae':
      return h('svg', SVG_BASE,
        h('path', { d: TRAE_PATH, fill: '#32F08C' }),
      );
    case 'kiro':
      return h('svg', SVG_BASE,
        h('path', { d: KIRO_PATH, fill: '#9046FF', fillRule: 'evenodd' }),
      );
    case 'openclaw':
      return h('svg', SVG_BASE,
        h('path', { d: OPENCLAW_BODY_PATH, fill: '#FF4D4D' }),
        h('path', { d: OPENCLAW_CLAWS_PATH, fill: '#DC2626' }),
        h('circle', { cx: 8.8, cy: 7.9, r: 1.2, fill: '#050810' }),
        h('circle', { cx: 15.2, cy: 7.9, r: 1.2, fill: '#050810' }),
      );
    case 'codebuddy':
      return h('svg', SVG_BASE,
        h('path', { d: CODEBUDDY_BG_PATH, fill: '#2EA99D' }),
        h('path', { d: CODEBUDDY_FG_PATH, fill: '#ffffff' }),
      );
    case 'acp':
      return h('svg', {
        ...SVG_BASE,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      h('circle', { cx: 6.5, cy: 12, r: 2.8 }),
      h('circle', { cx: 17.5, cy: 12, r: 2.8 }),
      h('line', { x1: 9.3, y1: 12, x2: 14.7, y2: 12 }),
      h('circle', { cx: 12, cy: 5.5, r: 2 }),
      );
    case 'deepseek':
    default:
      return h('svg', SVG_BASE,
        h('path', { d: DEEPSEEK_PATH, fill: '#4D6BFE' }),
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
  const showSpinner = state === 'children_running' || state === 'running';
  const showDot = !showSpinner && state !== 'idle';
  return h('span', {
    className: 'oacp-row-icon',
    [ICON_ATTR]: '',
    ...(isLeading ? { [LEADING_ATTR]: '' } : {}),
    'data-acp-engine': engine.id,
    'data-acp-state': state,
    role: 'img',
    'aria-label': title,
    title,
  },
  h(EngineGlyph, { engineId: engine.id }),
  showSpinner
    ? h('span', {
      className: 'oacp-row-status-spinner',
      'data-acp-status-dot': state,
      'data-acp-status-spinner': state,
      'aria-hidden': true,
    },
    h('svg', { viewBox: '0 0 24 24', width: 9, height: 9, 'aria-hidden': true },
      h('g', { className: 'oacp-spinner-motion' },
        h('circle', { className: 'oacp-spinner-track', cx: 12, cy: 12, r: 9 }),
        h('circle', { className: 'oacp-spinner-arc', cx: 12, cy: 12, r: 9 }),
      ),
    ))
    : (showDot
      ? h('span', {
        className: 'oacp-row-status-dot',
        'data-acp-status-dot': state,
        'aria-hidden': true,
      })
      : null));
}

/**
 * Mount the ACP engine icon + bottom-right corner 5-state sidebar status system into DSH's
 * Workspace browser slots. Returns a disposer removing all registrations, observers, and subscriptions.
 */
export function mountAcpSidebarStatus(ctx, a2aVisibility, options = {}) {
  activeMountCount += 1;
  ensureStyles();
  const disposeLocale = ctx.locale?.register?.('oneagentsAcpSidebarStatus', dictionaries);
  const t = ctx.locale?.bind?.('oneagentsAcpSidebarStatus') ?? (key => dictionaries.zh[key] ?? key);
  const controller = createAcpSidebarStatusController(ctx, a2aVisibility, options);

  function AcpRowLeadingIcon({ sessionId }) {
    useSyncExternalStore(controller.subscribe, controller.getVersion);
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
    useSyncExternalStore(controller.subscribe, controller.getVersion);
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
    useSyncExternalStore(controller.subscribe, controller.getVersion);
    const facts = controller.getSessionFacts(sessionId);
    if (facts.blank || facts.archived) return null;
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
      h(AcpStatusBadge, { engine: facts.engine, state, facts, t, isLeading: false }),
      h('span', { className: 'oacp-row-hover-name' }, facts.engine.label),
      desc ? h('span', { className: 'oacp-row-hover-sep', 'aria-hidden': true }, '·') : null,
      desc ? h('span', null, desc) : null,
    );
  }

  const cleanups = [];
  function AcpHeaderLogo({ sessionId }) {
    useSyncExternalStore(controller.subscribe, controller.getVersion);
    const facts = controller.getSessionFacts(sessionId);
    if (!facts?.engine?.isAcp) return null;
    const title = `ACP · ${facts.engine.label}`;
    return h('span', {
      className: 'oacp-header-logo',
      'data-oneagents-header-logo': facts.engine.id,
      role: 'img',
      'aria-label': title,
      title,
    }, h(EngineGlyph, { engineId: facts.engine.id }));
  }

  const registerSlot = (slotName, id, order, component, extra) => {
    const reg = () => ctx.slots?.register?.({ name: slotName, id, order, ...extra }, component);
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
  registerSlot('conversation.session.header.actions', ACP_HEADER_LOGO_ID, 10, AcpHeaderLogo, {
    inject: sessionId => ({ sessionId }),
  });

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const cleanup of cleanups) {
      try { cleanup(); } catch { /* Ignore teardown errors. */ }
    }
    controller.dispose();
    try { if (typeof disposeLocale === 'function') disposeLocale(); } catch { /* Ignore teardown errors. */ }
    activeMountCount = Math.max(0, activeMountCount - 1);
    if (activeMountCount === 0) removeStyles();
  };
}
