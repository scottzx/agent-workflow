import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createA2ASidebarVisibility, HIDE_A2A_STORAGE_KEY } from '../src/a2a-sidebar-visibility.js';
import {
  classifyTaskStatus,
  collectReachableOriginTasks,
  mapTaskToPanelStatus,
  orderOriginTasks,
  resolveAncestorChain,
} from '../src/a2a-subagent-model.js';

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
    if (node.__portal) {
      return { ...node, node: expand(node.node, `${path}#portal`, usedKeys) };
    }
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
  if (node.__portal) {
    if (predicate(node)) out.push(node);
    return findNodes(node.node, predicate, out);
  }
  if (predicate(node)) out.push(node);
  if (node.children !== undefined) findNodes(node.children, predicate, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.__portal) return textOf(node.node);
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

/**
 * Faithful mirror of DSH 0.2.2-rc.5 `createSnapshotStore`:
 * - `set(next)` replaces state directly (`i.setState(o, true)`).
 * - `update(recipe)` runs immer `produce(state, draft => { recipe(draft) })`, deliberately
 *   DISCARDING any return value from `recipe` and only emitting when `draft` was mutated in place.
 */
function createDshSnapshotStore(initial, { includeSet = true } = {}) {
  let state = initial;
  const listeners = new Set();
  const emit = () => { for (const fn of [...listeners]) fn(); };
  const store = {
    _listeners: listeners,
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    update: recipe => {
      const prevJson = JSON.stringify(state);
      const draft = structuredClone(state);
      // Mirror real DSH `l => { o(l) }`: ignore any value returned by `recipe`!
      recipe(draft);
      if (JSON.stringify(draft) === prevJson) return;
      state = draft;
      emit();
    },
  };
  if (includeSet) {
    store.set = next => {
      if (Object.is(state, next)) return;
      state = next;
      emit();
    };
  }
  return store;
}

/** Minimal DOM tree factory for testing `installViewOptionsToggle` + `MutationObserver` in node:test. */
function createFakeDom() {
  const observers = [];
  const dispatchedDocEvents = [];
  const makeEl = tag => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      innerHTML: '',
      parentNode: null,
      get parentElement() { return this.parentNode; },
      get ownerDocument() { return doc; },
      children: [],
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === doc.body) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) {
        if (k === 'class') return this.className || attrs.get('class') || null;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      cloneNode(deep = false) {
        const copy = makeEl(this.tagName);
        copy.className = this.className;
        copy.textContent = this.textContent;
        copy.innerHTML = this.innerHTML;
        for (const [k, v] of attrs.entries()) copy.setAttribute(k, v);
        if (deep) {
          for (const child of this.children) {
            const childCopy = child.cloneNode(true);
            childCopy.parentNode = copy;
            copy.children.push(childCopy);
          }
        }
        return copy;
      },
      append(...nodes) {
        for (const child of nodes) {
          if (!child || typeof child !== 'object') continue;
          child.parentNode = this;
          this.children.push(child);
        }
        if (this === doc.body) {
          for (const obs of observers) {
            obs.callback([{ addedNodes: nodes }]);
          }
        }
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, set = new Set());
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      click() {
        let stopped = false;
        const ev = {
          preventDefault() {},
          stopPropagation() { stopped = true; },
        };
        for (const fn of [...(listeners.get('click') ?? [])]) fn(ev);
        return { stopped };
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c.contains?.(target));
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const out = [];
        const match = node => {
          if (sel === '[role="menu"]') return node.getAttribute('role') === 'menu';
          const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
          if (attrEq) return node.getAttribute(attrEq[1]) === attrEq[2];
          const attrHas = /^\[([^=\]]+)\]$/.exec(sel);
          if (attrHas) return node.getAttribute(attrHas[1]) !== null;
          if (sel.startsWith('.')) return String(node.className ?? '').split(/\s+/).includes(sel.slice(1));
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
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: ev => { dispatchedDocEvents.push(ev); return true; },
  };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; this.options = null; }
    observe(_target, opts) { this.options = opts; observers.push(this); }
    disconnect() {
      const idx = observers.indexOf(this);
      if (idx >= 0) observers.splice(idx, 1);
    }
  }
  return { document: doc, MutationObserver: FakeMutationObserver, makeEl, observers, dispatchedDocEvents };
}

test('direct store sync wakes pre-existing WorkspaceBrowser subscriber, reads the task list in ONE origin-scoped page, re-applies across server refreshes, and restores cleanly on toggle/dispose', async () => {
  const initialSnapshot = {
    ids: ['parent-1', 'a2a-3466-1', 'a2a-older-205', 'native-sub-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main Session', blank: false, running: false, updatedAt: 10 },
      'a2a-3466-1': { id: 'a2a-3466-1', title: 'Recent 3466 A2A', blank: false, running: false, updatedAt: 25 },
      'a2a-older-205': { id: 'a2a-older-205', title: 'Older Page-2 A2A', blank: false, running: false, updatedAt: 5 },
      'native-sub-1': { id: 'native-sub-1', title: 'Native Sub', blank: false, running: false, origin: 'subagent', parentId: 'parent-1', updatedAt: 15 },
    },
  };
  const store = createDshSnapshotStore(initialSnapshot);

  // Simulate `dsh-client-ui-workspace` subscribing BEFORE our plugin even runs `apply(ctx)`!
  const workspaceObservedOrigins = [];
  const origUnsubWorkspace = store.subscribe(() => {
    workspaceObservedOrigins.push(store.getSnapshot().byId['a2a-3466-1']?.origin);
  });

  const page1Items = Array.from({ length: 200 }, (_, i) => ({
    jobId: `job-p1-${i}`,
    title: `Task ${i}`,
    originSessionId: 'parent-1',
    backendSessionId: i === 0 ? 'a2a-3466-1' : i === 1 ? 'a2a-older-205' : `other-session-${i}`,
    executionStatus: 'completed',
    displayStatus: 'completed',
    updatedAt: `2026-12-02T01:${String(i % 60).padStart(2, '0')}:00Z`,
  }));

  const requested = [];
  const storage = fakeStorage();
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: store, active: { getSnapshot: () => 'parent-1' } } },
    {
      storage,
      pollMs: 0,
      fetchImpl: async url => {
        const u = String(url);
        requested.push(u);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }) };
        }
        if (u === '/workbench/ui/api/tasks?originSessionId=parent-1&includeDescendants=1&filter=all&limit=200') {
          return { ok: true, status: 200, json: async () => ({ items: page1Items, total: page1Items.length }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    },
  );

  visibility.start();
  await flush();
  await flush();
  await flush();

  // The task list is read in ONE origin-scoped page: the old walk asked for every page of the
  // GLOBAL list (4 pages, ~4.4 MB), which is what kept the A2A panel empty for minutes.
  assert.deepEqual(
    requested.filter(url => url.includes('/tasks?')),
    ['/workbench/ui/api/tasks?originSessionId=parent-1&includeDescendants=1&filter=all&limit=200'],
    'exactly one origin-scoped task page is read',
  );

  // Pre-existing WorkspaceBrowser subscriber was woken synchronously and sees the A2A sessions hidden!
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].origin, 'subagent');
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].parentId, 'parent-1');
  assert.equal(store.getSnapshot().byId['a2a-older-205'].origin, 'subagent', 'the second A2A session of the same origin is hidden too');
  assert.equal(store.getSnapshot().byId['parent-1'].origin, undefined);
  assert.equal(store.getSnapshot().byId['native-sub-1'].origin, 'subagent');
  assert.equal(initialSnapshot.byId['a2a-3466-1'].origin, undefined, 'initial snapshot object is never mutated in place');
  assert.equal(visibility.getSnapshot().hiddenCount, 2, 'counts only our 2 hidden A2A sessions, not native-sub-1');
  assert.equal(workspaceObservedOrigins.at(-1), 'subagent', 'pre-existing WorkspaceBrowser listener received hidden update');

  // Simulate DSH server `projectList()` replacing the list snapshot with updated title & ordinary origin -> re-projects automatically.
  store.set({
    ids: initialSnapshot.ids,
    byId: {
      ...initialSnapshot.byId,
      'a2a-3466-1': { id: 'a2a-3466-1', title: 'Updated Server Title', blank: false, running: false, updatedAt: 30 },
    },
  });
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].origin, 'subagent', 're-applied after server list refresh');
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].title, 'Updated Server Title', 'preserves fresh server title');

  // Toggle hiding OFF -> restores exact original fields (leaving native-sub-1 untouched) and wakes WorkspaceBrowser!
  visibility.toggle();
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'false');
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].origin, undefined);
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].parentId, undefined);
  assert.equal(store.getSnapshot().byId['a2a-older-205'].origin, undefined);
  assert.equal(store.getSnapshot().byId['native-sub-1'].origin, 'subagent', 'native subagent stays untouched');
  assert.equal(visibility.getSnapshot().hiddenCount, 0);
  assert.equal(workspaceObservedOrigins.at(-1), undefined);

  // Toggle back ON, then dispose() -> restores everything and leaks zero store listeners.
  visibility.setEnabled(true);
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].origin, 'subagent');
  visibility.dispose();
  assert.equal(store.getSnapshot().byId['a2a-3466-1'].origin, undefined, 'dispose restores original ordinary origin');
  assert.equal(store._listeners.size, 1, 'only pre-existing workspace listener remains after dispose');
  origUnsubWorkspace();
});

