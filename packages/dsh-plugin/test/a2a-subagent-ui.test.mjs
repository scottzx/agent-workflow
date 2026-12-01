import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createA2ASidebarVisibility, HIDE_A2A_STORAGE_KEY } from '../src/a2a-sidebar-visibility.js';
import { classifyTaskStatus, orderOriginTasks } from '../src/a2a-subagent-model.js';

function hookRenderer() {
  const values = [];
  const effects = [];
  let index = 0;
  let pending = [];
  const hooks = {
    useState(initial) {
      const key = index++;
      if (!(key in values)) values[key] = typeof initial === 'function' ? initial() : initial;
      return [values[key], value => { values[key] = typeof value === 'function' ? value(values[key]) : value; }];
    },
    useRef(initial) {
      const key = index++;
      if (!(key in values)) values[key] = { current: initial };
      return values[key];
    },
    useEffect(setup, dependencies) {
      const key = index++;
      const previous = effects[key];
      const changed = !previous
        || !Array.isArray(dependencies)
        || !Array.isArray(previous.dependencies)
        || dependencies.length !== previous.dependencies.length
        || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]));
      if (changed) {
        pending.push(() => {
          previous?.cleanup?.();
          effects[key] = { dependencies, cleanup: setup() };
        });
      }
    },
  };
  return {
    hooks,
    render(component, props) {
      index = 0;
      pending = [];
      const tree = component(props);
      for (const effect of pending) effect();
      return tree;
    },
    unmount() {
      for (const entry of effects) entry?.cleanup?.();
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

test('a2a sidebar visibility projects local A2A sessions as subagent origin in client store without mutating raw snapshot', async () => {
  const rawSnapshot = {
    ids: ['parent-1', 'a2a-1', 'native-sub-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Main', blank: false, running: false, updatedAt: 10 },
      'a2a-1': { id: 'a2a-1', title: 'Dispatched Task', blank: false, running: true, updatedAt: 20 },
      'native-sub-1': { id: 'native-sub-1', title: 'Native Sub', blank: false, running: false, origin: 'subagent', updatedAt: 15 },
    },
  };
  const listeners = new Set();
  const list = {
    getSnapshot: () => rawSnapshot,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const storage = fakeStorage();
  const visibility = createA2ASidebarVisibility(
    { sessions: { list } },
    {
      storage,
      pollMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ available: true, sessionIds: ['a2a-1', 'native-sub-1'], runningSessionIds: ['a2a-1'] }),
      }),
    },
  );

  let notifications = 0;
  const unsub = list.subscribe(() => { notifications += 1; });
  visibility.start();
  await flush();
  await flush();

  const hiddenSnap1 = list.getSnapshot();
  const hiddenSnap2 = list.getSnapshot();
  assert.strictEqual(hiddenSnap1, hiddenSnap2, 'derived snapshot must stay referentially stable for useSyncExternalStore');
  assert.equal(hiddenSnap1.byId['a2a-1'].origin, 'subagent');
  assert.equal(hiddenSnap1.byId['parent-1'].origin, undefined);
  assert.equal(rawSnapshot.byId['a2a-1'].origin, undefined, 'raw host snapshot must not be mutated');
  assert.equal(visibility.getSnapshot().hiddenCount, 1, 'already-native subagents are not double-counted');

  visibility.toggle();
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'false');
  assert.strictEqual(list.getSnapshot(), rawSnapshot, 'toggling off restores the original unmodified snapshot');
  assert.equal(visibility.getSnapshot().hiddenCount, 0);
  assert.ok(notifications >= 1);

  visibility.setEnabled(true);
  assert.equal(list.getSnapshot().byId['a2a-1'].origin, 'subagent');
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'true');

  unsub();
  visibility.dispose();
  assert.strictEqual(list.getSnapshot(), rawSnapshot, 'dispose restores original list.getSnapshot');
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

test('orderOriginTasks prioritizes pending and working tasks and indents nested children', () => {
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
});

