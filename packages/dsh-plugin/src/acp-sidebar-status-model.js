/**
 * React-free pure model & state controller for left-sidebar ACP engine identity icons
 * and unified 5-state session indicators.
 *
 * Kept free of `react` imports so unit tests can import and verify state transitions
 * directly against source without requiring a React runtime or bundle step.
 */
import { classifyTaskStatus } from './a2a-subagent-model.js';

export const ACP_ROW_LEADING_ID = 'oneagents-acp-row-icon';
export const ACP_ROW_BRIDGE_ID = 'oneagents-acp-row-bridge';
export const ACP_ROW_HOVER_ID = 'oneagents-acp-row-hover';
/** Session-header identity: engine logo only, no "ACP · Name" words. */
export const ACP_HEADER_LOGO_ID = 'oneagents-acp-header-logo';

export const OVERRIDE_ATTR = 'data-oneagents-acp-override';
export const ICON_ATTR = 'data-oneagents-acp-icon';
export const LEADING_ATTR = 'data-oneagents-acp-leading';

/**
 * Engine metadata & recognition for mainstream ACP agents plus native DeepSeek.
 * Matches canonical preset ids (`oneagents-acp-claude`, `standard`) as well as
 * multi-account profile aliases (`oneagents-acp-agy2`, `oneagents-acp-codex-work`).
 */
const ENGINE_CATALOG = {
  claude: { id: 'claude', label: 'Claude' },
  codex: { id: 'codex', label: 'Codex' },
  antigravity: { id: 'antigravity', label: 'Antigravity' },
  gemini: { id: 'gemini', label: 'Gemini' },
  cursor: { id: 'cursor', label: 'Cursor' },
  opencode: { id: 'opencode', label: 'OpenCode' },
  kimi: { id: 'kimi', label: 'Kimi' },
  qwen: { id: 'qwen', label: 'Qwen' },
  grok: { id: 'grok', label: 'Grok' },
  copilot: { id: 'copilot', label: 'Copilot' },
  trae: { id: 'trae', label: 'Trae' },
  kiro: { id: 'kiro', label: 'Kiro' },
  openclaw: { id: 'openclaw', label: 'OpenClaw' },
  codebuddy: { id: 'codebuddy', label: 'CodeBuddy' },
  deepseek: { id: 'deepseek', label: 'DeepSeek' },
  acp: { id: 'acp', label: 'ACP' },
};

const ENGINE_PATTERNS = [
  [/^(?:claude|claudecode|anthropic)(?:$|[^a-z])/, 'claude'],
  [/^(?:codex|openai|gpt)(?:$|[^a-z])/, 'codex'],
  [/^(?:antigravity|agy)(?:$|[^a-z])/, 'antigravity'],
  [/^(?:gemini|google)(?:$|[^a-z])/, 'gemini'],
  [/^cursor(?:$|[^a-z])/, 'cursor'],
  [/^opencode(?:$|[^a-z])/, 'opencode'],
  [/^(?:kimi|moonshot)(?:$|[^a-z])/, 'kimi'],
  [/^qwen(?:$|[^a-z])/, 'qwen'],
  [/^grok(?:$|[^a-z])/, 'grok'],
  [/^(?:copilot|github-?copilot)(?:$|[^a-z])/, 'copilot'],
  [/^trae(?:$|[^a-z])/, 'trae'],
  [/^kiro(?:$|[^a-z])/, 'kiro'],
  [/^openclaw(?:$|[^a-z])/, 'openclaw'],
  [/^codebuddy(?:$|[^a-z])/, 'codebuddy'],
  [/^deepseek(?:$|[^a-z])/, 'deepseek'],
];

const NATIVE_DEEPSEEK_PRESETS = new Set(['standard', 'minimal', 'ptc', 'cordis']);

/**
 * Resolve a DSH `agentPreset` string into a normalized engine descriptor (`{ id, label, isAcp }`).
 *
 * @param {string | null | undefined} agentPreset
 * @returns {{ id: string; label: string; isAcp: boolean }}
 */
