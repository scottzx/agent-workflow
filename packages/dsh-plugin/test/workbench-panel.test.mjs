import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

function hookRenderer() {
  const values = [], effects = [];
  let index = 0, pending = [];
  const hooks = {
    useState(initial) {
      const key = index++;
      if (!(key in values)) values[key] = initial;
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
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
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
  };
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  return [node.children].flat(Infinity).map(textOf).join('');
}

function findBadge(node) {
  if (!node || typeof node !== 'object') return undefined;
  if (node.props?.['data-approvals-badge']) return node;
  for (const child of [node.children].flat()) {
    const found = findBadge(child);
    if (found) return found;
  }
}

test('workbench icon badge follows the approvals summary poll and a same-origin postMessage', async () => {
  const hooks = hookRenderer();
  const slots = new Map();
  const messageListeners = new Set();
  const visibilityListeners = new Set();
  let hidden = false;
  let pending = 4;
  let intervalFn;
  const bundle = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  runInNewContext(bundle, {
    AbortController,
    setInterval: fn => { intervalFn = fn; return 7; },
    clearInterval: () => { intervalFn = undefined; },
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:3466' },
    window: {
      __ModuleLoader__: { load: mod => { client = mod.factory(() => ({ createElement: (type, props, ...children) => ({ type, props, children }), ...hooks.hooks })); } },
      addEventListener: (_type, fn) => messageListeners.add(fn),
      removeEventListener: (_type, fn) => messageListeners.delete(fn),
    },
    document: {
      get hidden() { return hidden; },
      addEventListener: (type, fn) => { if (type === 'visibilitychange') visibilityListeners.add(fn); },
      removeEventListener: (type, fn) => { if (type === 'visibilitychange') visibilityListeners.delete(fn); },
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      getElementById: () => null,
    },
    fetch: async url => {
      const path = String(url);
      if (path.includes('/approvals')) {
        return { status: 200, ok: true, json: async () => ({ totalPending: pending, counts: { process_request: 1, review: 0, handoff: 0, proposal: pending - 1 }, latestCreatedAt: '2026-11-25T00:00:00.000Z' }) };
      }
      return { status: 200, ok: true, json: async () => ({ authenticated: true }) };
    },
  });
  const ctx = {
    effect: setup => setup(),
    on: () => {},
    inject: (_deps, fn) => fn(ctx),
    locale: { register: () => {}, bind: () => key => key },
    slots: {
      entries: key => key === 'conversation.chat.node' ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }] : [],
      inject: (_key, setup) => setup(),
      register: (options, component) => {
        slots.set(`${options.name}:${options.key ?? options.id}`, { options, component });
        return () => {};
      },
    },
    conversation: { blocks: { set: () => {} } },
    sessions: { binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => 'standard' }) } } }), subagentAddress: () => undefined },
    remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => {} },
    uiWorkspace: { openSession: () => {} },
  };
  client.apply(ctx);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const icon = slots.get('sidebar.panellist:oneagents-a2a-workbench').component;
  let tree = hooks.render(icon, { size: 20 });
  tree = hooks.render(icon, { size: 20 });
  let badge = findBadge(tree);
  assert.equal(textOf(badge), '4');
  assert.equal(badge.props['data-unread'], 'false');
  assert.match(tree.props.title, /4 条待审批/);
  assert.match(tree.props.title, /过程请求/);

  hidden = true;
  pending = 9;
  intervalFn();
  await new Promise(resolve => setImmediate(resolve));
  tree = hooks.render(icon, { size: 20 });
  assert.equal(textOf(findBadge(tree)), '4', 'a hidden document does not poll');

  hidden = false;
  for (const listener of visibilityListeners) listener();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  tree = hooks.render(icon, { size: 20 });
  assert.equal(textOf(findBadge(tree)), '9');

  for (const listener of messageListeners) {
    listener({ origin: 'http://127.0.0.1:3466', data: { type: '1agents:approvals-state', pendingCount: 2, unreadCount: 2, byKind: { process_request: 1, proposal: 1, review: 0, handoff: 0 } } });
  }
  tree = hooks.render(icon, { size: 20 });
  badge = findBadge(tree);
  assert.equal(textOf(badge), '2');
  assert.equal(badge.props['data-unread'], 'true');
  assert.match(badge.props.style.animation, /pulse/);
  assert.match(tree.props.title, /2 条新/);

  for (const listener of messageListeners) {
    listener({ origin: 'http://127.0.0.1:3466', data: { type: '1agents:approvals-state', pendingCount: 120, unreadCount: 0, byKind: {} } });
  }
  tree = hooks.render(icon, { size: 20 });
  assert.equal(textOf(findBadge(tree)), '99+');

  for (const listener of messageListeners) {
    listener({ origin: 'http://evil.example', data: { type: '1agents:approvals-state', pendingCount: 1, unreadCount: 1, byKind: {} } });
    listener({ origin: 'http://127.0.0.1:3466', data: { type: '1agents:approvals-state', pendingCount: 0, unreadCount: 3, byKind: {} } });
  }
  tree = hooks.render(icon, { size: 20 });
  assert.equal(findBadge(tree), undefined);
  assert.equal(tree.props.title, undefined);
});