test('unified client mounts header A2A tasks dropdown, opens local/remote tasks, shows parent back-link, and wires sidebar toggle command', async () => {
  const hooks = hookRenderer();
  const slots = new Map();
  const commands = new Map();
  const openedSessions = [];
  const selectedPanels = [];
  const cleanups = [];
  const storage = fakeStorage();
  const rawListSnapshot = {
    ids: ['parent-1', 'child-local-1'],
    byId: {
      'parent-1': { id: 'parent-1', title: 'Parent', blank: false, running: false, updatedAt: 10 },
      'child-local-1': { id: 'child-local-1', title: 'Local Child', blank: false, running: true, updatedAt: 20 },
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
    location: { origin: 'http://127.0.0.1:3466' },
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
        return { status: 200, ok: true, json: async () => ({ available: true, sessionIds: ['child-local-1'], runningSessionIds: ['child-local-1'] }) };
      }
      if (path === '/workbench/ui/api/dsh/sessions/child-local-1') {
        return { status: 200, ok: true, json: async () => ({ available: true, sessionId: 'child-local-1', task: { taskId: 'task-local-1', jobId: 'job-local-1', state: 'TASK_STATE_WORKING', running: true, resubmittable: false } }) };
      }
      if (path === '/workbench/ui/api/tasks/job-local-1') {
        return { status: 200, ok: true, json: async () => ({ jobId: 'job-local-1', originSessionId: 'parent-1' }) };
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
                updatedAt: '2026-12-01T12:00:00Z',
                backendTaskId: 'task-local-1',
                backendSessionId: 'child-local-1',
                execution: { kind: 'resident', targetId: 't1', roleId: 'pr-delivery', presetStatus: 'recorded' },
              },
              {
                jobId: 'job-remote-1',
                title: 'WSL Cross Review',
                originSessionId: 'parent-1',
                executionStatus: 'working',
                displayStatus: 'awaiting_human',
                pendingProcessRequestId: 'pr-9',
                updatedAt: '2026-12-01T11:59:00Z',
                backendTaskId: 'task-remote-1',
                execution: { kind: 'temporary', targetId: 't2', presetStatus: 'unknown', serviceInfo: { kind: 'a2a', source: 'backend_run', connectionAlias: 'wsl-node' } },
              },
              {
                jobId: 'job-other-origin',
                title: 'Other Session Task',
                originSessionId: 'other-parent',
                executionStatus: 'completed',
                displayStatus: 'completed',
                updatedAt: '2026-12-01T11:00:00Z',
                backendTaskId: 'task-other-1',
                backendSessionId: 'child-other-1',
                execution: { kind: 'temporary', targetId: 't3', presetStatus: 'host_default' },
              },
            ],
            total: 3,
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

  const ctx = {
    effect: setup => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); return cleanup ?? (() => {}); },
    on: () => {},
    inject: (_deps, fn) => fn(ctx),
    locale: { register: () => {}, bind: () => key => key },
    slots: {
      entries: key => (key === 'conversation.chat.node' ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }] : []),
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
    layout: { selectPanel: id => selectedPanels.push(id) },
  };

  client.apply(ctx);
  await flush();
  await flush();

  // Left sidebar hides local A2A session by default.
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');
  assert.ok(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'));
  assert.ok(commands.has('a2a-sessions'));

  // Command palette toggles hiding off and back on.
  const cmd = commands.get('a2a-sessions');
  const opts = await cmd.ui.options();
  assert.equal(opts.find(o => o.id === 'hide').active, true);
  await cmd.ui.onSelect({ id: 'show' });
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined);
  await cmd.ui.onSelect({ id: 'hide' });
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, 'subagent');

  // Render header action on parent session -> loads 2 tasks.
  const HeaderComp = slots.get('conversation.session.header.actions:oneagents-a2a-tasks').component;
  let tree = hooks.render(HeaderComp, { sessionId: 'parent-1' });
  await flush();
  await flush();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' });

  const trigger = findNodes(tree, n => n.props?.['data-a2a-tasks-trigger'] !== undefined)[0];
  assert.ok(trigger, 'parent session renders A2A trigger button');
  assert.equal(findNodes(trigger, n => n.props?.['data-a2a-indicator'] === 'pending').length, 1);

  // Open dropdown menu.
  trigger.props.onClick();
  tree = hooks.render(HeaderComp, { sessionId: 'parent-1' });
  const rows = findNodes(tree, n => n.props?.['data-a2a-task-row'] !== undefined);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].props['data-a2a-task-row'], 'job-remote-1', 'pending task appears first');
  assert.equal(rows[0].props['data-a2a-locality'], 'remote');
  assert.equal(rows[1].props['data-a2a-task-row'], 'job-local-1');
  assert.equal(rows[1].props['data-a2a-locality'], 'local');

  // Click local task -> opens local DSH session directly.
  await rows[1].props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1']);

  // Click remote task -> opens A2A Workbench panel.
  await rows[0].props.onClick();
  assert.deepEqual(selectedPanels, ['oneagents-a2a-workbench']);

  // Toggle sidebar visibility from footer button.
  const toggleBtn = findNodes(tree, n => n.props?.['data-a2a-sidebar-toggle'] !== undefined)[0];
  assert.equal(toggleBtn.props['aria-pressed'], 'true');
  toggleBtn.props.onClick();
  assert.equal(sessionList.getSnapshot().byId['child-local-1'].origin, undefined);

  // Render header on child session -> shows "Back to Parent" button.
  tree = hooks.render(HeaderComp, { sessionId: 'child-local-1' });
  await flush();
  await flush();
  await flush();
  tree = hooks.render(HeaderComp, { sessionId: 'child-local-1' });
  const backBtn = findNodes(tree, n => n.props?.['data-a2a-back-parent'] === 'parent-1')[0];
  assert.ok(backBtn, 'child A2A session renders back-to-parent button');
  backBtn.props.onClick();
  assert.deepEqual(openedSessions, ['child-local-1', 'parent-1']);

  // Render header on unrelated session with no A2A tasks -> returns null.
  tree = hooks.render(HeaderComp, { sessionId: 'unrelated-session' });
  await flush();
  await flush();
  tree = hooks.render(HeaderComp, { sessionId: 'unrelated-session' });
  assert.equal(tree, null);

  hooks.unmount();
  for (const cleanup of cleanups.reverse()) cleanup();
  assert.equal(slots.has('conversation.session.header.actions:oneagents-a2a-tasks'), false);
  assert.equal(commands.has('a2a-sessions'), false);
  assert.strictEqual(sessionList.getSnapshot(), rawListSnapshot);
});