export function resolveSessionEngine(agentPreset) {
  const raw = typeof agentPreset === 'string' ? agentPreset.trim().toLowerCase() : '';
  const isAcp = raw.startsWith('oneagents-acp-');
  const slug = isAcp ? raw.slice('oneagents-acp-'.length) : raw;
  if (!slug || NATIVE_DEEPSEEK_PRESETS.has(slug) || slug.startsWith('dsh-superagent')) {
    return { ...ENGINE_CATALOG.deepseek, isAcp: false };
  }
  for (const [pattern, engineId] of ENGINE_PATTERNS) {
    if (pattern.test(slug)) {
      return { ...ENGINE_CATALOG[engineId], isAcp };
    }
  }
  if (isAcp) return { ...ENGINE_CATALOG.acp, isAcp: true };
  return { ...ENGINE_CATALOG.deepseek, isAcp: false };
}

/**
 * Compute the single authoritative sidebar state for a session row:
 * - `warning`          (orange): main session warning OR A2A child pending approval/question.
 * - `running`          (loading): main session itself is running.
 * - `children_running` (blue): main session stopped, but A2A or native subagent children still run.
 * - `completed`        (green): main + all children stopped, user has not viewed it yet.
 * - `idle`             (white/neutral): viewed and completely quiet.
 *
 * @param {{
 *   mainRunning?: boolean;
 *   nativeWarning?: boolean;
 *   nativeDone?: boolean;
 *   a2aPendingCount?: number;
 *   a2aWorkingCount?: number;
 *   nativeRunningSubagents?: number;
 *   unseenCompleted?: boolean;
 * }} facts
 * @returns {'warning' | 'running' | 'children_running' | 'completed' | 'idle'}
 */
export function computeSessionRowState(facts) {
  if (!facts || typeof facts !== 'object') return 'idle';
  if (facts.nativeWarning || (facts.a2aPendingCount ?? 0) > 0) return 'warning';
  if (facts.mainRunning) return 'running';
  if ((facts.a2aWorkingCount ?? 0) > 0 || (facts.nativeRunningSubagents ?? 0) > 0) return 'children_running';
  if (facts.nativeDone || facts.unseenCompleted) return 'completed';
  return 'idle';
}

export function childElementsOf(el) {
  if (!el || !el.children) return [];
  return Array.isArray(el.children) ? el.children : Array.from(el.children);
}

/**
 * Inspect a DSH sidebar session row's `.slot` (`firstElementChild`) without touching React-owned nodes.
 * Distinguishes:
 * - `hasLeadingIcon`: our official `sidebar.session.row.leading` slot is mounted
 * - `hasNativeDot`: DSH rendered `<SessionStatusDots>` (archived rows have neither -> stays blank!)
 * - `nativeWarning` / `nativeDone`: exact `<StateDot data-state="...">` status
 */
export function inspectRowSlot(slotEl) {
  if (!slotEl || typeof slotEl !== 'object') {
    return { hasLeadingIcon: false, hasNativeDot: false, nativeWarning: false, nativeDone: false };
  }
  const hasLeadingIcon = Boolean(slotEl.querySelector?.(`[${LEADING_ATTR}]`));
  let hasNativeDot = false;
  let nativeWarning = false;
  let nativeDone = false;
  for (const child of childElementsOf(slotEl)) {
    if (child?.getAttribute?.(ICON_ATTR) !== null && child?.getAttribute?.(ICON_ATTR) !== undefined) continue;
    hasNativeDot = true;
    const state = child?.getAttribute?.('data-state');
    if (state === 'warning' || child?.querySelector?.('[data-state="warning"]')) nativeWarning = true;
    if (state === 'done' || child?.querySelector?.('[data-state="done"]')) nativeDone = true;
  }
  return { hasLeadingIcon, hasNativeDot, nativeWarning, nativeDone };
}