test('immer-only update store (no .set, discards recipe return value) still projects and restores via draft mutation', async () => {
  const store = createDshSnapshotStore({
    ids: ['parent-1', 'a2a-immer-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main', blank: false, running: false, updatedAt: 10 },
      'a2a-immer-1': { id: 'a2a-immer-1', title: 'Immer Child', blank: false, running: false, updatedAt: 20 },
    },
  }, { includeSet: false });

  let woke = 0;
  const unsub = store.subscribe(() => { woke += 1; });
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: store } },
    {
      storage: fakeStorage(),
      pollMs: 0,
      fetchImpl: async url => {
        if (String(url) === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: [{ jobId: 'j-1', originSessionId: 'parent-1', backendSessionId: 'a2a-immer-1', executionStatus: 'completed', displayStatus: 'completed', updatedAt: '2026-12-02T01:00:00Z' }] }),
        };
      },
    },
  );
  visibility.start();
  await flush();
  await flush();

  assert.equal(store.getSnapshot().byId['a2a-immer-1'].origin, 'subagent', 'mutating immer draft in place works when recipe return value is discarded');
  assert.equal(store.getSnapshot().byId['a2a-immer-1'].parentId, 'parent-1');
  assert.ok(woke >= 1);

  visibility.toggle();
  assert.equal(store.getSnapshot().byId['a2a-immer-1'].origin, undefined);
  assert.equal(store.getSnapshot().byId['a2a-immer-1'].parentId, undefined);
  visibility.dispose();
  unsub();
});

test('fallback wrapper mode (store without update/set) projects snapshot, restores inherited prototype methods via delete, and cleans up HMR subscriptions', async () => {
  const rawSnapshot = {
    ids: ['parent-1', 'a2a-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main', blank: false, running: false, updatedAt: 10 },
      'a2a-1': { id: 'a2a-1', title: 'A2A Child', blank: false, running: true, updatedAt: 20 },
    },
  };
  const origListeners = new Set();
  class ProtoList {
    getSnapshot() { return rawSnapshot; }
    subscribe(fn) {
      origListeners.add(fn);
      return () => { origListeners.delete(fn); };
    }
  }
  const list = new ProtoList();
  const visibility = createA2ASidebarVisibility(
    { sessions: { list } },
    {
      storage: fakeStorage(),
      pollMs: 0,
      fetchImpl: async url => {
        if (String(url) === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: true, sessionIds: ['a2a-1'], runningSessionIds: ['a2a-1'] }) };
        }
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      },
    },
  );
  list.subscribe(() => {});
  visibility.start();
  await flush();
  await flush();

  const snap1 = list.getSnapshot();
  const snap2 = list.getSnapshot();
  assert.strictEqual(snap1, snap2, 'derived snapshot keeps referential stability');
  assert.equal(snap1.byId['a2a-1'].origin, 'subagent');

  visibility.dispose();
  assert.equal(origListeners.size, 0, 'all wrapped listeners unsubscribed');
  assert.equal(Object.prototype.hasOwnProperty.call(list, 'getSnapshot'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(list, 'subscribe'), false);
  assert.strictEqual(list.getSnapshot(), rawSnapshot);
});

