import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  ACP_HEADER_LOGO_ID,
  ACP_ROW_BRIDGE_ID,
  ACP_ROW_HOVER_ID,
  ACP_ROW_LEADING_ID,
  computeSessionRowState,
  createAcpSidebarStatusController,
  inspectRowSlot,
  resolveSessionEngine,
} from '../src/acp-sidebar-status-model.js';

function createSnapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    _listeners: listeners,
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    set: next => {
      state = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

function createFakeDom() {
  const observers = [];
  const docListeners = new Map();
  const makeEl = tag => {
    const attrs = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      parentNode: null,
      children: [],
      get firstElementChild() { return this.children[0] ?? null; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
        for (const obs of observers) {
          if (obs.target === this || obs.target.contains?.(this)) {
            obs.callback([{ type: 'attributes', target: this, attributeName: k }]);
          }
        }
      },
      removeAttribute(k) {
        attrs.delete(k);
        for (const obs of observers) {
          if (obs.target === this || obs.target.contains?.(this)) {
            obs.callback([{ type: 'attributes', target: this, attributeName: k }]);
          }
        }
      },
      getAttribute(k) {
        if (k === 'class') return this.className || attrs.get('class') || null;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) { return attrs.has(k); },
      append(...nodes) {
        for (const child of nodes) {
          if (!child || typeof child !== 'object') continue;
          child.parentNode = this;
          this.children.push(child);
        }
        for (const obs of observers) {
          if (obs.target === this || obs.target.contains?.(this)) {
            obs.callback([{ type: 'childList', target: this, addedNodes: nodes, removedNodes: [] }]);
          }
        }
      },
      clearChildren() {
        const removed = [...this.children];
        for (const c of removed) c.parentNode = null;
        this.children.length = 0;
        for (const obs of observers) {
          if (obs.target === this || obs.target.contains?.(this)) {
            obs.callback([{ type: 'childList', target: this, addedNodes: [], removedNodes: removed }]);
          }
        }
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === '[role="treeitem"]' && cur.getAttribute('role') === 'treeitem') return cur;
          const attrHas = /^\[([^=\]]+)\]$/.exec(sel);
          if (attrHas && cur.getAttribute(attrHas[1]) !== null) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c.contains?.(target));
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const out = [];
        const match = node => {
          const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
          if (attrEq) return node.getAttribute(attrEq[1]) === attrEq[2];
          const attrHas = /^\[([^=\]]+)\]$/.exec(sel);
          if (attrHas) return node.getAttribute(attrHas[1]) !== null;
          return false;
        };
        const walk = node => {
          for (const child of node.children) {
            if (match(child)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
    };
    return el;
  };
  const doc = {
    hidden: false,
    head: makeEl('head'),
    body: makeEl('body'),
    createElement: tag => makeEl(tag),
    getElementById: id => {
      const find = node => {
        if (!node) return null;
        if (node.id === id || node.getAttribute?.('id') === id) return node;
        for (const child of node.children ?? []) {
          const found = find(child);
          if (found) return found;
        }
        return null;
      };
      return find(doc.head) ?? find(doc.body);
    },
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) docListeners.set(type, set = new Set());
      set.add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    emitVisibility(hidden) {
      this.hidden = hidden;
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
    },
  };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.target = null; this.options = null; }
    observe(target, options) { this.target = target; this.options = options; observers.push(this); }
    disconnect() {
      const idx = observers.indexOf(this);
      if (idx >= 0) observers.splice(idx, 1);
    }
  }
  return { document: doc, MutationObserver: FakeMutationObserver, makeEl, observers, docListeners };
}

