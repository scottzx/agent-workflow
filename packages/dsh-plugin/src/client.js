/** Browser controls for native ACP configuration; ordinary DSH models use native ui-model-selection. */
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  AcpModelSelect,
  formatCopy,
  getModelCommandIcon,
  installModelSelectStyles,
} from './model-select.js';
import { registerWorkbenchPanel } from './workbench-panel.js';
import { openSessionSafe } from './a2a-subagent-ui.js';
import { createA2ASidebarVisibility } from './a2a-sidebar-visibility.js';
import { mountAcpSidebarStatus } from './acp-sidebar-status.js';
import { registerRowConfigPanels } from './row-config-panel.js';
import { acpToolDefinition } from './acp-tool-definition.js';
import { installAcpToolCards } from './acp-tool-cards.js';
import { registerMagpieQuota } from './magpie-quota-client.js';
import { installAcpFileLinks } from './acp-file-links.js';

export const inject = ['slots', 'sessions', 'commandUi', 'remote', 'remote.pluginManager', 'locale', 'conversation', 'uiConversation'];

const dictionaries = {
  zh: {
    model: '模型',
    choose: '选择模型',
    loading: '正在连接 Agent…',
    loadingModels: '正在加载模型…',
    retry: '重试',
    mode: '模式',
    command: 'Agent 指令',
    effort: '思考强度',
    unsupported: 'Agent 未提供可切换的模型',
    description: '选择当前 Agent 的模型',
    error: '连接失败',
    noCommands: 'Agent 尚未提供指令',
    native: 'ACP 设置',
    activeWriter: '原会话正在其他客户端运行，可查看历史；占用解除后自动恢复输入。',
    a2aRunning: '当前会话正在由 A2A 任务执行，完成后自动恢复输入。',
    providerAccount: 'DeepSeek 账号',
    modelFallback: '请选择模型',
    triggerAria: '选择模型，当前 {model}',
    triggerAriaEffort: '选择模型，当前 {model}，推理等级 {effort}',
    menuAria: '模型与推理等级',
    menuModel: '模型',
    menuEffort: '推理等级',
    effortDefault: 'Default',
    statusLoading: '正在刷新模型列表…',
    errorAction: '模型操作失败：{message}',
    errorSessionInUse: '当前会话已被占用，可能是其他正在运行的 DSH 导致的（如其他 dsh web、桌面端），请退出其他正在运行的 DSH 后重试。',
    actionReload: '重新加载',
    warningGroupLoad: '{name} 加载失败：{message}',
    optionLoadError: '目录加载失败：{message}',
    searchPlaceholder: '搜索模型…',
    searchClear: '清除搜索',
    searchEmpty: '没有匹配的模型。',
    emptyModels: '暂无可用模型',
    emptyEfforts: '当前模型未提供推理等级。',
    fileOpenError: '无法打开文件：{path}',
    usage: '配额用量',
    usageDescription: '查看 Antigravity 账号配额消耗与重置时间',
    usagePlan: '套餐',
    usageCredits: 'AI Credits',
    usageRemaining: '剩余 {pct}%',
    usageUsed: '已用 {pct}%',
    usageResets: '重置：{time}',
    usageEmpty: '暂无配额窗口数据',
    usageUnavailable: '当前会话不支持本地 /usage 查询',
  },
  en: {
    model: 'Model',
    choose: 'Select model',
    loading: 'Connecting to Agent…',
    loadingModels: 'Loading models…',
    retry: 'Retry',
    mode: 'Mode',
    command: 'Agent commands',
    effort: 'Reasoning effort',
    unsupported: 'This Agent does not advertise model selection',
    description: 'Select this Agent’s model',
    error: 'Connection failed',
    noCommands: 'No commands advertised',
    native: 'ACP settings',
    activeWriter: 'The original session is running in another client. History is available; input resumes when it is released.',
    a2aRunning: 'An A2A task is running in this session; input resumes once it completes.',
    providerAccount: 'DeepSeek Account',
    modelFallback: 'Select model',
    triggerAria: 'Select model, current {model}',
    triggerAriaEffort: 'Select model, current {model}, reasoning effort {effort}',
    menuAria: 'Model and reasoning effort',
    menuModel: 'Model',
    menuEffort: 'Effort',
    effortDefault: 'Default',
    statusLoading: 'Refreshing model list…',
    errorAction: 'Model operation failed: {message}',
    errorSessionInUse: 'This session is already in use, possibly by another running DSH instance (such as dsh web or the desktop app). Quit other running DSH instances and try again.',
    actionReload: 'Reload',
    warningGroupLoad: '{name} failed to load: {message}',
    optionLoadError: 'Catalog failed to load: {message}',
    searchPlaceholder: 'Search models…',
    searchClear: 'Clear search',
    searchEmpty: 'No matching models.',
    emptyModels: 'No models available.',
    emptyEfforts: 'This model provides no reasoning effort levels.',
    fileOpenError: 'Could not open file: {path}',
    usage: 'Usage',
    usageDescription: 'View Antigravity account quota consumption and reset times',
    usagePlan: 'Plan',
    usageCredits: 'AI Credits',
    usageRemaining: '{pct}% left',
    usageUsed: '{pct}% used',
    usageResets: 'Resets: {time}',
    usageEmpty: 'No quota windows reported',
    usageUnavailable: 'Local /usage is not supported for this session',
  },
};