test('a2a sidebar visibility never aborts a slow round, skips an overlapping refresh, keeps the newer rows and preserves noted parents across polls', async () => {
  let resolveFirst;
  let call = 0;
  const store = createDshSnapshotStore({ ids: ['s-old', 's-new'], byId: { 's-old': { id: 's-old' }, 's-new': { id: 's-new' } } });
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: store } },
    {
      storage: fakeStorage(),
      pollMs: 0,
      fetchImpl: async url => {
        if (String(url) === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        if (String(url).startsWith('/workbench/ui/api/logical-sessions')) {
          return { ok: false, status: 404, json: async () => ({}) };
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
  await visibility.refresh();
  assert.equal(call, 1, 'a refresh that arrives while a round is running does not start a second read');

  // The slow round is never aborted. Its rows are dropped as superseded, and the requested read
  // runs right after it — the panel never waits for a result that was thrown away.
  resolveFirst({
    ok: true,
    status: 200,
    json: async () => ({ items: [{ jobId: 'j-old', originSessionId: 'p1', backendSessionId: 's-old', executionStatus: 'working', displayStatus: 'working', updatedAt: '2026-12-02T01:00:00Z' }] }),
  });
  await flush();
  await flush();
  await flush();
  assert.equal(visibility.getSnapshot().tasks.map(t => t.jobId).join(','), 'j-new',
    'the slow round lands and the requested round supersedes it');
  assert.equal(visibility.getSnapshot().loading, false);

  visibility.noteLocalSession('s-old', 'discovered-parent');
  assert.equal(visibility.getSnapshot().parentBySessionId.get('s-old'), 'discovered-parent');
  await visibility.refresh();
  assert.equal(visibility.getSnapshot().parentBySessionId.get('s-old'), 'discovered-parent');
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

test('unified client portals fixed dropdown to document.body, injects A2A toggle into View Options menu (not sidebar rail), and mounts native header breadcrumb', async () => {
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();
  const slots = new Map();
  const commands = new Map();
  const openedSessions = [];
  const selectedPanels = [];
  let failSelectPanel = false;
  const cleanups = [];
  const storage = fakeStorage();
  const nativeLineageCalls = [];
  const sessionList = createDshSnapshotStore({
    ids: ['parent-1', 'child-local-1', 'child-local-2', 'grandchild-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main Coordinator', blank: false, running: false, updatedAt: 10 },
      'child-local-1': { id: 'child-local-1', title: 'Implement Feature', blank: false, running: true, updatedAt: 20 },
      'child-local-2': { id: 'child-local-2', title: 'Write Tests', blank: false, running: false, updatedAt: 22 },
      'grandchild-1': { id: 'grandchild-1', title: 'Nested Helper', blank: false, running: false, updatedAt: 25 },
    },
  });

  const bundle = readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    localStorage: storage,
    MutationObserver: fakeDom.MutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:53928' },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(id => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props, children }),
                ...hooks.hooks,
              };
            }
            if (id === 'react-dom') {
              return {
                createPortal: (node, container) => ({ __portal: true, container, node }),
              };
            }
            throw new Error(`unexpected module ${id}`);
          });
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: fakeDom.document,
    fetch: async url => {
      const path = String(url);
      if (path === '/workbench/ui/api/session') {
        return { status: 200, ok: true, json: async () => ({ authenticated: true }) };
      }
      if (path === '/workbench/ui/api/dsh/sessions') {
        return { status: 200, ok: true, json: async () => ({ available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] }) };
      }
      if (path.startsWith('/workbench/ui/api/tasks?')) {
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
                attemptCount: 2,
                currentAttemptOperation: 'continue',
                currentAttemptStartedAt: '2099-01-01T00:00:00Z',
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
    remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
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

  // 1. Left sidebar hides all 3 local A2A sessions via direct store sync and does NOT mount a left-rail toggle button.
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].parentId, 'parent-1');
  assert.equal(sessionList.getSnapshot().byId['child-local-2'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['grandchild-1'].origin, 'subagent');
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-sidebar-toggle'), false, 'toggle moved into View Options menu, not left sidebar rail');
  assert.ok(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'));
  assert.ok(slots.has('conversation.session.header.lineage:oneagents-a2a-lineage'));
  assert.ok(commands.has('a2a-sessions'));

  // 2. Simulate DSH 0.2.2-rc.5 opening its portaled "View options" (视图选项) menu ->
  // plugin mounts inside `.viewport`, inherits exact native CSS module classes + check SVG,
  // and dispatches Escape on selection to dismiss DSH's `<Menu>`.
  assert.equal(fakeDom.observers.length, 1);
  assert.equal(fakeDom.observers[0].options.childList, true, 'observes direct document.body childList');
  assert.equal(fakeDom.observers[0].options.subtree, undefined, 'does not observe full-app subtree');

  const voMenu = fakeDom.makeEl('div');
  voMenu.setAttribute('role', 'menu');
  voMenu.setAttribute('class', '_surface_1w4el_1 _list_70kcw_7 Kjh-qa_viewOptionsMenu _denseList_70kcw_209 _portal_70kcw_43');
  const material = fakeDom.makeEl('div');
  material.setAttribute('aria-hidden', 'true');
  material.setAttribute('class', '_material_1w4el_21');
  const viewport = fakeDom.makeEl('div');
  viewport.setAttribute('role', 'presentation');
  viewport.setAttribute('class', '_viewport_70kcw_19');

  const nativeLabel = fakeDom.makeEl('div');
  nativeLabel.setAttribute('role', 'presentation');
  nativeLabel.setAttribute('class', '_label_70kcw_214');
  nativeLabel.textContent = '分组方式';

  const makeNativeRow = (text, selected) => {
    const wrap = fakeDom.makeEl('div');
    wrap.setAttribute('class', '_itemWrap_70kcw_173');
    const btn = fakeDom.makeEl('button');
    btn.setAttribute('role', 'menuitem');
    btn.setAttribute('class', selected ? '_item_70kcw_173 _selected_70kcw_308' : '_item_70kcw_173');
    const icon = fakeDom.makeEl('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('class', '_itemIcon_70kcw_233');
    const labelSpan = fakeDom.makeEl('span');
    labelSpan.setAttribute('class', '_itemLabel_70kcw_276');
    labelSpan.textContent = text;
    btn.append(icon, labelSpan);
    if (selected) {
      const checkSvg = fakeDom.makeEl('svg');
      checkSvg.setAttribute('class', '_check_70kcw_265');
      checkSvg.innerHTML = '<path d="M5 13l4 4L19 7"/>';
      btn.append(checkSvg);
    }
    wrap.append(btn);
    return wrap;
  };
  const nativeSep = fakeDom.makeEl('div');
  nativeSep.setAttribute('role', 'separator');
  nativeSep.setAttribute('class', '_separator_70kcw_157');

  viewport.append(nativeLabel, makeNativeRow('按工作区', true), makeNativeRow('平铺列表', false), nativeSep);
  voMenu.append(material, viewport);
  fakeDom.document.body.append(voMenu);

  const injected = viewport.querySelector('[data-oneagents-a2a-view-options]');
  assert.ok(injected, 'A2A hide/show section is mounted inside DSH .viewport container');
  assert.strictEqual(injected.parentNode, viewport, 'mounts as child of .viewport rather than outer menuEl');
  const injectedSep = injected.querySelector('[role="separator"]');
  const injectedLabel = injected.querySelector('[role="presentation"]');
  assert.equal(injectedSep.className, '_separator_70kcw_157', 'inherits DSH native separator class');
  assert.equal(injectedLabel.className, '_label_70kcw_214', 'inherits DSH native section label class');

  const voHideBtn = injected.querySelector('[data-a2a-vo-option="hide"]');
  const voShowBtn = injected.querySelector('[data-a2a-vo-option="show"]');
  assert.equal(voHideBtn.parentNode.className, '_itemWrap_70kcw_173', 'wraps button with DSH native itemWrap class');
  assert.equal(voHideBtn.className, '_item_70kcw_173', 'inherits pure DSH native item class (without selected modifier)');
  assert.equal(voHideBtn.children[0].className, '_itemIcon_70kcw_233', 'inherits DSH native itemIcon class');
  assert.equal(voHideBtn.children[1].className, '_itemLabel_70kcw_276', 'inherits DSH native itemLabel class');
  assert.equal(voHideBtn.getAttribute('aria-checked'), 'true');
  assert.equal(voShowBtn.getAttribute('aria-checked'), 'false');
  const initialHideCheck = voHideBtn.querySelector('[data-a2a-vo-check]');
  assert.ok(initialHideCheck, 'checked option renders cloned native check SVG');
  assert.equal(initialHideCheck.tagName, 'SVG');
  assert.equal(initialHideCheck.className, '_check_70kcw_265');
  assert.equal(voShowBtn.querySelector('[data-a2a-vo-check]'), null, 'unchecked option omits check node like native DSH items');

  // Click "show" inside View Options menu -> reveals A2A sessions, swaps check SVG, bubbles click, and dispatches Escape to close menu.
  fakeDom.dispatchedDocEvents.length = 0;
  const showClick = voShowBtn.click();
  assert.equal(showClick.stopped, false, 'click still bubbles to DSH <Menu> list handler');
  assert.equal(fakeDom.dispatchedDocEvents.length, 1, 'dispatches Escape keydown on document so DSH ViewOptionsMenu closes');
  assert.equal(fakeDom.dispatchedDocEvents[0].key, 'Escape');
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined);
  assert.equal(voHideBtn.getAttribute('aria-checked'), 'false');
  assert.equal(voShowBtn.getAttribute('aria-checked'), 'true');
  assert.equal(voHideBtn.querySelector('[data-a2a-vo-check]'), null);
  assert.equal(voShowBtn.querySelector('[data-a2a-vo-check]')?.className, '_check_70kcw_265');

  // Click "hide" inside View Options menu -> hides them again and dispatches Escape!
  const hideClick = voHideBtn.click();
  assert.equal(hideClick.stopped, false);
  assert.equal(fakeDom.dispatchedDocEvents.length, 2);
  assert.equal(fakeDom.dispatchedDocEvents[1].key, 'Escape');
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');
  assert.equal(voHideBtn.getAttribute('aria-checked'), 'true');
  assert.equal(voHideBtn.querySelector('[data-a2a-vo-check]')?.className, '_check_70kcw_265');
  assert.equal(voShowBtn.querySelector('[data-a2a-vo-check]'), null);

  // Fallback check: bare ViewOptionsMenu without native sibling nodes still renders with DSH-token `.oacp-a2a-vo-*` classes.
  const bareMenu = fakeDom.makeEl('div');
  bareMenu.setAttribute('role', 'menu');
  bareMenu.setAttribute('class', 'Kjh-qa_viewOptionsMenu');
  fakeDom.document.body.append(bareMenu);
  const bareInjected = bareMenu.querySelector('[data-oneagents-a2a-view-options]');
  assert.ok(bareInjected);
  assert.equal(bareInjected.querySelector('[data-a2a-vo-option="hide"]').className, 'oacp-a2a-vo-item');
  assert.equal(bareInjected.querySelector('[data-a2a-vo-option="hide"]').querySelector('[data-a2a-vo-check]')?.className, 'oacp-a2a-vo-item-check');
  bareMenu.remove();

  // 3. Parent conversation header dropdown portals into document.body with fixed viewport coordinates (no header clipping!).
  const HeaderComp = slots.get('conversation.session.header.actions:oneagents-a2a-tasks').component;
  let tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  const trigger = findNodes(tree, n => n.props?.['data-a2a-tasks-trigger'] !== undefined)[0];
  assert.ok(trigger);
  const triggerLabel = findNodes(trigger, n => n.props?.className === 'oacp-a2a-label')[0];
  assert.equal(textOf(triggerLabel), 'triggerLabel', 'header chip keeps the words for the accessible name only');
  assert.ok(findNodes(trigger, n => n.props?.className === 'oacp-a2a-count').length === 1, 'header chip shows the count');
  trigger.props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');

  const portals = findNodes(tree, n => n.__portal === true);
  assert.equal(portals.length, 1, 'dropdown menu renders via createPortal into document.body');
  assert.strictEqual(portals[0].container, fakeDom.document.body);
  const menuEl = findNodes(tree, n => n.props?.['data-a2a-tasks-menu'] !== undefined)[0];
  assert.ok(menuEl.props.style?.top && menuEl.props.style?.left, 'portaled fixed menu carries viewport top/left coordinates');

  const rows = findNodes(tree, n => n.props?.['data-a2a-task-row'] !== undefined);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].props['data-a2a-locality'], 'remote');
  assert.equal(rows[1].props['data-a2a-locality'], 'local');
  const continuedRow = rows.find(row => row.props['data-a2a-task-row'] === 'job-local-1');
  assert.ok(continuedRow, 'continued task keeps its original header row');
  assert.ok(textOf(continuedRow).includes('roundBadge'), 'header row renders the compact continuation round badge');
  assert.ok(textOf(continuedRow).includes('justNow'),
    'header row active time prefers the continue attempt start over updatedAt (future fixture → justNow)');

  await rows[1].props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1']);
  await rows[0].props.onClick();
  assert.deepEqual(selectedPanels, ['oneagents-a2a-workbench']);

  failSelectPanel = true;
  trigger.props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  await findNodes(tree, n => n.props?.['data-a2a-task-row'] !== undefined)[0].props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header');
  assert.equal(findNodes(tree, n => n.props?.role === 'status').length, 1);
  failSelectPanel = false;

  // 4. Native header breadcrumb (`conversation.session.header.lineage`) faithful DSH simulation.
  const LineageComp = slots.get('conversation.session.header.lineage:oneagents-a2a-lineage').component;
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

  const nativeTree = hooks.render(LineageComp, {
    lineageSessionId: 'native-only-1',
    displayTitle: 'Native Agent',
    useSession: sel => sel({ subagent: { address: { parentSessionId: 'p', childSessionId: 'native-only-1', mode: 'one-shot' } } }),
  }, 'lineage-native');
  assert.equal(findNodes(nativeTree, n => n.props?.['data-native-lineage'] === 'native-only-1').length, 1);
  assert.deepEqual(nativeLineageCalls, ['native-only-1']);

  const hiddenL1 = simulateDshBreadcrumbs('child-local-1', 'hidden-l1');
  assert.deepEqual(hiddenL1.labels, ['Main Coordinator', 'Implement Feature']);
  const hiddenL2 = simulateDshBreadcrumbs('grandchild-1', 'hidden-l2');
  assert.deepEqual(hiddenL2.labels, ['Main Coordinator', 'Implement Feature', 'Nested Helper']);

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(voMenu.querySelector('[data-oneagents-a2a-view-options]'), null, 'View Options section removed on dispose');
  assert.equal(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'), false);
  assert.equal(slots.has('conversation.session.header.lineage:oneagents-a2a-lineage'), false);
  assert.equal(commands.has('a2a-sessions'), false);
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined, 'dispose restores ordinary session origin');
});

