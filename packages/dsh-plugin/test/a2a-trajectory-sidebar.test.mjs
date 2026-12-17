import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import {
  buildSessionTodoWaves,
  buildSessionTrajectoryModel,
  filterMilestonesByWindow,
  formatTrajectoryHeadline,
} from '../src/a2a-trajectory-sidebar-model.js';

function hookRenderer() {
  const states = [];
  const refs = [];
  const effects = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;
  return {
    hooks: {
      useState(initial) {
        const idx = stateIndex++;
        if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial;
        return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next; }];
      },
      useRef(initial) {
        const idx = refIndex++;
        if (!(idx in refs)) refs[idx] = { current: initial };
        return refs[idx];
      },
      useEffect(fn, deps) {
        const idx = effectIndex++;
        const prev = effects[idx];
        const changed = !prev || !deps || !prev.deps
          || deps.length !== prev.deps.length
          || deps.some((v, i) => v !== prev.deps[i]);
        if (changed) {
          prev?.cleanup?.();
          const cleanup = fn();
          effects[idx] = { deps, cleanup };
        }
      },
    },
    render(Component, props) {
      stateIndex = 0;
      refIndex = 0;
      effectIndex = 0;
      return Component(props);
    },
    cleanup() {
      for (const entry of effects) entry?.cleanup?.();
      effects.length = 0;
    },
  };
}

test('buildSessionTrajectoryModel merges multi-session tasks, timeline turns, todos and filters milestones by 1h/24h/all', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const model = buildSessionTrajectoryModel({
    sessionId: 'main-1',
    tasks: [
      {
        jobId: 'job-1', originSessionId: 'main-1', title: 'Implement API', roleId: 'backend',
        displayStatus: 'working', backendSessionId: 'child-1', updatedAt: '2026-12-15T11:50:00.000Z',
      },
      {
        jobId: 'job-2', originSessionId: 'main-1', title: 'Run CR review', roleId: 'reviewer',
        displayStatus: 'pending_review', backendSessionId: 'child-2', updatedAt: '2026-12-15T11:30:00.000Z',
        pendingReviewId: 'rev-1',
      },
      {
        jobId: 'job-other', originSessionId: 'other-origin', title: 'Unrelated task',
        displayStatus: 'working', backendSessionId: 'child-other',
      },
    ],
    timeline: {
      available: true,
      turns: [
        {
          turn: 1,
          startedAt: '2026-12-15T11:20:00.000Z',
          dispatchedJobs: [{ jobId: 'job-1', title: 'Implement API', status: 'working', roleId: 'backend' }],
          messages: [{ direction: 'out', peerSessionId: 'child-1', summary: 'handoff spec' }],
        },
        {
          turn: 2,
          startedAt: '2026-12-15T11:28:00.000Z',
          dispatchedJobs: [{ jobId: 'job-2', title: 'Run CR review', status: 'pending_review', roleId: 'reviewer' }],
          messages: [],
        },
      ],
    },
    todoList: {
      boardRevision: 3,
      total: 3,
      items: [
        { todoId: 'todo-done', originSessionId: 'main-1', title: 'Plan design', lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted', order: 1, waveId: 'w1', dependsOn: [], jobs: [] },
        { todoId: 'todo-run', originSessionId: 'main-1', title: 'Implement API', lifecycle: 'active', readiness: 'in_progress', order: 2, waveId: 'w1', dependsOn: ['todo-done'], jobs: [{ jobId: 'job-1', active: true, executionStatus: 'working', taskHref: '#acp/tasks/job-1' }] },
        { todoId: 'todo-sup', originSessionId: 'main-1', title: 'Old plan', lifecycle: 'terminal', readiness: 'done', terminalReason: 'superseded', order: 3, waveId: 'w1', dependsOn: [], jobs: [] },
      ],
      summary: {
        total: 3,
        effectiveTotal: 2,
        completionPercent: 50,
        buckets: { completed: 1, in_progress: 1, attention: 0, failed: 0, pending: 0, superseded: 1 },
        attentionItems: [],
        inFlightItems: [{ todoId: 'todo-run', originSessionId: 'main-1', title: 'Implement API', lifecycle: 'active', readiness: 'in_progress', updatedAt: '2026-12-15T11:50:00.000Z' }],
        milestones: [
          { id: 'ms-recent', kind: 'todo_accepted', at: '2026-12-15T11:45:00.000Z', originSessionId: 'main-1', todoId: 'todo-done', title: 'Plan design' },
          { id: 'ms-day', kind: 'wave_settled', at: '2026-12-15T04:00:00.000Z', originSessionId: 'main-1', title: 'w0' },
          { id: 'ms-old', kind: 'todo_accepted', at: '2026-12-10T11:00:00.000Z', originSessionId: 'main-1', title: 'Legacy' },
        ],
        watchdog: { nudgedOrigins: 0, totalNudgesInEpoch: 0, circuitOpenOrigins: [] },
      },
    },
    isLocalSession: id => id === 'child-1',
  });

  assert.equal(model.counts.taskTotal, 2);
  assert.equal(model.counts.todoTotal, 3);
  assert.equal(model.counts.effectiveTotal, 2);
  assert.equal(model.counts.supersededCount, 1);
  assert.equal(model.counts.completionPercent, 50);
  assert.equal(model.counts.attentionCount, 1);
  assert.equal(model.hasActivity, true);
  assert.equal(model.trajectoryNodes.length, 2);
  assert.equal(model.trajectoryNodes[0].isLocal, true);
  assert.equal(model.trajectoryNodes[1].isLocal, false);

  assert.deepEqual(filterMilestonesByWindow(model.milestones, '1h', now).map(m => m.id), ['ms-recent']);
  assert.equal(filterMilestonesByWindow(model.milestones, '24h', now).some(m => m.id === 'ms-day'), true);
  assert.equal(filterMilestonesByWindow(model.milestones, '24h', now).some(m => m.id === 'ms-old'), false);
  assert.equal(filterMilestonesByWindow(model.milestones, 'all', now).some(m => m.id === 'ms-old'), true);

  assert.match(formatTrajectoryHeadline(model, 'zh'), /已调度 2 个子任务/);
  assert.match(formatTrajectoryHeadline(model, 'zh'), /1 项待关注/);
  assert.match(formatTrajectoryHeadline(model, 'en'), /2 dispatched/);
});