function hookRenderer() {
  const instances = new Map();
  let activeInstance;

  const getInstance = key => {
    let inst = instances.get(key);
    if (!inst) {
      inst = { values: [], effects: [], index: 0, pending: [], subs: [] };
      instances.set(key, inst);
    }
    return inst;
  };

  const hooks = {
    useState(initial) {
      const inst = activeInstance;
      const slot = inst.index++;
      if (!(slot in inst.values)) inst.values[slot] = typeof initial === 'function' ? initial() : initial;
      return [inst.values[slot], value => { inst.values[slot] = typeof value === 'function' ? value(inst.values[slot]) : value; }];
    },
    useRef(initial) {
      const inst = activeInstance;
      const slot = inst.index++;
      if (!(slot in inst.values)) inst.values[slot] = { current: initial };
      return inst.values[slot];
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const inst = activeInstance;
      const slot = inst.index++;
      if (!inst.subs[slot]) {
        const unsub = subscribe(() => {});
        inst.subs[slot] = unsub;
      }
      return getSnapshot();
    },
    useEffect(setup, dependencies) {
      const inst = activeInstance;
      const slot = inst.index++;
      const previous = inst.effects[slot];
      const changed = !previous
        || !Array.isArray(dependencies)
        || !Array.isArray(previous.dependencies)
        || dependencies.length !== previous.dependencies.length
        || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]));
      if (changed) {
        inst.pending.push(() => {
          previous?.cleanup?.();
          inst.effects[slot] = { dependencies, cleanup: setup() };
        });
      }
    },
    useLayoutEffect(setup, dependencies) {
      return hooks.useEffect(setup, dependencies);
    },
  };

  const expand = (node, path, usedKeys) => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`, usedKeys));
    if (node.__portal) return { ...node, node: expand(node.node, `${path}#portal`, usedKeys) };
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      usedKeys.add(key);
      const inst = getInstance(key);
      const prevActive = activeInstance;
      activeInstance = inst;
      inst.index = 0;
      inst.pending = [];
      let rendered;
      try {
        rendered = node.type({ ...(node.props ?? {}), ...(node.children?.length ? { children: node.children } : {}) });
      } finally {
        activeInstance = prevActive;
      }
      const expanded = expand(rendered, key, usedKeys);
      for (const effect of inst.pending) effect();
      return expanded;
    }
    if (node.children !== undefined) {
      return { ...node, children: expand(node.children, `${path}/${node.type}`, usedKeys) };
    }
    return node;
  };

  return {
    hooks,
    render(component, props, rootKey = 'root') {
      const usedKeys = new Set();
      const tree = expand({ type: component, props, children: [] }, rootKey, usedKeys);
      for (const [key, inst] of [...instances.entries()]) {
        if (!key.startsWith(`${rootKey}:`)) continue;
        if (!usedKeys.has(key)) {
          for (const entry of inst.effects) entry?.cleanup?.();
          for (const unsub of inst.subs) if (typeof unsub === 'function') unsub();
          instances.delete(key);
        }
      }
      return tree;
    },
    unmount(rootKey) {
      for (const [key, inst] of [...instances.entries()]) {
        if (rootKey && !key.startsWith(`${rootKey}:`)) continue;
        for (const entry of inst.effects) entry?.cleanup?.();
        for (const unsub of inst.subs) if (typeof unsub === 'function') unsub();
        instances.delete(key);
      }
    },
  };
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out);
    return out;
  }
  if (node.__portal) {
    if (predicate(node)) out.push(node);
    return findNodes(node.node, predicate, out);
  }
  if (predicate(node)) out.push(node);
  if (node.children !== undefined) findNodes(node.children, predicate, out);
  return out;
}