test('hidden SuperAgent root session preserves clickable level-1 breadcrumb and standalone root header title', async () => {
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();
  const slots = new Map();
  const openedSessions = [];
  const cleanups = [];
  const storage = fakeStorage();
  const nativeLineageCalls = [];
  const sessionList = createDshSnapshotStore({
    ids: ['sa-parent-1', 'child-sa-1', 'user-root-1', 'native-only-1'],
    byId: {
      'sa-parent-1': { id: 'sa-parent-1', displayTitle: '漫剧导演', title: '漫剧导演', agentPreset: 'oneagents-acp-grok-build', blank: false, running: false, updatedAt: 30 },
      'child-sa-1': { id: 'child-sa-1', displayTitle: '45s lookdev rework', title: '45s lookdev rework', agentPreset: 'oneagents-acp-grok-build', blank: false, running: true, updatedAt: 31 },
      'user-root-1': { id: 'user-root-1', displayTitle: 'Ordinary Chat', title: 'Ordinary Chat', agentPreset: 'standard', blank: false, running: false, updatedAt: 20 },
      'native-only-1': { id: 'native-only-1', displayTitle: 'Native Agent', title: 'Native Agent', origin: 'subagent', parentId: 'user-root-1', blank: false, running: false, updatedAt: 21 },
    },
  });

  const bundle = readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    localStorage: storage,
    MutationObserver: fakeDom.MutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:53928' },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(id => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props, children }),
                ...hooks.hooks,
              };
            }
            if (id === 'react-dom') {
              return {
                createPortal: (node, container) => ({ __portal: true, container, node }),
              };
            }
            throw new Error(`unexpected module ${id}`);
          });
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: fakeDom.document,
    fetch: async url => {
      const path = String(url);
      if (path === '/workbench/ui/api/session') {
        return { status: 200, ok: true, json: async () => ({ authenticated: true }) };
      }
      if (path === '/workbench/ui/api/dsh/sessions') {
        return { status: 200, ok: true, json: async () => ({ available: true, sessionIds: ['child-sa-1'], runningSessionIds: [] }) };
      }
      if (path.startsWith('/workbench/ui/api/tasks?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            items: [
              {
                jobId: 'job-sa-child-1',
                title: '45s lookdev rework',
                originSessionId: 'sa-parent-1',
                executionStatus: 'working',
                displayStatus: 'working',
                updatedAt: '2027-01-02T01:27:32.254Z',
                backendTaskId: 'task-sa-child-1',
                backendSessionId: 'child-sa-1',
                execution: { kind: 'temporary', targetId: 'host:scott-mac-dsh', presetStatus: 'recorded' },
              },
            ],
            total: 1,
          }),
        };
      }
      if (path === '/workbench/ui/api/logical-sessions?resident=true&limit=200') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            sessions: [
              {
                logicalSessionId: 'session-root-sa-1',
                kind: 'resident',
                status: 'active',
                capabilities: { resident: true, roleKind: 'pm' },
                currentShell: { sessionId: 'sa-parent-1', host: 'dsh-superagent', boundAt: '2027-01-02T01:16:10.961Z' },
                shells: [{ sessionId: 'sa-parent-1', host: 'dsh-superagent', boundAt: '2027-01-02T01:16:10.961Z' }],
              },
            ],
            total: 1,
          }),
        };
      }
      if (path === '/workbench/ui/api/logical-sessions?kind=a2a&limit=200') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            sessions: [
              {
                logicalSessionId: 'a2a:job-sa-child-1',
                kind: 'a2a',
                status: 'active',
                a2a: { jobId: 'job-sa-child-1', originSessionId: 'sa-parent-1' },
                currentShell: { sessionId: 'child-sa-1', host: 'scott-mac-dsh', boundAt: '2027-01-02T01:27:32.254Z' },
                shells: [{ sessionId: 'child-sa-1', host: 'scott-mac-dsh', boundAt: '2027-01-02T01:27:32.254Z' }],
              },
            ],
            total: 1,
          }),
        };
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
    remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => () => {} },
    uiWorkspace: { openSession: id => openedSessions.push(id) },
    layout: { selectPanel: () => {} },
  };

  client.apply(ctx);
  await flush();
  await flush();

  // Confirm hideSuperAgent marked the resident root session as `origin: 'subagent'` without a parentId.
  assert.equal(sessionList.getSnapshot().byId['sa-parent-1'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['sa-parent-1'].parentId, undefined);
  assert.equal(sessionList.getSnapshot().byId['child-sa-1'].origin, 'subagent');
  assert.equal(sessionList.getSnapshot().byId['child-sa-1'].parentId, 'sa-parent-1');

  const LineageComp = slots.get('conversation.session.header.lineage:oneagents-a2a-lineage').component;

  // 1. Child of hidden SuperAgent root: faithful DSH deriveAncestry + ConversationSessionHeader simulation.
  const state = sessionList.getSnapshot();
  const ancestry = [];
  let cur = 'child-sa-1';
  const seen = new Set();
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
  assert.deepEqual(ancestry.map(a => a.id), ['sa-parent-1', 'child-sa-1']);
  const labels = [];
  for (let i = 0; i < ancestry.length; i += 1) {
    const seg = ancestry[i];
    const isLast = i === ancestry.length - 1;
    const displayTitle = seg.displayTitle || seg.title || seg.id;
    const rendered = hooks.render(LineageComp, {
      lineageSessionId: seg.id,
      displayTitle,
      ...(isLast ? {} : { openTitle: () => openedSessions.push(seg.id) }),
      useSession: sel => sel({ subagent: null }),
    }, `sa-crumb:${seg.id}`);
    if (!isLast) {
      const parentBtn = findNodes(rendered, n => n.props?.['data-a2a-breadcrumb-parent'] === seg.id)[0];
      assert.ok(parentBtn, 'level-1 hidden SuperAgent root renders a clickable breadcrumb button');
      assert.equal(textOf(parentBtn), '漫剧导演');
      parentBtn.props.onClick();
      labels.push(textOf(parentBtn));
    } else {
      const sw = findNodes(rendered, n => n.props?.['data-a2a-breadcrumb-switcher'] === seg.id)[0];
      assert.ok(sw);
      labels.push(textOf(sw));
    }
  }
  assert.deepEqual(labels, ['漫剧导演', '45s lookdev rework']);
  assert.deepEqual(openedSessions, ['sa-parent-1']);
  assert.equal(nativeLineageCalls.includes('sa-parent-1'), false, 'hidden SuperAgent root must not fall through to native null lineage');

  // 2. Directly opening the hidden SuperAgent root (openTitle undefined) renders its title span instead of blank.
  const rootSelfTree = hooks.render(LineageComp, {
    lineageSessionId: 'sa-parent-1',
    displayTitle: '漫剧导演',
    useSession: sel => sel({ subagent: null }),
  }, 'sa-root-self');
  const rootSpan = findNodes(rootSelfTree, n => n.props?.['data-a2a-breadcrumb-root'] === 'sa-parent-1')[0];
  assert.ok(rootSpan);
  assert.equal(textOf(rootSpan), '漫剧导演');
  assert.equal(nativeLineageCalls.includes('sa-parent-1'), false);

  // 3. Ordinary visible user root session (origin undefined) still delegates to native so DSH does not duplicate the title.
  const userRootTree = hooks.render(LineageComp, {
    lineageSessionId: 'user-root-1',
    displayTitle: 'Ordinary Chat',
    useSession: sel => sel({ subagent: null }),
  }, 'user-root');
  assert.equal(findNodes(userRootTree, n => n.props?.['data-a2a-breadcrumb-root'] !== undefined).length, 0);
  assert.equal(findNodes(userRootTree, n => n.props?.['data-native-lineage'] === 'user-root-1').length, 1);

  // 4. Real native subagent still delegates to native SubagentHeaderLineage even on a SuperAgent-shaped session.
  const nativeSubTree = hooks.render(LineageComp, {
    lineageSessionId: 'sa-parent-1',
    displayTitle: '漫剧导演',
    useSession: sel => sel({ subagent: { address: { parentSessionId: 'p', childSessionId: 'sa-parent-1', mode: 'one-shot' } } }),
  }, 'native-sub-override');
  assert.equal(findNodes(nativeSubTree, n => n.props?.['data-native-lineage'] === 'sa-parent-1').length, 1);

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
});