test('buildSessionTodoWaves collapses shared vertical queue jobs cleanly', () => {
  const shared = {
    jobId: 'job-q',
    active: true,
    isQueueJob: true,
    taskHref: '#acp/tasks/job-q',
    steps: [
      { stepId: 'todo-a', status: 'passed', asyncTodoId: 'a' },
      { stepId: 'todo-b', status: 'running', asyncTodoId: 'b' },
    ],
  };
  const waves = buildSessionTodoWaves([
    { todoId: 'a', title: 'A', lifecycle: 'terminal', readiness: 'done', terminalReason: 'accepted', order: 1, dependsOn: [], jobs: [shared] },
    { todoId: 'b', title: 'B', lifecycle: 'active', readiness: 'in_progress', order: 2, dependsOn: [], jobs: [shared] },
  ]);
  assert.equal(waves.length, 1);
  assert.equal(waves[0].entries.length, 1);
  assert.equal(waves[0].entries[0].kind, 'queue');
  assert.equal(waves[0].entries[0].progress.completionPercent, 50);
});

test('bundled client mounts DSH 0.3 A2A Trajectory right-sidebar tab embedding Sessions & Todos workbench iframe, tracks session switches, and cleans up on unload', async () => {
  const hooks = hookRenderer();
  const registeredTabs = [];
  const slots = new Map();
  const commands = new Map();
  const openedTabs = [];
  const selectedPanels = [];
  const openedSessions = [];
  const cleanups = [];
  const messageListeners = new Set();
  const postedToIframe = [];
  let unregisteredTab = false;

  const bundle = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    URL,
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:3470' },
    window: {
      __ModuleLoader__: {
        load: mod => {
          client = mod.factory(() => ({
            createElement: (type, props, ...children) => ({ type, props, children }),
            ...hooks.hooks,
          }));
        },
      },
      addEventListener: (name, fn) => { if (name === 'message') messageListeners.add(fn); },
      removeEventListener: (name, fn) => { if (name === 'message') messageListeners.delete(fn); },
    },
    document: {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      body: { append() {} },
      getElementById: () => null,
    },
    fetch: async url => {
      const path = String(url);
      if (path.includes('/api/1agents-acp/presets')) return { ok: true, status: 200, json: async () => ({ agents: [] }) };
      if (path.includes('/workbench/ui/api/session')) return { ok: true, status: 200, json: async () => ({ authenticated: true }) };
      if (path.includes('/workbench/ui/api/approvals')) return { ok: true, status: 200, json: async () => ({ totalPending: 0, counts: {} }) };
      if (path.includes('/workbench/ui/api/tasks')) return { ok: true, status: 200, json: async () => ({ items: [], total: 0 }) };
      if (path.includes('/workbench/ui/api/dsh/sessions')) return { ok: true, status: 200, json: async () => ({ available: true, sessionIds: ['child-a'] }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const sidebarRightTabs = {
    register: def => {
      registeredTabs.push(def);
      return () => { unregisteredTab = true; };
    },
  };
  const sidebarRight = {
    openTabIn: (sid, kind) => openedTabs.push({ sid, kind }),
  };
  const layout = { selectPanel: id => selectedPanels.push(id) };
  const uiWorkspace = { openSession: sid => openedSessions.push(sid) };

  const ctx = {
    uiConversation: { events: { register: () => {} } },
    conversation: { blocks: { set: () => {} } },
    effect: setup => { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
    on: () => () => {},
    locale: { register: () => () => {}, bind: () => key => key, getSnapshot: () => ({ locale: 'zh', revision: 1 }), subscribe: () => () => {} },
    get: name => (name === 'sidebarRight' ? sidebarRight : name === 'sidebarRightTabs' ? sidebarRightTabs : name === 'layout' ? layout : name === 'uiWorkspace' ? uiWorkspace : undefined),
    inject: (_deps, setup) => {
      const scopedCleanups = [];
      const scope = { ...ctx, sidebarRightTabs, effect: fn => { const c = fn(); if (typeof c === 'function') scopedCleanups.push(c); } };
      const ret = setup(scope);
      if (typeof ret === 'function') scopedCleanups.push(ret);
      const disposeFork = () => scopedCleanups.splice(0).reverse().forEach(fn => fn?.());
      cleanups.push(disposeFork);
      return disposeFork;
    },
    slots: {
      entries: key => (key === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : [{ options: { key: 'bash' }, component: () => null }]),
      inject: (_name, fn) => { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d; },
      register: (options, component) => {
        const key = `${options.name}:${options.key ?? options.id ?? ''}`;
        slots.set(key, { options, component });
        return () => slots.delete(key);
      },
    },
    commandUi: {
      register: def => { commands.set(def.name, def); return () => commands.delete(def.name); },
    },
    sessions: {
      active: { getSnapshot: () => 'main-1' },
      list: { getSnapshot: () => ({ byId: { 'main-1': { id: 'main-1' }, 'child-a': { id: 'child-a' } } }), subscribe: () => () => {} },
      binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => 'standard' }) } } }),
    },
    remote: { $on: () => () => {}, pluginManager: { on: () => () => {} } },
  };

  client.apply(ctx);
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(registeredTabs.length, 1);
  assert.equal(registeredTabs[0].id, '@1agents/dsh-a2a-trajectory-sidebar');
  assert.equal(registeredTabs[0].kind, 'a2a-trajectory');
  assert.equal(registeredTabs[0].priority, 'extension');
  assert.equal(registeredTabs[0].keepMounted, true);
  assert.ok(Array.isArray(registeredTabs[0].guide) && registeredTabs[0].guide.length === 1, 'DSH 0.3 guide must be an array');
  assert.equal(registeredTabs[0].guide[0].id, 'open');
  assert.equal(typeof registeredTabs[0].guide[0].title, 'function');
  assert.equal(typeof registeredTabs[0].guide[0].description, 'function');
  assert.equal(typeof registeredTabs[0].guide[0].icon, 'function');

  const tabSlot = slots.get('sidebar.right.pane.tab:@1agents/dsh-a2a-trajectory-sidebar');
  assert.ok(tabSlot, 'right-sidebar pane tab slot registered');
  assert.ok(slots.get('sidebar.right.pane.tab.title:@1agents/dsh-a2a-trajectory-sidebar'), 'right-sidebar tab title slot registered');

  // Command palette opens the right sidebar tab for the active session.
  assert.ok(commands.has('a2a-trajectory'));
  commands.get('a2a-trajectory').execute();
  assert.deepEqual(openedTabs, [{ sid: 'main-1', kind: 'a2a-trajectory' }]);

  // Render the right-sidebar tab: it embeds the existing workbench UI in compact trajectory mode.
  const iframeEl = hooks.render(tabSlot.component, { sessionId: 'main-1' });
  assert.equal(iframeEl.type, 'iframe');
  assert.equal(iframeEl.props.src, '/workbench/ui/?embed=trajectory&sessionId=main-1#acp/telemetry');

  // Simulate iframe mount + session switch -> live postMessage without reloading the iframe.
  const fakeContentWindow = {
    postMessage: (msg, origin) => postedToIframe.push({ msg, origin }),
  };
  iframeEl.props.ref.current = { contentWindow: fakeContentWindow };
  iframeEl.props.onLoad();
  hooks.render(tabSlot.component, { sessionId: 'main-2' });
  const lastPosted = postedToIframe[postedToIframe.length - 1];
  assert.equal(lastPosted.msg.type, '1agents:set-session');
  assert.equal(lastPosted.msg.sessionId, 'main-2');
  assert.equal(lastPosted.origin, 'http://127.0.0.1:3470');

  // Same-origin postMessage from iframe opens full workbench or child session; foreign origin is ignored.
  for (const listener of messageListeners) {
    listener({ origin: 'https://evil.example', source: fakeContentWindow, data: { type: '1agents:open-workbench', hash: '#acp/todos' } });
    listener({ origin: 'http://127.0.0.1:3470', source: fakeContentWindow, data: { type: '1agents:open-workbench', hash: '#acp/todos' } });
    listener({ origin: 'http://127.0.0.1:3470', source: fakeContentWindow, data: { type: '1agents:open-session', sessionId: 'child-a' } });
  }
  assert.deepEqual(selectedPanels, ['oneagents-a2a-workbench']);
  assert.deepEqual(openedSessions, ['child-a']);

  const beforeUnmount = messageListeners.size;
  hooks.cleanup();
  assert.equal(messageListeners.size, beforeUnmount - 1, 'trajectory iframe message listener removed on unmount');

  for (const dispose of cleanups.reverse()) dispose?.();
  assert.equal(messageListeners.size, 0, 'all message listeners removed on plugin unload');
  assert.equal(unregisteredTab, true);
});