test('session header shows the ACP engine logo and clips the host name chip', () => {
  assert.equal(ACP_HEADER_LOGO_ID, 'oneagents-acp-header-logo');
  const source = readFileSync(new URL('../src/acp-sidebar-status.js', import.meta.url), 'utf8');
  assert.match(source, /conversation\.session\.header\.actions', ACP_HEADER_LOGO_ID/);
  assert.match(source, /if \(!facts\?\.engine\?\.isAcp\) return null/);
  assert.match(source, /:has\(\[data-oneagents-header-logo\]\) > span:not\(\[data-oneagents-header-logo\]\)/);
});

test('resolveSessionEngine recognizes mainstream ACP engines, multi-account aliases, native DeepSeek, and generic ACP fallback', () => {
  assert.deepEqual(resolveSessionEngine('oneagents-acp-claude'), { id: 'claude', label: 'Claude', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-claudecode'), { id: 'claude', label: 'Claude', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-codex'), { id: 'codex', label: 'Codex', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-codex-work'), { id: 'codex', label: 'Codex', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-antigravity'), { id: 'antigravity', label: 'Antigravity', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-agy2'), { id: 'antigravity', label: 'Antigravity', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-gemini'), { id: 'gemini', label: 'Gemini', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-cursor'), { id: 'cursor', label: 'Cursor', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-opencode'), { id: 'opencode', label: 'OpenCode', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-kimi'), { id: 'kimi', label: 'Kimi', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-qwen'), { id: 'qwen', label: 'Qwen', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-grok'), { id: 'grok', label: 'Grok', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-copilot'), { id: 'copilot', label: 'Copilot', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-github-copilot'), { id: 'copilot', label: 'Copilot', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-trae'), { id: 'trae', label: 'Trae', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-kiro'), { id: 'kiro', label: 'Kiro', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-openclaw'), { id: 'openclaw', label: 'OpenClaw', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-codebuddy'), { id: 'codebuddy', label: 'CodeBuddy', isAcp: true });
  assert.deepEqual(resolveSessionEngine('oneagents-acp-custom-agent'), { id: 'acp', label: 'ACP', isAcp: true });

  // Native DSH presets & empty/null default to DeepSeek
  assert.deepEqual(resolveSessionEngine('standard'), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
  assert.deepEqual(resolveSessionEngine('minimal'), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
  assert.deepEqual(resolveSessionEngine('cordis'), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
  assert.deepEqual(resolveSessionEngine('dsh-superagent-superagent'), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
  assert.deepEqual(resolveSessionEngine(null), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
  assert.deepEqual(resolveSessionEngine(undefined), { id: 'deepseek', label: 'DeepSeek', isAcp: false });
});

test('computeSessionRowState enforces exact 5-state priority: warning > main running > children_running > completed > idle', () => {
  // 1. Warning (question/approval on main OR pending A2A child) outranks everything including mainRunning.
  assert.equal(computeSessionRowState({ mainRunning: true, nativeWarning: true, a2aWorkingCount: 2 }), 'warning');
  assert.equal(computeSessionRowState({ mainRunning: true, a2aPendingCount: 1 }), 'warning');
  assert.equal(computeSessionRowState({ mainRunning: false, a2aPendingCount: 1, nativeDone: true }), 'warning');

  // 2. Main session running stays `running` (so DSH native loading spinner displays untouched).
  assert.equal(computeSessionRowState({ mainRunning: true, a2aWorkingCount: 1 }), 'running');
  assert.equal(computeSessionRowState({ mainRunning: true, nativeDone: true }), 'running');

  // 3. Main session stopped + child (A2A or native subagent) still running -> `children_running` (blue), outranking premature nativeDone!
  assert.equal(computeSessionRowState({ mainRunning: false, a2aWorkingCount: 1, nativeDone: true }), 'children_running');
  assert.equal(computeSessionRowState({ mainRunning: false, nativeRunningSubagents: 1, nativeDone: true }), 'children_running');

  // 4. Main & all children stopped, not yet viewed -> `completed` (green).
  assert.equal(computeSessionRowState({ mainRunning: false, nativeDone: true }), 'completed');
  assert.equal(computeSessionRowState({ mainRunning: false, unseenCompleted: true }), 'completed');

  // 5. Completely quiet & viewed -> `idle` (white/neutral).
  assert.equal(computeSessionRowState({ mainRunning: false }), 'idle');
});

test('createAcpSidebarStatusController tracks A2A/subagent child completion -> unseen green -> viewed white and live preset changes', () => {
  const listStore = createSnapshotStore({
    ids: ['s-agy', 's-other'],
    byId: {
      's-agy': {
        id: 's-agy',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-agy2' },
      },
      's-other': {
        id: 's-other',
        running: false,
        retainedBy: { mainView: 1 },
        projectionValues: { agentPreset: 'standard' },
      },
    },
    projectionsBySession: {},
  });

  const a2aStore = createSnapshotStore({
    tasks: [
      { jobId: 'job-1', originSessionId: 's-agy', executionStatus: 'running', displayStatus: 'working' },
    ],
  });

  let presetHandler;
  let resetHandler;
  const ctx = {
    on: (ev, fn) => {
      if (ev === 'connection/reset') resetHandler = fn;
      return () => { if (ev === 'connection/reset') resetHandler = undefined; };
    },
    sessions: { list: listStore, binding: () => undefined },
    remote: { $on: (_ev, fn) => { presetHandler = fn; return () => { presetHandler = undefined; }; } },
  };

  const controller = createAcpSidebarStatusController(ctx, a2aStore);
  assert.strictEqual(controller.subscribe, controller.subscribe);
  assert.strictEqual(controller.getVersion, controller.getVersion);

  // Initially: main stopped, A2A child running -> children_running (blue), engine Antigravity.
  let facts = controller.getSessionFacts('s-agy');
  assert.equal(facts.engine.id, 'antigravity');
  assert.equal(computeSessionRowState(facts), 'children_running');
  assert.equal(facts.unseenCompleted, false);

  // A2A child enters pending approval -> warning (orange).
  a2aStore.set({
    tasks: [
      { jobId: 'job-1', originSessionId: 's-agy', executionStatus: 'awaiting_approval', pendingReviewId: 'rev-1' },
    ],
  });
  facts = controller.getSessionFacts('s-agy');
  assert.equal(computeSessionRowState(facts), 'warning');

  // A2A child resumes working -> blue again.
  a2aStore.set({
    tasks: [
      { jobId: 'job-1', originSessionId: 's-agy', executionStatus: 'running', displayStatus: 'working' },
    ],
  });
  assert.equal(computeSessionRowState(controller.getSessionFacts('s-agy')), 'children_running');

  // A2A child completes while user is still viewing `s-other` -> unseenCompleted = true -> green (`completed`)!
  a2aStore.set({
    tasks: [
      { jobId: 'job-1', originSessionId: 's-agy', executionStatus: 'completed', displayStatus: 'completed' },
    ],
  });
  facts = controller.getSessionFacts('s-agy');
  assert.equal(facts.unseenCompleted, true, 'background A2A completion triggers unread green reminder');
  assert.equal(computeSessionRowState(facts), 'completed');

  // User clicks into `s-agy` (`retainedBy.mainView: 1`) -> green clears immediately back to `idle` (white)!
  listStore.set({
    ...listStore.getSnapshot(),
    byId: {
      ...listStore.getSnapshot().byId,
      's-agy': { ...listStore.getSnapshot().byId['s-agy'], retainedBy: { mainView: 1 } },
      's-other': { ...listStore.getSnapshot().byId['s-other'], retainedBy: {} },
    },
  });
  facts = controller.getSessionFacts('s-agy');
  assert.equal(facts.unseenCompleted, false, 'opening session clears green reminder back to white/idle');
  assert.equal(computeSessionRowState(facts), 'idle');

  // Live preset selection event updates engine immediately (e.g., blank session switched to Claude).
  presetHandler('s-other', 'oneagents-acp-claude');
  assert.equal(controller.getSessionFacts('s-other').engine.id, 'claude');

  // connection/reset clears stale local preset cache so session falls back to server projection (`standard` -> DeepSeek).
  resetHandler();
  assert.equal(controller.getSessionFacts('s-other').engine.id, 'deepseek');

  controller.dispose();
  assert.equal(listStore._listeners.size, 0, 'dispose cleans up sessions.list subscription');
  assert.equal(a2aStore._listeners.size, 0, 'dispose cleans up a2a visibility subscription');
  assert.equal(presetHandler, undefined, 'dispose cleans up agent-preset/selected listener');
  assert.equal(resetHandler, undefined, 'dispose cleans up connection/reset listener');
});

test('inspectRowSlot distinguishes archived blank slots, leading icons, and native warning/done/ongoing dots', () => {
  const dom = createFakeDom();
  const emptySlot = dom.makeEl('span');
  assert.deepEqual(inspectRowSlot(emptySlot), {
    hasLeadingIcon: false,
    hasNativeDot: false,
    nativeWarning: false,
    nativeDone: false,
  });

  const leadingSlot = dom.makeEl('span');
  const icon = dom.makeEl('span');
  icon.setAttribute('data-oneagents-acp-icon', '');
  icon.setAttribute('data-oneagents-acp-leading', '');
  leadingSlot.append(icon);
  assert.deepEqual(inspectRowSlot(leadingSlot), {
    hasLeadingIcon: true,
    hasNativeDot: false,
    nativeWarning: false,
    nativeDone: false,
  });

  const doneSlot = dom.makeEl('span');
  const dot = dom.makeEl('span');
  dot.setAttribute('data-state', 'done');
  doneSlot.append(dot);
  assert.deepEqual(inspectRowSlot(doneSlot), {
    hasLeadingIcon: false,
    hasNativeDot: true,
    nativeWarning: false,
    nativeDone: true,
  });

  const warnSlot = dom.makeEl('span');
  const wDot = dom.makeEl('span');
  wDot.setAttribute('data-state', 'warning');
  warnSlot.append(wDot);
  assert.deepEqual(inspectRowSlot(warnSlot), {
    hasLeadingIcon: false,
    hasNativeDot: true,
    nativeWarning: true,
    nativeDone: false,
  });
});

test('bundled client renders authentic agent brand icons with bottom-right status corner dots, preserves native loading, and respects accessibility & blank/archived suppression', async () => {
  // Note: loads freshly built `dist/client.js` (run `pnpm --filter @1agents/dsh-acp build` before `test:only`).
  const bundlePath = new URL(process.env.ACP_CLIENT_BUNDLE ?? '../dist/client.js', import.meta.url);
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();
  const slots = new Map();
  const cleanups = [];
  const subscribeRefs = [];

  const sessionList = createSnapshotStore({
    ids: ['s-claude', 's-agy', 's-agy-2', 's-codex', 's-deepseek', 's-blank', 's-archived'],
    byId: {
      's-claude': {
        id: 's-claude',
        title: 'Build feature',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-claude' },
      },
      's-agy': {
        id: 's-agy',
        title: 'Research',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-agy2' },
      },
      's-agy-2': {
        id: 's-agy-2',
        title: 'Research 2',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-antigravity' },
      },
      's-codex': {
        id: 's-codex',
        title: 'Codex review',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-codex' },
      },
      's-deepseek': {
        id: 's-deepseek',
        title: 'Native session',
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'standard' },
      },
      's-blank': {
        id: 's-blank',
        title: '',
        blank: true,
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-claude' },
      },
      's-archived': {
        id: 's-archived',
        title: 'Old archived',
        archived: true,
        running: false,
        retainedBy: {},
        projectionValues: { agentPreset: 'oneagents-acp-codex' },
      },
    },
    projectionsBySession: {},
  });

  let tasksPayload = {
    total: 1,
    items: [
      {
        jobId: 'job-a2a-1',
        originSessionId: 's-claude',
        backendSessionId: 'child-1',
        executionStatus: 'running',
        displayStatus: 'working',
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ],
  };

  let client;
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
    document: fakeDom.document,
    MutationObserver: fakeDom.MutationObserver,
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load(mod) {
          client = mod.factory(id => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
                useState: hooks.hooks.useState,
                useEffect: hooks.hooks.useEffect,
                useLayoutEffect: hooks.hooks.useLayoutEffect,
                useRef: hooks.hooks.useRef,
                useSyncExternalStore: (sub, snap) => {
                  subscribeRefs.push(sub);
                  return hooks.hooks.useSyncExternalStore(sub, snap);
                },
              };
            }
            if (id === 'react-dom') {
              return {
                createPortal: (node, container) => ({ __portal: true, node, container }),
              };
            }
            throw new Error(`Unexpected require: ${id}`);
          });
        },
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async url => {
      const path = String(url);
      if (path === '/workbench/ui/api/session') return { ok: true, status: 200, json: async () => ({ authenticated: true }) };
      if (path === '/workbench/ui/api/approvals') return { ok: true, status: 200, json: async () => ({ counts: { total: 0 } }) };
      if (path === '/workbench/ui/api/dsh/sessions') {
        return { ok: true, status: 200, json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }) };
      }
      if (path.startsWith('/workbench/ui/api/tasks')) {
        return { ok: true, status: 200, json: async () => tasksPayload };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  runInNewContext(readFileSync(bundlePath, 'utf8'), sandbox, { filename: 'dist/client.js' });

  const ctx = {
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
    on: () => () => {},
    inject: (_deps, fn) => fn(ctx),
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    slots: {
      entries: name => (name === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : []),
      inject: (_key, setup) => { const c = setup(); if (c) cleanups.push(c); return c ?? (() => {}); },
      register: (options, component) => {
        const key = options.key ?? options.id ?? options.name;
        slots.set(`${options.name}:${key}`, { options, component });
        return () => slots.delete(`${options.name}:${key}`);
      },
    },
    conversation: { blocks: { set: () => {} } },
    sessions: {
      list: sessionList,
      binding: () => undefined,
      subagentAddress: () => undefined,
    },
    remote: { $on: () => () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => () => {} },
    uiWorkspace: { openSession: () => {} },
    layout: { selectPanel: () => {} },
  };

  client.apply(ctx);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.ok(slots.has(`sidebar.session.row.leading:${ACP_ROW_LEADING_ID}`));
  assert.ok(slots.has(`sidebar.session.row.trailing:${ACP_ROW_BRIDGE_ID}`));
  assert.ok(slots.has(`sidebar.session.row.hover:${ACP_ROW_HOVER_ID}`));

  const Leading = slots.get(`sidebar.session.row.leading:${ACP_ROW_LEADING_ID}`).component;
  const Bridge = slots.get(`sidebar.session.row.trailing:${ACP_ROW_BRIDGE_ID}`).component;
  const Hover = slots.get(`sidebar.session.row.hover:${ACP_ROW_HOVER_ID}`).component;

  // Verify injected CSS narrows override selector to `[data-state]` (preserving `.visuallyHidden`)
  // and styles the bottom-right `.oacp-row-status-dot` without whole-icon color tinting.
  const injectedStyles = fakeDom.document.head.children.map(el => el.textContent).join('\n');
  assert.match(injectedStyles, /\[data-oneagents-acp-override\]\s*>\s*\[data-state\]/);
  assert.doesNotMatch(injectedStyles, /:not\(\[data-oneagents-acp-icon\]\)/);
  assert.match(injectedStyles, /\.oacp-row-status-dot\[data-acp-status-dot="warning"\]/);
  assert.match(injectedStyles, /\.oacp-row-status-dot\[data-acp-status-dot="completed"\]/);
  // Spinner角标样式与 DSH 原生 `StateDot` ongoing 一致，且主图标选择器收紧为子选择器避免撑大 spinner SVG。
  assert.match(injectedStyles, /\.oacp-row-icon > svg/);
  assert.match(injectedStyles, /\.oacp-row-status-spinner/);
  assert.match(injectedStyles, /\.oacp-spinner-motion/);
  assert.match(injectedStyles, /\.oacp-spinner-track/);
  assert.match(injectedStyles, /\.oacp-spinner-arc/);
  assert.match(injectedStyles, /oacp-spinner-spin/);
  assert.match(injectedStyles, /oacp-spinner-dash/);
  assert.match(injectedStyles, /prefers-reduced-motion:\s*reduce/);
  // 旧的蓝色呼吸灯关键帧与 children_running/running 纯色圆点规则必须彻底移除。
  assert.doesNotMatch(injectedStyles, /oacp-dot-pulse/);

  // 1. Leading slot renders authentic Claude brand SVG (#D97757) + DSH-style loading spinner when A2A child runs.
  let leadTree = hooks.render(Leading, { sessionId: 's-claude' }, 'lead');
  const leadBadge = findNodes(leadTree, n => n.props?.['data-oneagents-acp-icon'] !== undefined)[0];
  assert.equal(leadBadge.props['data-acp-engine'], 'claude');
  assert.equal(leadBadge.props['data-acp-state'], 'children_running');
  assert.equal(findNodes(leadBadge, n => n.type === 'path' && n.props?.fill === '#D97757').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.['data-acp-status-dot'] === 'children_running').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.['data-acp-status-spinner'] === 'children_running').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.className === 'oacp-row-status-spinner').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.className === 'oacp-spinner-motion').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.className === 'oacp-spinner-track').length, 1);
  assert.equal(findNodes(leadBadge, n => n.props?.className === 'oacp-spinner-arc').length, 1);
  const leadSpinnerSvg = findNodes(leadBadge, n => n.type === 'svg' && n.props?.width === 9)[0];
  assert.ok(leadSpinnerSvg, 'spinner renders a dedicated 9x9 svg');
  assert.equal(leadSpinnerSvg.props.viewBox, '0 0 24 24');
  assert.equal(leadSpinnerSvg.props['aria-hidden'], true);
  assert.equal(findNodes(leadBadge, n => n.props?.className === 'oacp-row-status-dot').length, 0, 'children_running no longer renders the pulsing dot');

  // Re-rendering Leading keeps the exact same `subscribe` function identity for useSyncExternalStore.
  subscribeRefs.length = 0;
  hooks.render(Leading, { sessionId: 's-claude' }, 'lead');
  hooks.render(Leading, { sessionId: 's-claude' }, 'lead');
  assert.equal(subscribeRefs.length, 2);
  assert.strictEqual(subscribeRefs[0], subscribeRefs[1], 'useSyncExternalStore subscribe reference stays stable');

  // Idle rows render their authentic brand SVG with NO bottom-right status indicator at all!
  const dsTree = hooks.render(Leading, { sessionId: 's-deepseek' }, 'lead-ds');
  assert.equal(findNodes(dsTree, n => n.type === 'path' && n.props?.fill === '#4D6BFE').length, 1);
  assert.equal(findNodes(dsTree, n => n.props?.['data-acp-status-dot'] !== undefined).length, 0, 'idle session shows clean icon without corner dot');
  assert.equal(findNodes(dsTree, n => n.props?.['data-acp-status-spinner'] !== undefined).length, 0, 'idle session shows no spinner');

  const codexTree = hooks.render(Leading, { sessionId: 's-codex' }, 'lead-codex');
  assert.equal(findNodes(codexTree, n => n.type === 'path' && n.props?.fill === 'currentColor').length, 1);
  assert.equal(findNodes(codexTree, n => n.props?.['data-acp-status-dot'] !== undefined).length, 0);
  assert.equal(findNodes(codexTree, n => n.props?.['data-acp-status-spinner'] !== undefined).length, 0);

  // Multiple Antigravity rows allocate distinct gradient IDs so hiding one row never breaks another's SVG fill.
  const agyTree1 = hooks.render(Leading, { sessionId: 's-agy' }, 'lead-agy-1');
  const agyTree2 = hooks.render(Leading, { sessionId: 's-agy-2' }, 'lead-agy-2');
  const agyGrad1 = findNodes(agyTree1, n => n.type === 'linearGradient')[0]?.props?.id;
  const agyGrad2 = findNodes(agyTree2, n => n.type === 'linearGradient')[0]?.props?.id;
  assert.ok(agyGrad1 && agyGrad2 && agyGrad1 !== agyGrad2, 'gradient IDs are unique per rendered icon');

  // Hover card suppresses blank & archived rows while rendering engine + status for active rows.
  assert.equal(hooks.render(Hover, { sessionId: 's-blank' }, 'hover-blank'), null);
  assert.equal(hooks.render(Hover, { sessionId: 's-archived' }, 'hover-archived'), null);
  const hoverClaude = hooks.render(Hover, { sessionId: 's-claude' }, 'hover-claude');
  assert.equal(findNodes(hoverClaude, n => n.props?.['data-acp-status-dot'] === 'children_running').length, 1);
  assert.equal(findNodes(hoverClaude, n => n.props?.['data-acp-status-spinner'] === 'children_running').length, 1);
  assert.equal(findNodes(hoverClaude, n => n.props?.className === 'oacp-spinner-arc').length, 1);

  // 2. Build a real DSH row DOM (`[role="treeitem"] > .slot + .trailing`) where DSH put premature `done` dot
  //    while A2A child is still running -> Bridge overrides `.slot` and portals Claude brand icon + BLUE corner dot!
  const rowEl = fakeDom.makeEl('div');
  rowEl.setAttribute('role', 'treeitem');
  const slotEl = fakeDom.makeEl('span');
  const doneDot = fakeDom.makeEl('span');
  doneDot.setAttribute('data-state', 'done');
  slotEl.append(doneDot);
  const trailingEl = fakeDom.makeEl('span');
  const anchorEl = fakeDom.makeEl('span');
  trailingEl.append(anchorEl);
  rowEl.append(slotEl, trailingEl);

  // Attach ref callback into Bridge instance so `anchorEl` points to our DOM anchor inside `rowEl`.
  let bridgeTree = hooks.render(Bridge, { sessionId: 's-claude' }, 'bridge');
  const bridgeSpan = findNodes(bridgeTree, n => n.props?.['data-oneagents-acp-bridge'] !== undefined)[0];
  bridgeSpan.props.ref(anchorEl);
  bridgeTree = hooks.render(Bridge, { sessionId: 's-claude' }, 'bridge');
  // Re-render once more after setState(slotEl, slotInfo) settles.
  bridgeTree = hooks.render(Bridge, { sessionId: 's-claude' }, 'bridge');

  assert.equal(slotEl.getAttribute('data-oneagents-acp-override'), '', 'overrides premature DSH done dot while A2A child runs');
  let portals = findNodes(bridgeTree, n => n.__portal === true);
  assert.equal(portals.length, 1);
  assert.strictEqual(portals[0].container, slotEl);
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-state'] === 'children_running').length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-status-dot'] === 'children_running').length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-status-spinner'] === 'children_running').length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.className === 'oacp-row-status-spinner').length, 1);

  // 3. When main session starts running (`running: true`, no warning) -> Bridge drops override so DSH native loading spinner shows!
  sessionList.set({
    ...sessionList.getSnapshot(),
    byId: {
      ...sessionList.getSnapshot().byId,
      's-claude': { ...sessionList.getSnapshot().byId['s-claude'], running: true },
    },
  });
  bridgeTree = hooks.render(Bridge, { sessionId: 's-claude' }, 'bridge');
  assert.equal(slotEl.getAttribute('data-oneagents-acp-override'), null, 'main running preserves DSH native loading spinner');
  assert.equal(findNodes(bridgeTree, n => n.__portal === true).length, 0);

  // 3b. Hover card for a *running* main session uses the same DSH-style spinner (not a plain dot).
  const hoverRunning = hooks.render(Hover, { sessionId: 's-claude' }, 'hover-running');
  assert.equal(findNodes(hoverRunning, n => n.props?.['data-acp-status-spinner'] === 'running').length, 1);
  assert.equal(findNodes(hoverRunning, n => n.props?.['data-acp-status-dot'] === 'running').length, 1);
  assert.equal(findNodes(hoverRunning, n => n.props?.className === 'oacp-row-status-dot').length, 0, 'running hover uses spinner, not the pulsing dot');

  // 4. Native warning (`data-state="warning"`) arrives while main is running -> MutationObserver fires -> Bridge overrides with Claude brand icon + ORANGE corner dot!
  doneDot.setAttribute('data-state', 'warning');
  bridgeTree = hooks.render(Bridge, { sessionId: 's-claude' }, 'bridge');
  assert.equal(slotEl.getAttribute('data-oneagents-acp-override'), '', 'warning outranks main running');
  portals = findNodes(bridgeTree, n => n.__portal === true);
  assert.equal(portals.length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-state'] === 'warning').length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-status-dot'] === 'warning').length, 1);
  assert.equal(findNodes(portals[0], n => n.props?.className === 'oacp-row-status-dot').length, 1, 'warning keeps the plain orange dot');
  assert.equal(findNodes(portals[0], n => n.props?.['data-acp-status-spinner'] !== undefined).length, 0, 'warning never uses the spinner');

  // 5. Archived row (empty `.slot` with neither native dot nor leading icon) -> Bridge stays completely dormant!
  const archRow = fakeDom.makeEl('div');
  archRow.setAttribute('role', 'treeitem');
  const archSlot = fakeDom.makeEl('span');
  const archTrailing = fakeDom.makeEl('span');
  const archAnchor = fakeDom.makeEl('span');
  archTrailing.append(archAnchor);
  archRow.append(archSlot, archTrailing);
  let archTree = hooks.render(Bridge, { sessionId: 's-archived' }, 'arch');
  findNodes(archTree, n => n.props?.['data-oneagents-acp-bridge'] !== undefined)[0].props.ref(archAnchor);
  archTree = hooks.render(Bridge, { sessionId: 's-archived' }, 'arch');
  archTree = hooks.render(Bridge, { sessionId: 's-archived' }, 'arch');
  assert.equal(archSlot.getAttribute('data-oneagents-acp-override'), null, 'archived row remains blank');
  assert.equal(findNodes(archTree, n => n.__portal === true).length, 0);

  // 5b. Main stopped + all children done: a native `done` dot (non-running session) -> Bridge overrides with a GREEN completed dot (not a spinner).
  const doneRow = fakeDom.makeEl('div');
  doneRow.setAttribute('role', 'treeitem');
  const doneSlot = fakeDom.makeEl('span');
  const doneNativeDot = fakeDom.makeEl('span');
  doneNativeDot.setAttribute('data-state', 'done');
  doneSlot.append(doneNativeDot);
  const doneTrailing = fakeDom.makeEl('span');
  const doneAnchor = fakeDom.makeEl('span');
  doneTrailing.append(doneAnchor);
  doneRow.append(doneSlot, doneTrailing);
  // s-codex has no A2A children and is not running -> native `done` resolves to `completed`.
  let doneTree = hooks.render(Bridge, { sessionId: 's-codex' }, 'bridge-done');
  findNodes(doneTree, n => n.props?.['data-oneagents-acp-bridge'] !== undefined)[0].props.ref(doneAnchor);
  doneTree = hooks.render(Bridge, { sessionId: 's-codex' }, 'bridge-done');
  doneTree = hooks.render(Bridge, { sessionId: 's-codex' }, 'bridge-done');
  assert.equal(doneSlot.getAttribute('data-oneagents-acp-override'), '', 'completed outranks idle');
  const donePortals = findNodes(doneTree, n => n.__portal === true);
  assert.equal(donePortals.length, 1);
  assert.equal(findNodes(donePortals[0], n => n.props?.['data-acp-state'] === 'completed').length, 1);
  assert.equal(findNodes(donePortals[0], n => n.props?.['data-acp-status-dot'] === 'completed').length, 1);
  assert.equal(findNodes(donePortals[0], n => n.props?.className === 'oacp-row-status-dot').length, 1, 'completed keeps the plain green dot');
  assert.equal(findNodes(donePortals[0], n => n.props?.['data-acp-status-spinner'] !== undefined).length, 0, 'completed never uses the spinner');

  // 6. Clean teardown removes slots, override attributes, and observers.
  hooks.unmount();
  assert.equal(slotEl.getAttribute('data-oneagents-acp-override'), null);
  for (const fn of cleanups) fn();
  assert.equal(slots.has(`sidebar.session.row.leading:${ACP_ROW_LEADING_ID}`), false);
  assert.equal(slots.has(`sidebar.session.row.trailing:${ACP_ROW_BRIDGE_ID}`), false);
  assert.equal(slots.has(`sidebar.session.row.hover:${ACP_ROW_HOVER_ID}`), false);
});