test('DSH 0.3 model helpers map 7 panel statuses and flatten nested reachable tasks with ancestors', () => {
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'working', executionStatus: 'working' }), 'running');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'resuming', executionStatus: 'working' }), 'running');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'submitted', executionStatus: 'submitted' }), 'waiting');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'awaiting_human', executionStatus: 'working' }), 'attention');
  assert.equal(mapTaskToPanelStatus({ pendingProcessRequestId: 'pr-1', displayStatus: 'working' }), 'attention');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'completed', executionStatus: 'completed' }), 'done');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'failed', executionStatus: 'failed' }), 'failed');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'canceled', executionStatus: 'canceled' }), 'canceled');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'other' }), 'inactive');

  const tasks = [
    { jobId: 'j-1', title: '一级任务', originSessionId: 'root-1', backendSessionId: 'child-1' },
    { jobId: 'j-1-sub', title: '同会话嵌套子任务', originSessionId: 'root-1', parentJobRef: { jobId: 'j-1' } },
    { jobId: 'j-2', title: '跨会话二级任务', originSessionId: 'child-1', backendSessionId: 'grand-1' },
    { jobId: 'j-other', title: '无关任务', originSessionId: 'other-root' },
  ];
  const reachable = collectReachableOriginTasks(tasks, 'root-1');
  assert.deepEqual(
    reachable.map(entry => ({ id: entry.task.jobId, ancestors: entry.ancestors })),
    [
      { id: 'j-1', ancestors: [] },
      { id: 'j-1-sub', ancestors: ['一级任务'] },
      { id: 'j-2', ancestors: ['一级任务'] },
    ],
  );
});