/**
 * Stateful store aggregating per-session ACP engine identity, native subagent activity,
 * A2A child task counts, and unread-completion transitions (`unseenCompleted`).
 * Never activates or retains sessions — reads exclusively from `ctx.sessions.list` & `a2aVisibility`.
 */
export function createAcpSidebarStatusController(ctx, a2aVisibility, options = {}) {
  const getSelectedPreset = typeof options.getSelectedPreset === 'function' ? options.getSelectedPreset : () => undefined;
  const listeners = new Set();
  const localSelectedPresets = new Map();
  const hadActiveChildren = new Set();
  const unseenCompleted = new Set();
  let version = 0;
  let disposed = false;

  const emit = () => {
    version += 1;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Listener failure must not break other rows. */ }
    }
  };

  const readListSnapshot = () => {
    try { return ctx?.sessions?.list?.getSnapshot?.(); } catch { return undefined; }
  };

  const readA2ATasks = () => {
    try {
      const snap = a2aVisibility?.getSnapshot?.();
      return Array.isArray(snap?.tasks) ? snap.tasks : [];
    } catch {
      return [];
    }
  };

  const summarizeChildrenByParent = (listSnap, tasks) => {
    const byParent = new Map();
    const ensure = parentId => {
      let rec = byParent.get(parentId);
      if (!rec) byParent.set(parentId, rec = { a2aPendingCount: 0, a2aWorkingCount: 0, nativeRunningSubagents: 0 });
      return rec;
    };
    for (const task of tasks) {
      const originId = typeof task?.originSessionId === 'string' ? task.originSessionId.trim() : '';
      if (!originId) continue;
      const kind = classifyTaskStatus(task);
      if (kind === 'pending') ensure(originId).a2aPendingCount += 1;
      else if (kind === 'working') ensure(originId).a2aWorkingCount += 1;
    }
    const projections = listSnap?.projectionsBySession;
    const byId = listSnap?.byId;
    if (projections && typeof projections === 'object' && byId && typeof byId === 'object') {
      for (const [parentId, snapshot] of Object.entries(projections)) {
        const catalog = snapshot?.values?.subagentCatalog;
        if (!Array.isArray(catalog) || catalog.length === 0) continue;
        let runningCount = 0;
        for (const child of catalog) {
          if (child?.id && byId[child.id]?.running === true) runningCount += 1;
        }
        if (runningCount > 0) ensure(parentId).nativeRunningSubagents += runningCount;
      }
    }
    return byParent;
  };

  let cachedChildrenByParent = new Map();

  const reconcile = () => {
    if (disposed) return;
    const listSnap = readListSnapshot();
    const byId = listSnap?.byId ?? {};
    const tasks = readA2ATasks();
    cachedChildrenByParent = summarizeChildrenByParent(listSnap, tasks);

    let selectedId;
    for (const [id, summary] of Object.entries(byId)) {
      if ((summary?.retainedBy?.mainView ?? 0) > 0) {
        selectedId = id;
        break;
      }
    }

    const pageHidden = typeof document !== 'undefined' && document.hidden === true;
    if (selectedId && !pageHidden) {
      unseenCompleted.delete(selectedId);
    }

    const activeChildParents = new Set();
    for (const [parentId, counts] of cachedChildrenByParent.entries()) {
      const activeCount = counts.a2aPendingCount + counts.a2aWorkingCount + counts.nativeRunningSubagents;
      if (activeCount > 0) {
        activeChildParents.add(parentId);
        hadActiveChildren.add(parentId);
        unseenCompleted.delete(parentId);
      }
    }

    for (const parentId of [...hadActiveChildren]) {
      if (activeChildParents.has(parentId)) continue;
      hadActiveChildren.delete(parentId);
      const summary = byId[parentId];
      if (!summary) continue;
      if (!summary.running && (parentId !== selectedId || pageHidden)) {
        unseenCompleted.add(parentId);
      }
    }

    if (Object.keys(byId).length > 0) {
      for (const id of [...unseenCompleted]) {
        if (!byId[id]) unseenCompleted.delete(id);
      }
      for (const id of [...localSelectedPresets.keys()]) {
        if (!byId[id]) localSelectedPresets.delete(id);
      }
    }

    emit();
  };

  const resolvePresetForSession = (sessionId, listSnap) => {
    const liveSelected = getSelectedPreset(sessionId) ?? localSelectedPresets.get(sessionId);
    if (typeof liveSelected === 'string' && liveSelected) return liveSelected;
    try {
      const boundPreset = ctx?.sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('agentPreset')?.getSnapshot?.();
      if (typeof boundPreset === 'string' && boundPreset) return boundPreset;
    } catch { /* Ignore detached binding reads. */ }
    const projPreset = listSnap?.projectionsBySession?.[sessionId]?.values?.agentPreset;
    if (typeof projPreset === 'string' && projPreset) return projPreset;
    const hintPreset = listSnap?.byId?.[sessionId]?.projectionValues?.agentPreset;
    if (typeof hintPreset === 'string' && hintPreset) return hintPreset;
    return undefined;
  };

  const getSessionFacts = sessionId => {
    const listSnap = readListSnapshot();
    const summary = listSnap?.byId?.[sessionId];
    const counts = cachedChildrenByParent.get(sessionId) ?? {
      a2aPendingCount: 0,
      a2aWorkingCount: 0,
      nativeRunningSubagents: 0,
    };
    const preset = resolvePresetForSession(sessionId, listSnap);
    const engine = resolveSessionEngine(preset);
    const isSelected = (summary?.retainedBy?.mainView ?? 0) > 0;
    return {
      sessionId,
      engine,
      agentPreset: preset,
      mainRunning: Boolean(summary?.running),
      blank: Boolean(summary?.blank),
      archived: Boolean(summary?.archived || summary?.archivedAt != null),
      isSelected,
      a2aPendingCount: counts.a2aPendingCount,
      a2aWorkingCount: counts.a2aWorkingCount,
      nativeRunningSubagents: counts.nativeRunningSubagents,
      unseenCompleted: unseenCompleted.has(sessionId),
    };
  };

  const unsubList = typeof ctx?.sessions?.list?.subscribe === 'function'
    ? ctx.sessions.list.subscribe(() => reconcile())
    : undefined;
  const unsubA2A = typeof a2aVisibility?.subscribe === 'function'
    ? a2aVisibility.subscribe(() => reconcile())
    : undefined;
  const unsubPreset = typeof ctx?.remote?.$on === 'function'
    ? ctx.remote.$on('agent-preset/selected', (sessionId, agentPreset) => {
      if (disposed || typeof sessionId !== 'string') return;
      if (typeof agentPreset === 'string' && agentPreset) localSelectedPresets.set(sessionId, agentPreset);
      else localSelectedPresets.delete(sessionId);
      emit();
    })
    : undefined;
  const unsubReset = typeof ctx?.on === 'function'
    ? ctx.on('connection/reset', () => {
      if (disposed) return;
      localSelectedPresets.clear();
      reconcile();
    })
    : undefined;

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden) reconcile();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  reconcile();

  const getVersion = () => version;
  const subscribe = listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  return {
    getVersion,
    getSessionFacts,
    subscribe,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      try { if (typeof unsubList === 'function') unsubList(); } catch { /* Ignore cleanup failure. */ }
      try { if (typeof unsubA2A === 'function') unsubA2A(); } catch { /* Ignore cleanup failure. */ }
      try { if (typeof unsubPreset === 'function') unsubPreset(); } catch { /* Ignore cleanup failure. */ }
      try { if (typeof unsubReset === 'function') unsubReset(); } catch { /* Ignore cleanup failure. */ }
      listeners.clear();
      hadActiveChildren.clear();
      unseenCompleted.clear();
      localSelectedPresets.clear();
    },
  };
}