test('ensureStyles refreshes a pre-existing <style> in place on HMR mount and dispose removes it idempotently', async () => {
  // Simulates DSH plugin hot-reload: an OLD `<style id="oneagents-acp-sidebar-status-style">` (pre-upgrade,
  // without the loading spinner) is already in <head> before the freshly built client applies.
  const STYLE_ID = 'oneagents-acp-sidebar-status-style';
  const bundlePath = new URL(process.env.ACP_CLIENT_BUNDLE ?? '../dist/client.js', import.meta.url);
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();

  const oldStyle = fakeDom.makeEl('style');
  oldStyle.id = STYLE_ID;
  oldStyle.textContent = '/* pre-upgrade styles: no spinner */ .oacp-row-icon svg { width: 14px; height: 14px; }';
  fakeDom.document.head.append(oldStyle);
  assert.equal(fakeDom.document.getElementById(STYLE_ID), oldStyle, 'old style is seeded into the fake head');

  const cleanups = [];
  const workspaceCleanups = [];
  let capturingWorkspace = false;
  const slots = new Map();
  let client;
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    AbortController,
    document: fakeDom.document,
    MutationObserver: fakeDom.MutationObserver,
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load(mod) {
          client = mod.factory(id => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
                useState: hooks.hooks.useState,
                useEffect: hooks.hooks.useEffect,
                useLayoutEffect: hooks.hooks.useLayoutEffect,
                useRef: hooks.hooks.useRef,
                useSyncExternalStore: (sub, snap) => hooks.hooks.useSyncExternalStore(sub, snap),
              };
            }
            if (id === 'react-dom') {
              return { createPortal: (node, container) => ({ __portal: true, node, container }) };
            }
            throw new Error(`Unexpected require: ${id}`);
          });
        },
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async url => {
      const path = String(url);
      if (path === '/workbench/ui/api/session') return { ok: true, status: 200, json: async () => ({ authenticated: true }) };
      if (path === '/workbench/ui/api/approvals') return { ok: true, status: 200, json: async () => ({ counts: { total: 0 } }) };
      if (path === '/workbench/ui/api/dsh/sessions') return { ok: true, status: 200, json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }) };
      if (path.startsWith('/workbench/ui/api/tasks')) return { ok: true, status: 200, json: async () => ({ total: 0, items: [] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  runInNewContext(readFileSync(bundlePath, 'utf8'), sandbox, { filename: 'dist/client.js' });

  const sessionList = createSnapshotStore({ ids: [], byId: {}, projectionsBySession: {} });
  const ctx = {
    effect: fn => {
      const dispose = fn();
      if (typeof dispose === 'function') {
        cleanups.push(dispose);
        if (capturingWorkspace) workspaceCleanups.push(dispose);
      }
    },
    on: () => () => {},
    inject: (_deps, fn) => {
      capturingWorkspace = true;
      try { return fn(ctx); } finally { capturingWorkspace = false; }
    },
    locale: { register: () => () => {}, bind: () => key => key },
    slots: {
      entries: name => (name === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : []),
      inject: (_key, setup) => { const c = setup(); if (typeof c === 'function') cleanups.push(c); return c ?? (() => {}); },
      register: (options, component) => {
        const key = options.key ?? options.id ?? options.name;
        slots.set(`${options.name}:${key}`, { options, component });
        return () => slots.delete(`${options.name}:${key}`);
      },
    },
    conversation: { blocks: { set: () => {} } },
    sessions: { list: sessionList, binding: () => undefined, subagentAddress: () => undefined },
    remote: { $on: () => () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => () => {} },
    uiWorkspace: { openSession: () => {} },
    layout: { selectPanel: () => {} },
  };

  client.apply(ctx);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // The pre-existing <style> node must be refreshed IN PLACE, never duplicated, and must now carry the
  // new loading-spinner rules so HMR applies the upgrade immediately without a manual page reload.
  const statusStyles = fakeDom.document.head.children.filter(el => el.id === STYLE_ID || el.getAttribute?.('id') === STYLE_ID);
  assert.equal(statusStyles.length, 1, 'reuses the existing style node instead of appending a duplicate');
  assert.strictEqual(statusStyles[0], oldStyle, 'updates the exact pre-existing <style> node');
  assert.match(oldStyle.textContent, /\.oacp-row-status-spinner/);
  assert.match(oldStyle.textContent, /oacp-spinner-spin/);
  assert.match(oldStyle.textContent, /oacp-spinner-dash/);
  assert.match(oldStyle.textContent, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(oldStyle.textContent, /pre-upgrade/, 'stale pre-upgrade CSS is fully replaced');

  // `mountAcpSidebarStatus` registers its disposer via `ctx.effect(() => disposeSidebarStatus)` inside
  // `ctx.inject(...)`. Other workspace features (e.g. the trajectory sidebar) may register their own
  // effects in the same window, so locate the disposer that owns this style by identity: the sidebar
  // status disposer is the one whose invocation removes the pre-existing <style> node.
  const ownsStyle = dispose => {
    if (typeof dispose !== 'function') return false;
    try { dispose(); } catch { /* unrelated disposer teardown error */ }
    return fakeDom.document.getElementById(STYLE_ID) === null;
  };
  const owner = workspaceCleanups.findIndex(ownsStyle);
  assert.notEqual(owner, -1, 'sidebar status disposer was registered');
  const disposeSidebarStatus = workspaceCleanups[owner];
  // Idempotent: a duplicate dispose() must be a safe no-op (no throw, no style resurrection).
  disposeSidebarStatus();
  assert.equal(fakeDom.document.getElementById(STYLE_ID), null, 'duplicate dispose stays a no-op');
});