test('DSH 0.3 Session Panel integration folds A2A tasks with native Subagent parity and refreshes stale blank projections before openSession', async () => {
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();
  const storage = fakeStorage();
  const slots = new Map();
  const cleanups = [];
  const openedSessions = [];
  const refreshedProjections = [];
  const openedResources = [];
  let sessionRefreshCount = 0;
  let failOpenOnce = true;

  const byId = {
    'parent-1': { id: 'parent-1', displayTitle: '主协调会话', blank: false },
    'child-blank': { id: 'child-blank', displayTitle: 'iOS 安装任务', blank: true },
    'grand-1': { id: 'grand-1', displayTitle: '二级子任务', blank: false },
  };
  let listSnap = { byId };
  const listListeners = new Set();
  const sessionList = {
    getSnapshot: () => listSnap,
    subscribe: fn => { listListeners.add(fn); return () => listListeners.delete(fn); },
    set: next => {
      listSnap = next;
      for (const fn of [...listListeners]) fn();
    },
  };

  let registeredActivity;
  const sessionPanelActivities = {
    register: provider => {
      registeredActivity = provider;
      return () => { registeredActivity = undefined; };
    },
  };

  const sidebarRight = {
    openResource: (address, options) => {
      openedResources.push({ address, options });
    },
  };

  const tasks = [
    {
      jobId: 'job-local-failed',
      title: 'iOS 安装任务',
      originSessionId: 'parent-1',
      backendTaskId: 'task-local-1',
      backendSessionId: 'child-blank',
      displayStatus: 'failed',
      executionStatus: 'failed',
      progressSummary: '权限请求超时',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:05:00.000Z',
      execution: { roleId: 'ios-builder' },
    },
    {
      jobId: 'job-nested-working',
      title: '二级子任务',
      originSessionId: 'child-blank',
      backendTaskId: 'task-nested-1',
      backendSessionId: 'grand-1',
      displayStatus: 'working',
      executionStatus: 'working',
      createdAt: '2026-12-14T10:06:00.000Z',
      updatedAt: '2026-12-14T10:06:30.000Z',
    },
    {
      jobId: 'job-remote',
      title: '远端构建',
      originSessionId: 'parent-1',
      backendTaskId: 'task-remote-1',
      displayStatus: 'awaiting_human',
      executionStatus: 'working',
      pendingProcessRequestId: 'pr-1',
      progressSummary: '等待批准命令',
      createdAt: '2026-12-14T10:01:00.000Z',
      updatedAt: '2026-12-14T10:07:00.000Z',
      execution: { service: 'macmini' },
    },
    {
      jobId: 'job-continued',
      title: '续跑中的任务',
      originSessionId: 'parent-1',
      displayStatus: 'working',
      executionStatus: 'working',
      attemptCount: 2,
      currentAttemptOperation: 'continue',
      currentAttemptStartedAt: '2026-12-14T10:09:00.000Z',
      createdAt: '2026-12-14T09:00:00.000Z',
      updatedAt: '2026-12-14T10:09:30.000Z',
    },
    {
      jobId: 'job-failed-no-session',
      title: '派发中断任务',
      originSessionId: 'parent-1',
      displayStatus: 'unknown',
      executionStatus: 'unknown',
      diagnostic: 'A2A storage is read-only',
      createdAt: '2026-12-14T10:02:00.000Z',
      updatedAt: '2026-12-14T10:08:00.000Z',
    },
  ];

  const fetchMock = async url => {
    const u = String(url);
    if (u === '/workbench/ui/api/session') return { ok: true, json: async () => ({ available: true }) };
    if (u === '/workbench/ui/api/dsh/sessions') return { ok: true, json: async () => ({ available: true, sessionIds: ['child-blank', 'grand-1', 'ordinary-blank'], runningSessionIds: ['grand-1'] }) };
    if (u.startsWith('/workbench/ui/api/tasks')) return { ok: true, json: async () => ({ items: tasks, total: tasks.length }) };
    if (u === '/workbench/ui/api/approvals/summary') return { ok: true, json: async () => ({ pendingCount: 1, unreadCount: 0, byKind: { process_request: 1 } }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const bundle = readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    localStorage: storage,
    MutationObserver: fakeDom.MutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:53928' },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(id => {
            if (id === 'react') {
              return {
                createElement: (type, props, ...children) => ({ type, props, children }),
                ...hooks.hooks,
              };
            }
            if (id === 'react-dom') {
              return {
                createPortal: (node, container) => ({ __portal: true, container, node }),
              };
            }
            throw new Error(`unexpected module ${id}`);
          });
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: fakeDom.document,
    fetch: fetchMock,
  });
  const localeDicts = new Map();
  const bindingsById = new Map();
  const activatedChatTargets = [];
  let chatUnsubCount = 0;
  const getSessionBinding = id => {
    let binding = bindingsById.get(id);
    if (!binding) {
      binding = {
        id,
        session: { projections: { faceOf: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) } },
      };
      bindingsById.set(id, binding);
    }
    return binding;
  };
  const ctx = {
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
    on: () => () => {},
    get: name => (name === 'sidebarRight' ? sidebarRight : name === 'sessionPanelActivities' ? sessionPanelActivities : undefined),
    inject(deps, fn) {
      if (deps.includes('sessionPanelActivities')) {
        fn({
          sessionPanelActivities,
          get: name => (name === 'sessionPanelActivities' ? sessionPanelActivities : undefined),
          effect: e => { const c = e(); if (typeof c === 'function') cleanups.push(c); },
        });
        return () => {};
      }
      fn(ctx);
      return () => {};
    },
    locale: {
      register: (ns, dicts) => {
        localeDicts.set(ns, dicts?.zh ?? {});
        return () => localeDicts.delete(ns);
      },
      bind: ns => key => localeDicts.get(ns)?.[key] ?? key,
      getSnapshot: () => ({ revision: 1 }),
      subscribe: () => () => {},
    },
    slots: {
      inject: (_name, register) => register(),
      register: (meta, component) => {
        const key = `${meta.name}:${meta.key ?? meta.id ?? 'default'}`;
        slots.set(key, { meta, component });
        return () => slots.delete(key);
      },
      entries: key => (key === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : []),
      get: () => [],
    },
    sessions: {
      list: sessionList,
      binding: id => getSessionBinding(id),
      refresh: async () => { sessionRefreshCount += 1; },
      refreshProjections: async id => {
        refreshedProjections.push(id);
        if (byId[id]) byId[id] = { ...byId[id], blank: false };
      },
    },
    uiWorkspace: {
      openSession: id => {
        if (failOpenOnce && id === 'child-blank') {
          failOpenOnce = false;
          throw new Error(`sessions.retain: unknown session ${id}`);
        }
        openedSessions.push(id);
      },
    },
    sidebarRight,
    sessionPanelActivities,
    layout: { selectPanel: () => {} },
    commandUi: { register: () => () => {} },
    remote: { $on: () => () => {}, session: {}, models: {}, pluginManager: {} },
    conversation: { blocks: { set: () => {} } },
    uiConversation: {
      events: { register: () => {} },
      binding: sessionBinding => ({
        target: name => ({
          subscribe: () => {
            activatedChatTargets.push({ sessionId: sessionBinding.id, target: name });
            return () => { chatUnsubCount += 1; };
          },
        }),
      }),
    },
  };

  client.apply(ctx);
  await new Promise(resolve => setTimeout(resolve, 35));

  // 1. Session Panel activity provider registered with order 210, keyed icon & keyed item actions.
  assert.ok(registeredActivity, 'sessionPanelActivities.register must be invoked in DSH 0.3');
  assert.equal(registeredActivity.id, 'a2a-tasks');
  assert.equal(registeredActivity.order, 210);
  assert.ok(slots.has('conversation.session.panel.activity.icon:a2a-tasks'));
  assert.ok(slots.has('conversation.session.panel.activity.item.actions:a2a-tasks'));

  // 2. Snapshot stability (React useSyncExternalStore invariant) and rich item projection.
  const store = registeredActivity.observe('parent-1');
  const snap1 = store.getSnapshot();
  const snap2 = store.getSnapshot();
  assert.strictEqual(snap1, snap2, 'repeated getSnapshot calls must return the same array reference');
  assert.equal(snap1.length, 5, 'one row per job — a continue round does not add a new row');

  const localItem = snap1.find(item => item.id === 'job-local-failed');
  const nestedItem = snap1.find(item => item.id === 'job-nested-working');
  const remoteItem = snap1.find(item => item.id === 'job-remote');
  const failedNoSessionItem = snap1.find(item => item.id === 'job-failed-no-session');
  const continuedItem = snap1.find(item => item.id === 'job-continued');
  assert.equal(localItem.status, 'failed');
  assert.equal(localItem.action?.kind, 'goto');
  assert.equal(nestedItem.status, 'running');
  assert.equal(nestedItem.action?.kind, 'goto');
  assert.equal(remoteItem.status, 'attention');
  assert.equal(remoteItem.action, undefined, 'remote task without local session is display-only in session panel');
  assert.equal(failedNoSessionItem.status, 'failed');
  assert.equal(failedNoSessionItem.action, undefined, 'failed task without backendSessionId does not jump to workbench/approvals');
  assert.ok(failedNoSessionItem.details.description.some(line => line.includes('A2A storage is read-only')), 'failed task without progressSummary falls back to diagnostic in hover description');
  assert.ok(nestedItem.details.description.some(line => line.includes('iOS 安装任务')), 'nested task hover description carries ancestor breadcrumb');
  assert.ok(localItem.details.description.some(line => line.includes('权限请求超时')), 'failed task hover description carries progress/failure summary');
  assert.equal(continuedItem.status, 'running', 'a continued task is running again in its original row');
  assert.equal(continuedItem.text, '续跑中的任务 · 第 2 轮', 'the original row carries the compact continuation round badge');
  assert.equal(continuedItem.details.title, '续跑中的任务', 'the hover title stays the bare task title');
  assert.equal(continuedItem.time, Date.parse('2026-12-14T10:09:00.000Z'), 'the active timer prefers the continue attempt start');
  assert.equal(nestedItem.time, Date.parse('2026-12-14T10:06:00.000Z'), 'a non-continue running row keeps its createdAt timer');
  assert.equal(localItem.text, 'iOS 安装任务', 'a single-round task has no round badge');

  // 2b. Stale `blank: true` on an executed A2A child session is cleared while sidebar projection is active.
  assert.equal(sessionList.getSnapshot().byId['child-blank'].blank, false, 'stale blank=true on executed A2A session is projected to false');

  // 3. Clicking local blank task refreshes projection, recovers from transient unknown-session error, activates chat target, and opens session.
  await localItem.action.onClick();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(refreshedProjections.includes('child-blank'), 'blank session projection refreshed before/during openSession');
  assert.equal(sessionRefreshCount, 1, 'retried sessions.refresh() after transient unknown-session throw');
  assert.deepEqual(openedSessions, ['child-blank']);
  assert.deepEqual(JSON.parse(JSON.stringify(activatedChatTargets)), [{ sessionId: 'child-blank', target: 'chat' }]);
  assert.equal(chatUnsubCount, 1, 'temporary chat target subscriber unsubscribes immediately');

  // 3b. Retained executed A2A session auto-activates chat target, while a genuinely blank
  // ordinary DSH session (even if retained and in dshSessionIds) MUST NOT activate chat target
  // so DSH 0.3 preserves its "Start conversation" hero & agent-preset picker (M1 regression).
  const prevSnap = sessionList.getSnapshot();
  sessionList.set({
    ...prevSnap,
    byId: {
      ...prevSnap.byId,
      'ordinary-blank': { id: 'ordinary-blank', displayTitle: '新建空白会话', blank: true, retainedBy: { mainView: 1 } },
      'grand-1': { ...prevSnap.byId['grand-1'], retainedBy: { main: 1 } },
    },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(activatedChatTargets)), [
    { sessionId: 'child-blank', target: 'chat' },
    { sessionId: 'grand-1', target: 'chat' },
  ]);
  assert.equal(chatUnsubCount, 2);
  assert.equal(sessionList.getSnapshot().byId['ordinary-blank'].blank, true, 'ordinary blank session must stay blank');

  // 4. Keyed RowActions opens local session in DSH 0.3 right sidebar (`subagentchat`) and returns null for remote.
  const RowActions = slots.get('conversation.session.panel.activity.item.actions:a2a-tasks').component;
  let dismissed = 0;
  const localActionsTree = hooks.render(RowActions, { itemId: 'job-local-failed', status: 'failed', dismissOverlay: () => { dismissed += 1; } }, 'row-local');
  const asideBtn = findNodes(localActionsTree, n => n.props?.['data-a2a-open-aside'] === 'child-blank')[0];
  assert.ok(asideBtn, 'local task renders right-sidebar button matching native SubagentRowActions');
  await asideBtn.props.onClick({ stopPropagation: () => {} });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(openedResources)), [{
    address: 'dsh-resource://subagentchat/session/child-blank',
    options: { kind: 'subagentchat', preferNewPane: true },
  }]);
  assert.equal(dismissed, 1);

  const remoteActionsTree = hooks.render(RowActions, { itemId: 'job-remote', status: 'attention', dismissOverlay: () => {} }, 'row-remote');
  assert.equal(remoteActionsTree, null, 'remote task returns null in RowActions just like external subagents');

  // 5. Legacy header count pill is suppressed when DSH 0.3 Session Panel is active (avoiding duplicate header entry).
  const HeaderComp = slots.get('conversation.session.header.actions:oneagents-a2a-tasks').component;
  const headerTree = hooks.render(HeaderComp, { sessionId: 'parent-1' }, 'header-v03');
  assert.equal(headerTree, null, 'legacy header dropdown pill is hidden when sessionPanelActivities is mounted');

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(registeredActivity, undefined);
  assert.equal(sessionList.getSnapshot().byId['child-blank'].blank, true, 'original blank flag is restored cleanly on dispose');
});