/** Preserve Agent-owned group labels and option ids. */
export function choices(option) {
  return (option.options ?? []).flatMap(item => 'group' in item
    ? item.options.map(value => ({ ...value, group: item.name ?? item.group }))
    : [item]);
}

async function acpRequest(sessionId, change, signal) {
  const response = await fetch(`/api/1agents-acp/session?id=${encodeURIComponent(sessionId)}`, {
    ...(change ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : {}),
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}

async function acpUsageRequest(sessionId, signal) {
  const response = await fetch(`/api/1agents-acp/usage?id=${encodeURIComponent(sessionId)}`, {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  const value = await response.json();
  if (!response.ok || value.ok === false) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}

function formatUsageResetTime(resetsAt) {
  if (!resetsAt) return '';
  const parsed = Date.parse(resetsAt);
  if (!Number.isFinite(parsed)) return String(resetsAt);
  const diffMs = parsed - Date.now();
  const iso = new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  if (diffMs <= 0) return iso;
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
  return parts.length > 0 ? `${parts.join(' ')} (${iso})` : iso;
}

export function apply(ctx) {
  installModelSelectStyles(ctx);
  // Install the pass-through `ctx.sessions.list` visibility wrapper at the very start of
  // plugin apply (before `ctx.inject(['uiWorkspace'])` and before React mounts sidebar rows)
  // so workspace sidebar subscribers are captured immediately.
  const a2aVisibility = createA2ASidebarVisibility(ctx);
  ctx.effect(() => () => a2aVisibility.dispose());
  // Remote ACP tool calls are projected onto the host's own Tool rows. The
  // Definition folds them from the Assistant stream; the row draws them.
  if (ctx.uiConversation?.events?.register) ctx.uiConversation.events.register(acpToolDefinition);
  installAcpToolCards(ctx);
  ctx.effect(() => ctx.locale.register('oneagentsAcp', dictionaries));
  const t = ctx.locale.bind('oneagentsAcp');
  const fileLinkPresets = new Set();
  const antigravityPresets = new Set();
  const fileLinkTypes = new Set(['antigravity', 'pi']);
  let catalogGeneration = 0;
  let catalogDisposed = false;
  const refreshFileLinkPresets = () => {
    const generation = ++catalogGeneration;
    return fetch('/api/1agents-acp/presets', { credentials: 'same-origin' })
      .then(response => response.ok ? response.json() : { agents: [] })
      .then(body => {
        if (catalogDisposed || generation !== catalogGeneration) return;
        fileLinkPresets.clear();
        antigravityPresets.clear();
        for (const entry of Array.isArray(body?.agents) ? body.agents : []) {
          if (fileLinkTypes.has(entry?.type) && typeof entry.id === 'string') fileLinkPresets.add(entry.id);
          if (entry?.type === 'antigravity' && typeof entry.id === 'string') antigravityPresets.add(entry.id);
        }
      })
      .catch(() => {
        if (!catalogDisposed && generation === catalogGeneration) {
          fileLinkPresets.clear();
          antigravityPresets.clear();
        }
      });
  };
  void refreshFileLinkPresets();
  const catalogPoll = setInterval(() => { void refreshFileLinkPresets(); }, 60_000);
  ctx.effect(() => () => { catalogDisposed = true; clearInterval(catalogPoll); });
  const disposeFileLinks = installAcpFileLinks(ctx, {
    isFileLinkPreset: preset => fileLinkPresets.has(String(preset).slice('oneagents-acp-'.length)),
    onError: path => window.alert(t('fileOpenError', { path })),
  });
  if (disposeFileLinks) ctx.effect(() => disposeFileLinks);
  const native = new Map();
  const pending = new Map();
  const listeners = new Map();
  const blockedSessions = new Set();
  const revisions = new Map();
  const selectedPresets = new Map();
  let disposed = false;
  const revisionOf = id => revisions.get(id) ?? 0;
  const presetOf = id => {
    const projected = ctx.sessions.binding(id)?.session.projections.faceOf('agentPreset').getSnapshot();
    const selected = selectedPresets.get(id);
    if (selected === undefined) return projected;
    // The selection event and the projection arrive on separate streams.
    if (projected === selected) selectedPresets.delete(id);
    return selected;
  };
  const isAcp = id => String(presetOf(id) ?? '').startsWith('oneagents-acp-');
  const isAntigravity = id => isAcp(id) && antigravityPresets.has(String(presetOf(id)).slice('oneagents-acp-'.length));
  // One composer block per session: an ACP connection reason wins over a running A2A turn.
  const acpBlocks = new Map();
  const a2aBlocks = new Map();
  const applyBlock = id => {
    const reason = acpBlocks.get(id) ?? a2aBlocks.get(id);
    if (reason) blockedSessions.add(id); else blockedSessions.delete(id);
    ctx.conversation.blocks.set(id, reason ? { reason } : undefined);
  };
  const block = (id, reason) => {
    if (disposed || (!reason && !blockedSessions.has(id))) return;
    if (reason) acpBlocks.set(id, reason); else acpBlocks.delete(id);
    applyBlock(id);
  };
  const blockA2A = (id, reason) => {
    if (disposed || reason === a2aBlocks.get(id)) return;
    if (reason) a2aBlocks.set(id, reason); else a2aBlocks.delete(id);
    applyBlock(id);
  };
  const notify = id => { for (const fn of listeners.get(id) ?? []) fn(); };
  ctx.effect(() => () => {
    disposed = true;
    for (const request of pending.values()) request.controller.abort();
    pending.clear();
    for (const id of blockedSessions) ctx.conversation.blocks.set(id, undefined);
    blockedSessions.clear();
  });
  const isActiveWriteHandleError = message => typeof message === 'string'
    && /already owned by an active write handle/i.test(message);
  const tryHostSwitcherTakeover = id => {
    const fn = globalThis.window?.__DSH_HOST_SWITCHER__?.tryTakeOverLockedSession;
    if (typeof fn !== 'function') return Promise.resolve({ handled: false });
    try {
      return Promise.resolve(fn(id)).catch(() => ({ handled: false }));
    } catch {
      return Promise.resolve({ handled: false });
    }
  };
  const publish = (id, value) => {
    native.set(id, value);
    if (value?.writable === false && value?.blocked === 'active-writer') {
      block(id, t('activeWriter'));
      void tryHostSwitcherTakeover(id).then(res => {
        if (!disposed && res?.handled === true && native.get(id) === value) {
          block(id, undefined);
        }
      });
    } else {
      block(id, value?.writable === false ? t('error') : undefined);
    }
    notify(id);
  };
  const load = id => {
    if (!isAcp(id)) { block(id, undefined); return Promise.resolve(undefined); }
    if (!pending.has(id)) {
      const revision = revisionOf(id);
      const preset = presetOf(id);
      const controller = new AbortController();
      const request = { controller, operation: undefined };
      const current = () => !disposed && revision === revisionOf(id) && preset === presetOf(id);
      if (!native.has(id)) block(id, t('loading'));
      request.operation = acpRequest(id, undefined, controller.signal).then(value => {
        if (!current()) return undefined;
        publish(id, value);
        return value;
      }).catch(error => {
        if (!current() || controller.signal.aborted) return undefined;
        if (isActiveWriteHandleError(error?.message)) {
          return tryHostSwitcherTakeover(id).then(res => {
            if (!current() || controller.signal.aborted) return undefined;
            if (res?.handled === true) {
              block(id, undefined);
              return undefined;
            }
            block(id, t('error') + ': ' + error.message);
            throw error;
          });
        }
        block(id, t('error') + ': ' + error.message);
        throw error;
      }).finally(() => { if (pending.get(id) === request) pending.delete(id); });
      pending.set(id, request);
    }
    return pending.get(id).operation;
  };
  const configure = async (id, configId, value) => {
    const revision = revisionOf(id);
    const preset = presetOf(id);
    const current = () => !disposed && revision === revisionOf(id) && preset === presetOf(id) && isAcp(id);
    try {
      const updated = await acpRequest(id, { configId, value });
      if (current()) publish(id, updated);
    } catch (error) { if (current()) throw error; }
  };
  const invalidate = (id, selectedPreset) => {
    const tracked = native.has(id) || pending.has(id) || blockedSessions.has(id) || listeners.has(id);
    revisions.set(id, revisionOf(id) + 1);
    if (selectedPreset !== undefined) selectedPresets.set(id, selectedPreset);
    const request = pending.get(id);
    pending.delete(id);
    request?.controller.abort();
    native.delete(id);
    block(id, tracked && isAcp(id) ? t('loading') : undefined);
    notify(id);
  };
  const reset = () => {
    selectedPresets.clear();
    void refreshFileLinkPresets();
    for (const id of new Set([...native.keys(), ...pending.keys(), ...blockedSessions, ...listeners.keys()])) invalidate(id);
  };
  ctx.remote.$on('agent-preset/selected', (sessionId, agentPreset) => {
    invalidate(sessionId, agentPreset);
    void refreshFileLinkPresets();
  });
  ctx.on('connection/reset', reset);

  function ModelControls({ sessionId, locked, available }) {
    const binding = ctx.sessions.binding(sessionId);
    const preset = binding.session.projections.faceOf('agentPreset');
    const presetId = useSyncExternalStore(fn => preset.subscribe(fn), () => preset.getSnapshot());
    const capabilities = useSyncExternalStore(fn => {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, set = new Set());
      set.add(fn); return () => { set.delete(fn); };
    }, () => native.get(sessionId));
    const external = String(presetId ?? '').startsWith('oneagents-acp-');
    const [error, setError] = useState('');
    const [loadError, setLoadError] = useState('');
    const [busy, setBusy] = useState(false);
    const changeSequence = useRef(0);
    const refresh = async () => {
      const revision = revisionOf(sessionId);
      const current = () => !disposed && revision === revisionOf(sessionId) && presetOf(sessionId) === presetId;
      try {
        if (external) await load(sessionId);
        else block(sessionId, undefined);
        if (current()) setLoadError('');
      } catch (error) { if (current()) setLoadError(String(error.message ?? error)); }
    };
    useEffect(() => {
      if (!external) block(sessionId, undefined);
      setError('');
      setLoadError('');
      changeSequence.current += 1;
      setBusy(false);
      if (external) void refresh();
    }, [sessionId, presetId]);
    // Configuration updates can arrive while the remote Agent is working.
    useEffect(() => {
      if (!external) return;
      const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 5000);
      return () => clearInterval(timer);
    }, [external, sessionId, presetId]);
    // Typing would race a running A2A turn; manual takeover opens once that turn ends.
    useEffect(() => {
      let live = true, timer;
      const check = () => fetch(`/workbench/ui/api/dsh/sessions/${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' })
        .then(response => response.ok ? response.json() : undefined).then(value => {
          if (!live) return;
          const task = value?.task;
          blockA2A(sessionId, task?.running ? t('a2aRunning') : undefined);
          if (task && timer === undefined) timer = setInterval(() => { if (document.visibilityState === 'visible') void check(); }, 5000);
        }, () => {});
      void check();
      return () => { live = false; if (timer !== undefined) clearInterval(timer); blockA2A(sessionId, undefined); };
    }, [sessionId]);
    const change = async action => {
      const operation = ++changeSequence.current;
      const revision = revisionOf(sessionId);
      const current = () => !disposed && operation === changeSequence.current && revision === revisionOf(sessionId) && presetOf(sessionId) === presetId;
      setBusy(true);
      setError('');
      try { await action(); return true; }
      catch (error) { if (current()) setError(String(error.message ?? error)); return false; }
      finally { if (operation === changeSequence.current) setBusy(false); }
    };

    if (!external || available === false) return null;

    return h(AcpModelSelect, {
      sessionId,
      presetId,
      capabilities,
      locked,
      busy,
      error,
      loadError,
      onConfigure: (configId, value) => change(() => configure(sessionId, configId, value)),
      onRefresh: refresh,
      onClearError: () => setError(''),
      t,
    });
  }

  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right',
    id: 'oneagents-acp-model',
    inject: sessionId => ({
      sessionId,
      available: ctx.sessions.subagentAddress(sessionId) === undefined,
    }),
  }, ModelControls));

  ctx.effect(() => ctx.commandUi.register({
    name: 'usage',
    label: () => t('usage'),
    description: () => t('usageDescription'),
    available: session => ctx.sessions.subagentAddress(session.sessionId) === undefined && isAntigravity(session.sessionId),
    ui: {
      kind: 'popupSelect',
      options: async ({ sessionId }) => {
        if (!isAntigravity(sessionId)) throw new Error(t('usageUnavailable'));
        const report = await acpUsageRequest(sessionId);
        const rows = [];
        if (report.plan) {
          rows.push({ id: 'plan', label: `${t('usagePlan')}: ${report.plan}`, detail: report.agent || '' });
        }
        for (let i = 0; i < (Array.isArray(report.windows) ? report.windows.length : 0); i++) {
          const win = report.windows[i];
          const label = win.scope ? `${win.name} (${win.scope})` : win.name;
          const parts = [];
          if (typeof win.remainingPct === 'number') parts.push(formatCopy(t, 'usageRemaining', { pct: win.remainingPct }));
          if (typeof win.usedPct === 'number') parts.push(formatCopy(t, 'usageUsed', { pct: win.usedPct }));
          const reset = formatUsageResetTime(win.resetsAt);
          if (reset) parts.push(formatCopy(t, 'usageResets', { time: reset }));
          rows.push({ id: `window-${i}`, label, detail: parts.join(' · ') });
        }
        if (report.credits !== undefined && report.credits !== null) {
          rows.push({ id: 'credits', label: t('usageCredits'), detail: String(report.credits) });
        } else if (report.balance !== undefined && report.balance !== null) {
          rows.push({ id: 'balance', label: t('usageCredits'), detail: String(report.balance) });
        }
        if (rows.length === 0 && typeof report.formatted === 'string' && report.formatted.trim()) {
          const lines = report.formatted.trim().split(/\r?\n/).filter(Boolean).slice(0, 12);
          for (let i = 0; i < lines.length; i++) {
            rows.push({ id: `line-${i}`, label: lines[i] });
          }
        }
        if (rows.length === 0) {
          rows.push({ id: 'empty', label: t('usageEmpty'), detail: report.agent || '' });
        }
        return rows;
      },
      onSelect: async () => {},
    },
  }));

  const modelCommandIcon = getModelCommandIcon();
  ctx.effect(() => ctx.commandUi.register({
    name: 'acp-model',
    label: () => t('model'),
    description: () => t('description'),
    ...(modelCommandIcon ? { icon: modelCommandIcon } : {}),
    available: session => ctx.sessions.subagentAddress(session.sessionId) === undefined && isAcp(session.sessionId),
    ui: {
      kind: 'popupSelect',
      searchMode: 'fuzzy-label',
      searchLabels: () => ({
        placeholder: t('searchPlaceholder'),
        empty: t('emptyModels'),
        noResults: t('searchEmpty'),
      }),
      options: async ({ sessionId }) => {
        if (!isAcp(sessionId)) return [];
        const capabilities = await load(sessionId);
        if (!capabilities) return [];
        const model = capabilities.configOptions.find(option => option.category === 'model' || option.id === 'model');
        if (!model) throw new Error(t('unsupported'));
        return choices(model).map(option => ({ id: JSON.stringify([model.id, option.value]), label: option.name, detail: option.description, active: option.value === model.currentValue }));
      },
      onSelect: async (option, { sessionId }) => {
        if (!isAcp(sessionId)) return;
        const [key, value] = JSON.parse(option.id);
        await configure(sessionId, key, value);
      },
    },
  }));

  // Mount the A2A Workbench sidebar panel and ACP engine sidebar status icons when
  // the workspace shell is present. Using `ctx.inject` keeps `uiWorkspace` optional for
  // hosts without a workspace shell while reusing the single bundle client face.
  const mountWorkspaceFeatures = subCtx => {
    registerWorkbenchPanel(subCtx, { visibility: a2aVisibility });
    const disposeSidebarStatus = mountAcpSidebarStatus(subCtx, a2aVisibility, {
      getSelectedPreset: id => selectedPresets.get(id),
    });
    if (globalThis.window?.__DSH_EMBED_MODE__ && typeof globalThis.window.__DSH_EMBED_OPEN_SESSION__ !== 'function') {
      const opener = sid => openSessionSafe(subCtx, sid, { fromEmbedParent: true });
      globalThis.window.__DSH_EMBED_OPEN_SESSION__ = opener;
      if (globalThis.window.__DSH_EMBED_PENDING_SESSION__) {
        void openSessionSafe(subCtx, globalThis.window.__DSH_EMBED_PENDING_SESSION__, { fromEmbedParent: true });
      }
      const releaseOpener = () => {
        if (globalThis.window?.__DSH_EMBED_OPEN_SESSION__ === opener) {
          delete globalThis.window.__DSH_EMBED_OPEN_SESSION__;
        }
      };
      if (typeof subCtx.effect === 'function') subCtx.effect(() => releaseOpener);
      else if (typeof ctx.effect === 'function') ctx.effect(() => releaseOpener);
    }
    if (typeof subCtx.effect === 'function') subCtx.effect(() => disposeSidebarStatus);
    else if (typeof ctx.effect === 'function') ctx.effect(() => disposeSidebarStatus);
  };
  if (typeof ctx.inject === 'function') {
    ctx.inject(['slots', 'locale', 'uiWorkspace'], mountWorkspaceFeatures);
  } else if (ctx.uiWorkspace) {
    mountWorkspaceFeatures(ctx);
  }

  // Register per-row `plugins.row.config` panels for `oneagents-acp` and `oneagents-dsh-a2a`
  // when the host supports Typert remote mounting and Plugin Manager row config slots.
  registerRowConfigPanels(ctx);

  // Settings quota page; its enable/disable switch toggles the bundled
  // `@1agents/acp-service/magpie-quota` host row, not the whole ACP plugin.
  registerMagpieQuota(ctx);
}
