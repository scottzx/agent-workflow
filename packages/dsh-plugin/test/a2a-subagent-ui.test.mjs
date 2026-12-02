import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createA2ASidebarVisibility, HIDE_A2A_STORAGE_KEY } from '../src/a2a-sidebar-visibility.js';
import { classifyTaskStatus, orderOriginTasks, resolveAncestorChain } from '../src/a2a-subagent-model.js';

/**
 * Minimal React-like hook renderer supporting nested function components (per-instance hook state)
 * so bundled `dist/client.js` components can be mounted, re-rendered, and unmounted in node:test.
 */
function hookRenderer() {
  const instances = new Map();
  let activeInstance;

  const getInstance = key => {
    let inst = instances.get(key);
    if (!inst) {
      inst = { values: [], effects: [], index: 0, pending: [] };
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
  };

  const expand = (node, path, usedKeys) => {
    if (node == null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${idx}]`, usedKeys));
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
          instances.delete(key);
        }
      }
      return tree;
    },
    unmount(rootKey) {
      for (const [key, inst] of [...instances.entries()]) {
        if (rootKey && !key.startsWith(`${rootKey}:`)) continue;
        for (const entry of inst.effects) entry?.cleanup?.();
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
  if (predicate(node)) out.push(node);
  if (node.children !== undefined) findNodes(node.children, predicate, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children);
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
  };
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

test('a2a sidebar visibility aggregates /dsh/sessions and /tasks (Desktop + :3466 split), projects origin & parentId, nudges host store, and cleans up HMR subscriptions', async () => {
  const rawSnapshot = {
    ids: ['parent-1', 'a2a-dsh-1', 'a2a-3466-1', 'native-sub-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main Session', blank: false, running: false, updatedAt: 10 },
      'a2a-dsh-1': { id: 'a2a-dsh-1', title: 'In-Process A2A', blank: false, running: true, updatedAt: 20 },
      'a2a-3466-1': { id: 'a2a-3466-1', title: 'Shared-Dir 3466 A2A', blank: false, running: false, updatedAt: 25 },
      'native-sub-1': { id: 'native-sub-1', title: 'Native Sub', blank: false, running: false, origin: 'subagent', updatedAt: 15 },
    },
  };
  const origListeners = new Set();
  const nudgedIds = [];

  // Put getSnapshot/subscribe on a prototype to also verify prototype-method restore uses `delete`.
  class ProtoList {
    getSnapshot() { return rawSnapshot; }
    subscribe(fn) {
      origListeners.add(fn);
      return () => { origListeners.delete(fn); };
    }
  }
  const list = new ProtoList();
  const storage = fakeStorage();

  const visibility = createA2ASidebarVisibility(
    {
      sessions: {
        list,
        refreshProjections: async id => { nudgedIds.push(id); },
      },
    },
    {
      storage,
      pollMs: 0,
      fetchImpl: async url => {
        if (String(url) === '/workbench/ui/api/dsh/sessions') {
          // Simulate Desktop where in-process A2A host is unavailable (`headless_runtime`),
          // so only `/tasks` reveals sessions executed on `:3466` sharing `~/.dsh`.
          return {
            ok: true,
            status: 200,
            json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }),
          };
        }
        if (String(url) === '/workbench/ui/api/tasks?limit=200') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              items: [
                {
                  jobId: 'job-3466',
                  title: 'Remote-port Shared Local Task',
                  originSessionId: 'parent-1',
                  backendSessionId: 'a2a-3466-1',
                  executionStatus: 'completed',
                  displayStatus: 'completed',
                  updatedAt: '2026-12-02T01:00:00Z',
                },
                {
                  jobId: 'job-inproc',
                  title: 'In-process Task',
                  originSessionId: 'parent-1',
                  backendSessionId: 'a2a-dsh-1',
                  executionStatus: 'working',
                  displayStatus: 'working',
                  updatedAt: '2026-12-02T01:05:00Z',
                },
                {
                  jobId: 'job-truly-remote',
                  title: 'Other Machine Task',
                  originSessionId: 'parent-1',
                  backendSessionId: 'remote-only-99',
                  executionStatus: 'working',
                  displayStatus: 'working',
                  updatedAt: '2026-12-02T01:06:00Z',
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    },
  );

  let notifications = 0;
  // Subscribe through patched list, then intentionally leave it active until dispose() to verify
  // uninstallPatch() unsubscribes it from the underlying host store (no HMR listener leak).
  list.subscribe(() => { notifications += 1; });
  assert.equal(origListeners.size, 2, 'underlying store holds user subscriber + raw hydration observer');

  visibility.start();
  await flush();
  await flush();

  const hiddenSnap1 = list.getSnapshot();
  const hiddenSnap2 = list.getSnapshot();
  assert.strictEqual(hiddenSnap1, hiddenSnap2, 'derived snapshot must stay referentially stable for useSyncExternalStore');
  assert.equal(hiddenSnap1.byId['a2a-3466-1'].origin, 'subagent', 'session executed on :3466 is hidden on Desktop via /tasks backendSessionId');
  assert.equal(hiddenSnap1.byId['a2a-3466-1'].parentId, 'parent-1', 'parentId is projected for native header lineage');
  assert.equal(hiddenSnap1.byId['a2a-dsh-1'].origin, 'subagent');
  assert.equal(hiddenSnap1.byId['parent-1'].origin, undefined);
  assert.equal(rawSnapshot.byId['a2a-3466-1'].origin, undefined, 'raw host snapshot must not be mutated');
  assert.equal(rawSnapshot.byId['a2a-3466-1'].parentId, undefined, 'raw host snapshot must not be mutated');
  assert.equal(visibility.getSnapshot().hiddenCount, 2, 'counts only local ordinary A2A sessions, not remote-only or already-native subagents');
  assert.equal(visibility.isLocalSession('a2a-3466-1'), true, 'session present in raw byId is recognized as local');
  assert.equal(visibility.isLocalSession('remote-only-99'), false, 'session absent from host and raw byId remains remote');
  assert.ok(nudgedIds.length >= 1, 'refreshProjections nudges pre-existing host store subscribers');

  visibility.toggle();
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'false');
  assert.strictEqual(list.getSnapshot(), rawSnapshot, 'toggling off restores the original unmodified snapshot');
  assert.equal(visibility.getSnapshot().hiddenCount, 0);
  assert.ok(notifications >= 1);

  visibility.setEnabled(true);
  assert.equal(list.getSnapshot().byId['a2a-3466-1'].origin, 'subagent');
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'true');

  visibility.dispose();
  assert.equal(origListeners.size, 0, 'dispose/uninstallPatch unsubscribes all wrapped listeners from underlying store');
  assert.equal(Object.prototype.hasOwnProperty.call(list, 'getSnapshot'), false, 'inherited getSnapshot is deleted on restore');
  assert.equal(Object.prototype.hasOwnProperty.call(list, 'subscribe'), false, 'inherited subscribe is deleted on restore');
  assert.strictEqual(list.getSnapshot(), rawSnapshot, 'dispose restores original list.getSnapshot');
});

test('a2a sidebar visibility ignores stale out-of-order refresh responses', async () => {
  let resolveFirst;
  let call = 0;
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: { getSnapshot: () => ({ ids: ['s-old', 's-new'], byId: { 's-old': { id: 's-old' }, 's-new': { id: 's-new' } } }), subscribe: () => () => {} } } },
    {
      storage: fakeStorage(),
      pollMs: 0,
      fetchImpl: async url => {
        if (String(url) === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        call += 1;
        if (call === 1) {
          return new Promise(resolve => { resolveFirst = resolve; });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [{ jobId: 'j-new', originSessionId: 'p1', backendSessionId: 's-new', executionStatus: 'working', displayStatus: 'working', updatedAt: '2026-12-02T02:00:00Z' }] }),
        };
      },
    },
  );
  visibility.start();
  const second = visibility.refresh();
  await second;
  assert.equal(visibility.getSnapshot().tasks.map(t => t.jobId).join(','), 'j-new');

  // Resolve slow first response AFTER second already finished -> must be discarded and loading must settle to false.
  resolveFirst({
    ok: true,
    status: 200,
    json: async () => ({ items: [{ jobId: 'j-old', originSessionId: 'p1', backendSessionId: 's-old', executionStatus: 'working', displayStatus: 'working', updatedAt: '2026-12-02T01:00:00Z' }] }),
  });
  await flush();
  await flush();
  assert.equal(visibility.getSnapshot().tasks.map(t => t.jobId).join(','), 'j-new', 'stale response must not overwrite newer task list');
  assert.equal(visibility.getSnapshot().loading, false, 'loading must not stay stuck true after stale/aborted refresh');

  // Verify noteLocalSession parent mapping survives subsequent refresh() with different tasks.
  visibility.noteLocalSession('s-old', 'discovered-parent');
  assert.equal(visibility.getSnapshot().parentBySessionId.get('s-old'), 'discovered-parent');
  await visibility.refresh();
  assert.equal(visibility.getSnapshot().parentBySessionId.get('s-old'), 'discovered-parent', 'locally-noted parent persists across polls');
  visibility.dispose();
});

test('a2a sidebar visibility degrades gracefully when sessions.list is missing or frozen', () => {
  const frozenList = Object.freeze({ getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} });
  const visFrozen = createA2ASidebarVisibility({ sessions: { list: frozenList } }, { pollMs: 0, storage: fakeStorage() });
  visFrozen.start();
  assert.equal(visFrozen.getSnapshot().supported, false);
  visFrozen.dispose();

  const visMissing = createA2ASidebarVisibility({ sessions: {} }, { pollMs: 0, storage: fakeStorage() });
  visMissing.start();
  assert.equal(visMissing.getSnapshot().supported, false);
  visMissing.dispose();
});

test('orderOriginTasks prioritizes pending/working tasks and resolveAncestorChain is cycle-safe', () => {
  const items = [
    { jobId: 'done-1', executionStatus: 'completed', displayStatus: 'completed', updatedAt: '2026-12-01T10:00:00Z' },
    { jobId: 'work-1', executionStatus: 'working', displayStatus: 'working', updatedAt: '2026-12-01T09:00:00Z' },
    { jobId: 'child-1', parentJobRef: { sourceId: 's', jobId: 'work-1' }, executionStatus: 'working', displayStatus: 'working', updatedAt: '2026-12-01T09:05:00Z' },
    { jobId: 'pend-1', executionStatus: 'working', displayStatus: 'awaiting_human', pendingProcessRequestId: 'pr-1', updatedAt: '2026-12-01T08:00:00Z' },
  ];
  assert.equal(classifyTaskStatus(items[3]), 'pending');
  assert.equal(classifyTaskStatus(items[1]), 'working');
  assert.equal(classifyTaskStatus(items[0]), 'completed');

  const rows = orderOriginTasks(items);
  assert.deepEqual(rows.map(r => [r.task.jobId, r.depth]), [
    ['pend-1', 0],
    ['work-1', 0],
    ['child-1', 1],
    ['done-1', 0],
  ]);

  const parents = new Map([['grandchild', 'child'], ['child', 'root']]);
  assert.deepEqual(resolveAncestorChain('grandchild', parents), ['root', 'child']);
  const cyclic = new Map([['a', 'b'], ['b', 'a']]);
  assert.deepEqual(resolveAncestorChain('a', cyclic), ['b']);
});

test('unified client mounts left-sidebar toggle, native header breadcrumb switcher, parent dropdown, and handles remote fallback', async () => {
  const hooks = hookRenderer();
  const slots = new Map();
  const commands = new Map();
  const openedSessions = [];
  const selectedPanels = [];
  let failSelectPanel = false;
  const cleanups = [];
  const storage = fakeStorage();
  const nativeLineageCalls = [];
  const rawListSnapshot = {
    ids: ['parent-1', 'child-local-1', 'child-local-2', 'grandchild-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main Coordinator', blank: false, running: false, updatedAt: 10 },
      'child-local-1': { id: 'child-local-1', title: 'Implement Feature', blank: false, running: true, updatedAt: 20 },
      'child-local-2': { id: 'child-local-2', title: 'Write Tests', blank: false, running: false, updatedAt: 22 },
      'grandchild-1': { id: 'grandchild-1', title: 'Nested Helper', blank: false, running: false, updatedAt: 25 },
    },
  };
  const sessionList = {
    getSnapshot: () => rawListSnapshot,
    subscribe: () => () => {},
  };

  const bundle = readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    localStorage: storage,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:53928' },
    window: {
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(() => ({
            createElement: (type, props, ...children) => ({ type, props, children }),
            ...hooks.hooks,
          }));
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      getElementById: () => null,
    },
    fetch: async url => {
      const path = String(url);
      if (path === '/workbench/ui/api/session') {
        return { status: 200, ok: true, json: async () => ({ authenticated: true }) };
      }
      if (path === '/workbench/ui/api/dsh/sessions') {
        // Desktop has no in-process A2A host; tasks ran on :3466 sharing ~/.dsh.
        return { status: 200, ok: true, json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }) };
      }
      if (path === '/workbench/ui/api/tasks?limit=200') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            items: [
              {
                jobId: 'job-local-1',
                title: 'Implement Feature',
                originSessionId: 'parent-1',
                executionStatus: 'working',
                displayStatus: 'working',
                updatedAt: '2026-12-02T12:00:00Z',
                backendTaskId: 'task-local-1',
                backendSessionId: 'child-local-1',
                execution: { kind: 'resident', targetId: 't1', roleId: 'pr-delivery', presetStatus: 'recorded' },
              },
              {
                jobId: 'job-local-2',
                title: 'Write Tests',
                originSessionId: 'parent-1',
                executionStatus: 'completed',
                displayStatus: 'completed',
                updatedAt: '2026-12-02T11:55:00Z',
                backendTaskId: 'task-local-2',
                backendSessionId: 'child-local-2',
                execution: { kind: 'temporary', targetId: 't1', roleId: 'qa', presetStatus: 'recorded' },
              },
              {
                jobId: 'job-grandchild-1',
                title: 'Nested Helper',
                originSessionId: 'child-local-1',
                executionStatus: 'working',
                displayStatus: 'working',
                updatedAt: '2026-12-02T12:01:00Z',
                backendTaskId: 'task-grandchild-1',
                backendSessionId: 'grandchild-1',
                execution: { kind: 'temporary', targetId: 't1', presetStatus: 'recorded' },
              },
              {
                jobId: 'job-remote-1',
                title: 'WSL Cross Review',
                originSessionId: 'parent-1',
                executionStatus: 'working',
                displayStatus: 'awaiting_human',
                pendingProcessRequestId: 'pr-9',
                updatedAt: '2026-12-02T11:59:00Z',
                backendTaskId: 'task-remote-1',
                backendSessionId: 'wsl-session-only',
                execution: { kind: 'temporary', targetId: 't2', presetStatus: 'unknown', serviceInfo: { kind: 'a2a', source: 'backend_run', connectionAlias: 'wsl-node' } },
              },
            ],
            total: 4,
          }),
        };
      }
      if (path === '/workbench/ui/api/dsh/tasks/task-remote-1') {
        return { status: 200, ok: true, json: async () => ({ available: false, reason: 'not_on_this_host' }) };
      }
      if (path.includes('/approvals')) {
        return { status: 200, ok: true, json: async () => ({ totalPending: 0, counts: {} }) };
      }
      return { status: 404, ok: false, json: async () => ({}) };
    },
  });

  const nativeLineageEntry = {
    options: { name: 'conversation.session.header.lineage', priority: 0 },
    locale: 'subagent',
    inject: () => ({ openChild: () => {} }),
    component: props => {
      nativeLineageCalls.push(props.lineageSessionId);
      return { type: 'span', props: { 'data-native-lineage': props.lineageSessionId }, children: ['native'] };
    },
  };

  const ctx = {
    effect: setup => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); return cleanup ?? (() => {}); },
    on: () => {},
    inject: (_deps, fn) => fn(ctx),
    locale: { register: () => {}, bind: () => key => key },
    slots: {
      entries: key => {
        if (key === 'conversation.chat.node') {
          return [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }];
        }
        if (key === 'conversation.session.header.lineage') {
          const out = [nativeLineageEntry];
          const registered = slots.get('conversation.session.header.lineage:oneagents-a2a-lineage');
          if (registered) out.push(registered);
          return out;
        }
        return [];
      },
      inject: (_key, setup) => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); return cleanup ?? (() => {}); },
      register: (options, component) => {
        const key = options.key ?? options.id ?? options.name;
        slots.set(`${options.name}:${key}`, { options, component });
        return () => slots.delete(`${options.name}:${key}`);
      },
    },
    conversation: { blocks: { set: () => {} } },
    sessions: {
      list: sessionList,
      binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => 'standard' }) } } }),
      subagentAddress: () => undefined,
    },
    remote: { $on: () => {}, session: { modelCatalog: async () => ({ ok: true, value: { groups: [] } }), selectModel: async () => ({ ok: true }) } },
    commandUi: {
      register: def => {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    },
    uiWorkspace: { openSession: id => openedSessions.push(id) },
    layout: {
      selectPanel: id => {
        if (failSelectPanel) throw new Error('layout unavailable');
        selectedPanels.push(id);
      },
    },
  };

  client.apply(ctx);
  await flush();
  await flush();

  // 1. Left sidebar hides all 3 local A2A sessions (even with /dsh/sessions available=false) and sets parentId.
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].parentId, 'parent-1');
  assert.equal(sessionList.getSnapshot().byId['child-local-2'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['grandchild-1'].origin, 'subagent');
  assert.ok(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'));
  assert.ok(slots.has('conversation.session.header.lineage:oneagents-a2a-lineage'));
  assert.ok(slots.has('sidebar.panellist:oneagents-a2a-sidebar-toggle'));
  assert.ok(commands.has('a2a-sessions'));

  const lineageReg = slots.get('conversation.session.header.lineage:oneagents-a2a-lineage');
  assert.equal(lineageReg.options.priority, -1, 'A2A lineage wrapper takes precedence over native priority 0');
  assert.equal(lineageReg.options.locale, 'subagent', 'preserves native locale for delegation');
  assert.equal(lineageReg.options.inject, nativeLineageEntry.inject, 'preserves native inject for delegation');

  // 2. Left sidebar quick toggle button renders hidden count badge (3), does NOT register an empty main panel,
  // and intercepts capture clicks on its host `<button>` (including if DSH recreates the `<button>` node).
  assert.equal(slots.has('main:oneagents-a2a-sidebar-toggle'), false, 'must not register an empty main panel for the toggle button');
  const SidebarToggleComp = slots.get('sidebar.panellist:oneagents-a2a-sidebar-toggle').component;
  let sidebarTree = hooks.render(SidebarToggleComp, { size: 18 }, 'sidebar');
  assert.equal(sidebarTree.props['data-a2a-sidebar-state'], 'hidden');
  assert.equal(textOf(findNodes(sidebarTree, n => n.props?.['data-a2a-hidden-badge'] !== undefined)[0]), '3');

  // Simulate mounting inside a real DSH sidebar `<button>` via ref callback -> capture click toggles without switching panel.
  const makeFakeButton = () => {
    const attrs = new Map();
    const captureListeners = new Set();
    return {
      attrs,
      captureListeners,
      setAttribute: (k, v) => attrs.set(k, v),
      addEventListener: (type, fn, capture) => { if (type === 'click' && capture) captureListeners.add(fn); },
      removeEventListener: (type, fn, capture) => { if (type === 'click' && capture) captureListeners.delete(fn); },
      fireClick() {
        let stopped = false;
        let prevented = false;
        const ev = {
          preventDefault() { prevented = true; },
          stopPropagation() { stopped = true; },
          stopImmediatePropagation() { stopped = true; },
        };
        for (const fn of [...captureListeners]) fn(ev);
        return { stopped, prevented };
      },
    };
  };
  const btn1 = makeFakeButton();
  sidebarTree.props.ref({ closest: sel => (sel === 'button' ? btn1 : null) });
  assert.equal(btn1.attrs.get('aria-pressed'), 'true');
  const clickRes = btn1.fireClick();
  assert.equal(clickRes.stopped, true);
  assert.equal(clickRes.prevented, true);
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined);
  assert.equal(selectedPanels.length, 0, 'toggling sidebar button must not switch main panel');

  // If DSH recreates the `<button>` DOM node, ref callback detaches old listener and attaches to the new button.
  sidebarTree = hooks.render(SidebarToggleComp, { size: 18 }, 'sidebar');
  assert.equal(sidebarTree.props['data-a2a-sidebar-state'], 'shown');
  assert.equal(findNodes(sidebarTree, n => n.props?.['data-a2a-shown-dot'] === 'true').length, 1);
  const btn2 = makeFakeButton();
  sidebarTree.props.ref({ closest: sel => (sel === 'button' ? btn2 : null) });
  assert.equal(btn1.captureListeners.size, 0, 'old button listener is detached');
  assert.equal(btn2.captureListeners.size, 1, 'new button listener is attached');
  btn2.fireClick();
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');
  sidebarTree.props.ref(null);
  assert.equal(btn2.captureListeners.size, 0, 'ref(null) detaches button listener cleanly');

  // 3. Parent conversation header dropdown lists 3 tasks (1 remote + 2 local from :3466) and jumps directly on local click.
  const HeaderComp = slots.get('conversation.session.header.actions:oneagents-a2a-tasks').component;
  let tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  const trigger = findNodes(tree, n => n.props?.['data-a2a-tasks-trigger'] !== undefined)[0];
  assert.ok(trigger, 'parent session renders A2A trigger button');
  assert.equal(findNodes(trigger, n => n.props?.['data-a2a-indicator'] === 'pending').length, 1);

  trigger.props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  const rows = findNodes(tree, n => n.props?.['data-a2a-task-row'] !== undefined);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].props['data-a2a-task-row'], 'job-remote-1');
  assert.equal(rows[0].props['data-a2a-locality'], 'remote');
  assert.equal(rows[1].props['data-a2a-task-row'], 'job-local-1');
  assert.equal(rows[1].props['data-a2a-locality'], 'local', ':3466 task present in byId is classified as local');

  await rows[1].props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1']);

  await rows[0].props.onClick();
  assert.deepEqual(selectedPanels, ['oneagents-a2a-workbench']);

  // Verify S9: if layout.selectPanel throws, falls back to inline notice without unhandled error.
  failSelectPanel = true;
  trigger.props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  const rowsAgain = findNodes(tree, n => n.props?.['data-a2a-task-row'] !== undefined);
  await rowsAgain[0].props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  assert.equal(findNodes(tree, n => n.props?.role === 'status').length, 1, 'layout.selectPanel throw falls back to status notice');
  failSelectPanel = false;

  // On a child session while lineage slot is mounted, right-side header action returns null (no duplicate back button).
  tree = hooks.render(HeaderComp, { sessionId: 'child-local-1' }, 'header');
  assert.equal(tree, null);

  // 4. Native header breadcrumb (`conversation.session.header.lineage`) driven by faithful
  // DSH 0.2.2-rc.5 `ConversationSession.tsx` (`deriveAncestry` + crumb loop) simulation:
  // - Walks `summary.parentId` while `summary.origin === 'subagent'` and parent exists in `byId`.
  // - Non-subagent ancestor (normal parent) is rendered by DSH as a plain crumb WITHOUT calling lineage.
  // - Subagent ancestor is rendered via lineage WITH `openTitle`; last crumb is rendered via lineage WITHOUT `openTitle`.
  const LineageComp = lineageReg.component;
  const simulateDshBreadcrumbs = (targetSessionId, renderKey) => {
    const state = sessionList.getSnapshot();
    const ancestry = [];
    const seen = new Set();
    let cur = targetSessionId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const summary = state.byId[cur];
      if (!summary) break;
      ancestry.unshift(summary);
      if (summary.origin === 'subagent' && summary.parentId && state.byId[summary.parentId]) {
        cur = summary.parentId;
      } else {
        break;
      }
    }
    const labels = [];
    const trees = [];
    for (let i = 0; i < ancestry.length; i += 1) {
      const seg = ancestry[i];
      const isLast = i === ancestry.length - 1;
      const displayTitle = seg.displayTitle || seg.title || seg.id;
      if (!isLast && seg.origin !== 'subagent') {
        // Real DSH renders normal parent as plain host `<button className={css.crumb}>` (never calls lineage slot).
        labels.push(displayTitle);
        continue;
      }
      const rendered = hooks.render(LineageComp, {
        lineageSessionId: seg.id,
        displayTitle,
        ...(isLast ? {} : { openTitle: () => openedSessions.push(seg.id) }),
        useSession: sel => sel({ subagent: null }),
      }, `${renderKey}:${seg.id}`);
      trees.push(rendered);
      for (const p of findNodes(rendered, n => n.props?.['data-a2a-breadcrumb-parent'] !== undefined)) {
        labels.push(textOf(p));
      }
      const sw = findNodes(rendered, n => n.props?.['data-a2a-breadcrumb-switcher'] !== undefined)[0];
      if (sw) labels.push(textOf(sw));
    }
    return { ancestry: ancestry.map(a => a.id), labels, trees };
  };

  // 4a. Non-A2A / native subagent delegates straight to DSH's native SubagentHeaderLineage.
  const nativeTree = hooks.render(LineageComp, {
    lineageSessionId: 'native-only-1',
    displayTitle: 'Native Agent',
    useSession: sel => sel({ subagent: { address: { parentSessionId: 'p', childSessionId: 'native-only-1', mode: 'one-shot' } } }),
  }, 'lineage-native');
  assert.equal(findNodes(nativeTree, n => n.props?.['data-native-lineage'] === 'native-only-1').length, 1);
  assert.deepEqual(nativeLineageCalls, ['native-only-1']);

  // 4b. Hiding ON + 1st-level A2A child: DSH renders normal parent `Main Coordinator` natively,
  // so plugin MUST NOT duplicate it -> exact crumb sequence is `['Main Coordinator', 'Implement Feature']`.
  const hiddenFirstLevel = simulateDshBreadcrumbs('child-local-1', 'hidden-l1');
  assert.deepEqual(hiddenFirstLevel.ancestry, ['parent-1', 'child-local-1']);
  assert.deepEqual(hiddenFirstLevel.labels, ['Main Coordinator', 'Implement Feature'], 'parent must appear exactly once, never duplicated');
  // Nested child count pill appears beside breadcrumb because child-local-1 dispatched grandchild-1.
  assert.equal(findNodes(hiddenFirstLevel.trees[0], n => n.props?.['data-a2a-tasks-trigger'] !== undefined).length, 1);

  // Clicking breadcrumb switcher opens sibling dropdown with current marked `aria-current="page"`, clicking sibling jumps!
  const switcher = findNodes(hiddenFirstLevel.trees[0], n => n.props?.['data-a2a-breadcrumb-switcher'] === 'child-local-1')[0];
  assert.ok(switcher, 'breadcrumb renders sibling switcher');
  switcher.props.onClick();
  const afterOpen = simulateDshBreadcrumbs('child-local-1', 'hidden-l1');
  const siblingRows = findNodes(afterOpen.trees[0], n => n.props?.['data-a2a-task-row'] !== undefined);
  assert.equal(siblingRows.length, 3, 'sibling switcher lists all sibling A2A tasks under parent-1');
  const currentRow = siblingRows.find(r => r.props['data-a2a-task-row'] === 'job-local-1');
  assert.equal(currentRow.props['aria-current'], 'page');
  const siblingLocal = siblingRows.find(r => r.props['data-a2a-task-row'] === 'job-local-2');
  await siblingLocal.props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1', 'child-local-2']);

  // 4c. Hiding ON + 2nd-level nested A2A child (`grandchild-1 -> child-local-1 -> parent-1`):
  // Exact crumb sequence is `['Main Coordinator', 'Implement Feature', 'Nested Helper']` with zero duplicates.
  const hiddenNested = simulateDshBreadcrumbs('grandchild-1', 'hidden-l2');
  assert.deepEqual(hiddenNested.ancestry, ['parent-1', 'child-local-1', 'grandchild-1']);
  assert.deepEqual(hiddenNested.labels, ['Main Coordinator', 'Implement Feature', 'Nested Helper']);

  // 4d. Hiding OFF + 1st-level A2A child: DSH's `deriveAncestry` does NOT walk non-subagent `child-local-1`,
  // so plugin renders the clickable `Main Coordinator` parent crumb itself -> still `['Main Coordinator', 'Implement Feature']`!
  await commands.get('a2a-sessions').ui.onSelect({ id: 'show' });
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined);
  const shownFirstLevel = simulateDshBreadcrumbs('child-local-1', 'shown-l1');
  assert.deepEqual(shownFirstLevel.ancestry, ['child-local-1']);
  assert.deepEqual(shownFirstLevel.labels, ['Main Coordinator', 'Implement Feature']);
  const parentLink = findNodes(shownFirstLevel.trees[0], n => n.props?.['data-a2a-breadcrumb-parent'] === 'parent-1')[0];
  assert.ok(parentLink, 'clickable parent crumb renders when hiding is off');
  parentLink.props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1', 'child-local-2', 'parent-1']);

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'), false);
  assert.equal(slots.has('conversation.session.header.lineage:oneagents-a2a-lineage'), false);
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-sidebar-toggle'), false);
  assert.equal(commands.has('a2a-sessions'), false);
  assert.strictEqual(sessionList.getSnapshot(), rawListSnapshot);
});