test('DSH 0.3 Session Panel opens unlisted worktree A2A sessions via handleSessionAdded when sessions.retain throws unknown session', async () => {
  const hooks = hookRenderer();
  const fakeDom = createFakeDom();
  const storage = fakeStorage();
  const slots = new Map();
  const cleanups = [];
  const openedSessions = [];
  const addedSummaries = [];
  const knownSummaries = new Set();

  let listSnap = { byId: { 'parent-1': { id: 'parent-1', displayTitle: '主会话', blank: false } } };
  const listListeners = new Set();
  const sessionList = {
    getSnapshot: () => listSnap,
    subscribe: fn => { listListeners.add(fn); return () => listListeners.delete(fn); },
    set: next => {
      listSnap = next;
      for (const fn of [...listListeners]) fn();
    },
  };

  let registeredActivity;
  const sessionPanelActivities = {
    register: provider => {
      registeredActivity = provider;
      return () => { registeredActivity = undefined; };
    },
  };

  const tasks = [
    {
      jobId: 'job-unlisted-wt',
      title: '隔离 worktree 子任务',
      originSessionId: 'parent-1',
      backendTaskId: 'task-wt-1',
      backendSessionId: 'session-unlisted-worktree',
      displayStatus: 'completed',
      executionStatus: 'completed',
      createdAt: '2026-12-13T17:00:00.000Z',
      updatedAt: '2026-12-13T17:07:42.000Z',
      execution: { service: 'scott-mac-dsh', serviceInfo: { locality: 'loopback' } },
    },
  ];

  const fetchMock = async url => {
    const u = String(url);
    if (u === '/workbench/ui/api/session') return { ok: true, json: async () => ({ available: true }) };
    if (u === '/workbench/ui/api/dsh/sessions') return { ok: true, json: async () => ({ available: true, sessionIds: ['session-unlisted-worktree'], runningSessionIds: [] }) };
    if (u.startsWith('/workbench/ui/api/tasks')) return { ok: true, json: async () => ({ items: tasks, total: 1 }) };
    if (u === '/workbench/ui/api/approvals/summary') return { ok: true, json: async () => ({ pendingCount: 0, unreadCount: 0, byKind: {} }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const bundle = readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    localStorage: storage,
    MutationObserver: fakeDom.MutationObserver,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:3471' },
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(id => {
            if (id === 'react') return { createElement: (type, props, ...children) => ({ type, props, children }), ...hooks.hooks };
            if (id === 'react-dom') return { createPortal: (node, container) => ({ __portal: true, container, node }) };
            throw new Error(`unexpected module ${id}`);
          });
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: fakeDom.document,
    fetch: fetchMock,
  });

  const ctx = {
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); },
    on: () => () => {},
    get: name => (name === 'sessionPanelActivities' ? sessionPanelActivities : undefined),
    inject(deps, fn) {
      if (deps.includes('sessionPanelActivities')) {
        fn({
          sessionPanelActivities,
          get: name => (name === 'sessionPanelActivities' ? sessionPanelActivities : undefined),
          effect: e => { const c = e(); if (typeof c === 'function') cleanups.push(c); },
        });
        return () => {};
      }
      fn(ctx);
      return () => {};
    },
    locale: { register: () => () => {}, bind: () => k => k, getSnapshot: () => ({ revision: 1 }), subscribe: () => () => {} },
    slots: {
      inject: (_n, r) => r(),
      register: () => () => {},
      entries: key => (key === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : []),
      get: () => [],
    },
    sessions: {
      list: sessionList,
      refresh: async () => {},
      handleSessionAdded: summary => {
        addedSummaries.push(JSON.parse(JSON.stringify(summary)));
        knownSummaries.add(summary.sessionId);
      },
      binding: () => undefined,
    },
    uiWorkspace: {
      openSession: id => {
        if (!knownSummaries.has(id)) throw new Error(`sessions.retain: unknown session ${id}`);
        openedSessions.push(id);
      },
    },
    sessionPanelActivities,
    layout: { selectPanel: () => {} },
    commandUi: { register: () => () => {} },
    remote: { $on: () => () => {}, session: {}, models: {}, pluginManager: {} },
    conversation: { blocks: { set: () => {} } },
    uiConversation: { events: { register: () => {} }, binding: () => undefined },
  };

  client.apply(ctx);
  await new Promise(resolve => setTimeout(resolve, 35));
  const items = registeredActivity.observe('parent-1').getSnapshot();
  assert.equal(items.length, 1);
  await items[0].action.onClick();
  await new Promise(resolve => setTimeout(resolve, 15));

  assert.equal(addedSummaries.length, 1);
  assert.equal(addedSummaries[0].sessionId, 'session-unlisted-worktree');
  assert.equal(addedSummaries[0].origin, 'subagent');
  assert.equal(addedSummaries[0].parentSessionId, undefined);
  assert.equal(addedSummaries[0].blank, false);
  assert.deepEqual(openedSessions, ['session-unlisted-worktree']);

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
});