test('workbench sidebar recovers after hot-enabling oneagents-dsh-a2a and unmounts when hot-disabled', async () => {
  const hooks = hookRenderer();
  const slots = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimerId = 1;
  let hidden = false;
  let sessionStatus = 404;
  let approvalsStatus = 404;
  let sessionFetches = 0;
  let approvalsFetches = 0;
  let now = 10_000;
  const cleanups = [];
  const connectionResetListeners = [];
  const bundle = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  const addMapListener = (map, type, fn) => {
    let set = map.get(type);
    if (!set) map.set(type, set = new Set());
    set.add(fn);
  };
  const removeMapListener = (map, type, fn) => map.get(type)?.delete(fn);
  const RealDate = Date;
  class MockDate extends RealDate {
    static now() { return now; }
  }
  runInNewContext(bundle, {
    AbortController,
    Date: MockDate,
    setInterval: (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: id => { intervals.delete(id); },
    setTimeout: (fn, ms) => { const id = nextTimerId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timeouts.delete(id); },
    location: { origin: 'http://127.0.0.1:3466' },
    window: {
      __ModuleLoader__: { load: mod => { client = mod.factory(() => ({ createElement: (type, props, ...children) => ({ type, props, children }), ...hooks.hooks })); } },
      addEventListener: (type, fn) => addMapListener(windowListeners, type, fn),
      removeEventListener: (type, fn) => removeMapListener(windowListeners, type, fn),
    },
    document: {
      get hidden() { return hidden; },
      addEventListener: (type, fn) => addMapListener(docListeners, type, fn),
      removeEventListener: (type, fn) => removeMapListener(docListeners, type, fn),
      createElement: () => ({ remove() {} }),
      head: { append() {} },
      getElementById: () => null,
    },
    fetch: async url => {
      const path = String(url);
      if (path.includes('/approvals')) {
        approvalsFetches += 1;
        return {
          status: approvalsStatus,
          ok: approvalsStatus >= 200 && approvalsStatus < 300,
          json: async () => ({ totalPending: 0, counts: {} }),
        };
      }
      sessionFetches += 1;
      return {
        status: sessionStatus,
        ok: sessionStatus >= 200 && sessionStatus < 300,
        json: async () => ({ authenticated: true }),
      };
    },
  });
  const ctx = {
    effect: setup => {
      const dispose = setup();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return dispose;
    },
    on: (event, fn) => { if (event === 'connection/reset') connectionResetListeners.push(fn); },
    inject: (_deps, fn) => fn(ctx),
    locale: { register: () => {}, bind: () => key => key },
    slots: {
      entries: key => key === 'conversation.chat.node' ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }] : [],
      inject: (_key, setup) => setup(),
      register: (options, component) => {
        const key = `${options.name}:${options.key ?? options.id}`;
        slots.set(key, { options, component });
        return () => { slots.delete(key); };
      },
    },
    conversation: { blocks: { set: () => {} } },
    sessions: { binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => 'standard' }) } } }), subagentAddress: () => undefined },
    remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => {} },
    uiWorkspace: { openSession: () => {} },
  };
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  };

  client.apply(ctx);
  await flush();
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), false, '404 at boot keeps sidebar unmounted');

  // Exhaust the two initial fast retries ([1000, 3000]) while oneagents-dsh-a2a is still disabled.
  for (let i = 0; i < 2; i += 1) {
    const pending = [...timeouts.entries()];
    assert.equal(pending.length, 1, `retry ${i + 1} scheduled`);
    const [id, { fn }] = pending[0];
    timeouts.delete(id);
    fn();
    await flush();
  }
  assert.equal(timeouts.size, 0, 'initial fast retries exhausted');
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), false);
  // Standby watcher must now be active (interval + focus/visibility listeners).
  const standbyEntries = [...intervals.entries()].filter(([, entry]) => entry.ms === 15_000);
  assert.equal(standbyEntries.length, 1, 'standby probe timer armed after initial retries exhaust');
  const [standbyId, standbyTimer] = standbyEntries[0];
  assert.equal(windowListeners.get('focus')?.size ?? 0, 1, 'focus wake listener armed while unmounted');

  // Standby tick while still 404 performs a single probe and must NOT re-arm the startup retry ladder (S4).
  const fetchesBeforeStandbyMiss = sessionFetches;
  standbyTimer.fn();
  await flush();
  assert.equal(sessionFetches, fetchesBeforeStandbyMiss + 1, 'standby tick issues a single probe');
  assert.equal(timeouts.size, 0, 'standby miss does not re-arm startup retry ladder');

  // Hot-enable oneagents-dsh-a2a in Plugin Manager; next standby tick mounts the sidebar entry.
  sessionStatus = 200;
  approvalsStatus = 200;
  standbyTimer.fn();
  await flush();
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), true, 'hot-enabled workbench mounts automatically');
  assert.equal(intervals.has(standbyId), false, 'standby timer cleared once mounted');
  assert.equal(windowListeners.get('focus')?.size ?? 0, 0, 'focus wake listener removed once mounted');

  // Older host without /approvals (404) while /session is still 200 stays mounted and stops spamming /approvals & /session (S5).
  approvalsStatus = 404;
  const approvalsPoller = [...intervals.values()].find(entry => entry.ms === 10_000);
  assert.ok(approvalsPoller, 'approvals poller active while mounted');
  const fetchesBeforeApprovals404 = sessionFetches;
  const approvalsBefore404 = approvalsFetches;
  approvalsPoller.fn();
  await flush();
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), true, 'stays mounted when /session is still 200');
  assert.equal(approvalsFetches, approvalsBefore404 + 1, 'issues one /approvals poll before marking unsupported');
  assert.equal(sessionFetches, fetchesBeforeApprovals404 + 1, 'checks /session once on first /approvals 404');
  approvalsPoller.fn();
  await flush();
  assert.equal(approvalsFetches, approvalsBefore404 + 1, 'stops polling /approvals once marked unsupported');
  assert.equal(sessionFetches, fetchesBeforeApprovals404 + 1, 'stops re-probing /session on subsequent /approvals 404');

  // Connection reset re-enables approvals polling; hot-disable (both 404) unmounts cleanly and enters standby directly.
  sessionStatus = 200;
  approvalsStatus = 200;
  for (const fn of connectionResetListeners) fn();
  await flush();
  sessionStatus = 404;
  approvalsStatus = 404;
  const approvalsBeforeHotDisable = approvalsFetches;
  approvalsPoller.fn();
  await flush();
  assert.equal(approvalsFetches, approvalsBeforeHotDisable + 1, 'connection/reset re-enables /approvals polling');
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), false, 'hot-disabled workbench unmounts cleanly');
  assert.equal(timeouts.size, 0, 'hot-disable transitions directly into standby without startup retry burst');

  // Wake via window focus after re-enabling.
  sessionStatus = 200;
  approvalsStatus = 200;
  now += 2000;
  for (const fn of [...(windowListeners.get('focus') ?? [])]) fn();
  await flush();
  assert.equal(slots.has('sidebar.panellist:oneagents-a2a-workbench'), true, 'focus wake re-mounts workbench after re-enable');

  for (const dispose of cleanups.reverse()) dispose();
  assert.equal(intervals.size, 0, 'all intervals cleared on dispose');
  assert.equal(timeouts.size, 0, 'all timeouts cleared on dispose');
});
