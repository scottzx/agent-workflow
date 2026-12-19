/**
 * The workbench panel's event stream.
 *
 * The panel used to learn about a new A2A task only from its NEXT poll, so a task that started
 * right after a poll waited for the whole interval — minutes, once the read itself was slow. The
 * panel now subscribes to the gateway's read-only SSE stream and reads on every task update.
 *
 * These tests mount the built client bundle in a sandbox with a fake `EventSource` and pin:
 *  1. the stream is opened for the session the window is showing;
 *  2. `task_updated` triggers an immediate read;
 *  3. `snapshot` applies the task rows without a round-trip;
 *  4. `resync_required` triggers a full re-read;
 *  5. unmounting closes the stream.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

/** A minimal DSH session list store. */
function createStore(byId) {
  const state = { ids: Object.keys(byId), byId };
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    update: recipe => {
      const draft = structuredClone(state);
      recipe(draft);
      state.ids = draft.ids;
      state.byId = draft.byId;
      for (const fn of listeners) fn();
    },
    set: next => {
      state.ids = next.ids;
      state.byId = next.byId;
      for (const fn of listeners) fn();
    },
  };
}

/** Mount the built client bundle with a fake EventSource and record every read. */
function mountPanel({ byId = {}, sessionId = 'coach-a' } = {}) {
  const sources = [];
  const taskReads = [];
  const connectionResets = [];
  let sessionStatus = 200;
  const store = createStore(byId);
  const bundle = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8');
  let client;
  const FakeEventSource = class {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      sources.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    close() { this.closed = true; }
    emit(type, data) {
      for (const fn of this.listeners.get(type) ?? []) fn({ type, data: JSON.stringify(data) });
    }
  };
  runInNewContext(bundle, {
    AbortController,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    location: { origin: 'http://127.0.0.1:3466' },
    EventSource: FakeEventSource,
    window: {
      __ModuleLoader__: { load: mod => { client = mod.factory(() => ({ createElement: (type, props, ...children) => ({ type, props, children }) })); } },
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
      if (path.includes('/api/tasks')) {
        taskReads.push(path);
        return { ok: true, status: 200, json: async () => ({ items: [], total: 0 }) };
      }
      if (path === '/workbench/ui/api/dsh/sessions') {
        return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
      }
      if (path.includes('/api/approvals')) {
        return { ok: true, status: 200, json: async () => ({ totalPending: 0, counts: {} }) };
      }
      return { ok: sessionStatus === 200, status: sessionStatus, json: async () => ({ authenticated: true }) };
    },
  });
  const ctx = {
    effect: setup => setup(),
    on: (event, fn) => { if (event === 'connection/reset') connectionResets.push(fn); },
    inject: (_deps, fn) => fn(ctx),
    locale: { register: () => {}, bind: () => key => key },
    slots: {
      entries: key => (key === 'conversation.chat.node'
        ? [{ options: { key: 'assistant-step', priority: 0 }, locale: 'conversation', inject: () => ({ hooks: { presentation: {} } }), component: () => null }]
        : []),
      inject: (_key, setup) => setup(),
      register: () => () => {},
    },
    conversation: { blocks: { set: () => {} } },
    sessions: {
      list: store,
      active: { getSnapshot: () => sessionId },
      binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => 'standard' }) } } }),
      subagentAddress: () => undefined,
    },
    remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
    commandUi: { register: () => {} },
    uiWorkspace: { openSession: () => {} },
  };
  client.apply(ctx);
  return {
    sources,
    taskReads,
    store,
    ctx,
    disableWorkbench() { sessionStatus = 404; },
    resetConnection() { for (const fn of connectionResets) fn(); },
  };
}

test('the panel opens the gateway event stream for the session the window is showing', async () => {
  const { sources } = mountPanel({ sessionId: 'coach-a' });
  await flush();
  await flush();
  await flush();

  assert.equal(sources.length, 1, 'the panel subscribes to the event stream once it is mounted');
  assert.equal(sources[0].url, '/workbench/ui/api/events?originSessionId=coach-a');
});

test('a task_updated frame triggers an immediate read of the task list', async () => {
  const { sources, taskReads } = mountPanel();
  await flush();
  await flush();
  await flush();
  const before = taskReads.length;

  sources[0].emit('task_updated', { jobId: 'job-1', originSessionId: 'coach-a' });
  await flush();
  await flush();
  await flush();

  assert.ok(taskReads.length > before, 'the frame triggers a read instead of waiting for the next poll');
  assert.equal(taskReads.at(-1)?.includes('/api/tasks?'), true);
});

test('a snapshot frame applies its task rows without another read', async () => {
  const { sources, taskReads, store } = mountPanel({
    byId: { 'child-1': { id: 'child-1', title: 'A2A child' } },
  });
  await flush();
  await flush();
  await flush();
  const before = taskReads.length;

  sources[0].emit('snapshot', {
    cursor: 7,
    activeTaskCount: 1,
    pendingApprovalCount: 0,
    tasks: [{
      jobId: 'job-sse',
      title: 'A subtask',
      originSessionId: 'coach-a',
      backendSessionId: 'child-1',
      executionStatus: 'working',
      displayStatus: 'working',
      updatedAt: '2026-12-19T02:00:00Z',
    }],
  });
  await flush();
  await flush();

  assert.equal(taskReads.length, before, 'the snapshot does not trigger a round-trip');
  assert.equal(store.getSnapshot().byId['child-1'].origin, 'subagent',
    'the task from the snapshot is projected right away');
  assert.equal(store.getSnapshot().byId['child-1'].parentId, 'coach-a');
});

test('a resync_required frame triggers a full re-read', async () => {
  const { sources, taskReads } = mountPanel();
  await flush();
  await flush();
  await flush();
  const before = taskReads.length;

  sources[0].emit('resync_required', { cursor: 3, reason: 'cursor_expired' });
  await flush();
  await flush();
  await flush();

  assert.ok(taskReads.length > before, 'a resync re-reads the task list');
});

test('unmounting the panel closes the event stream', async () => {
  const panel = mountPanel();
  await flush();
  await flush();
  await flush();
  assert.equal(panel.sources.length, 1);
  assert.equal(panel.sources[0].closed, false);

  // The host row is disabled: the next probe answers 404 and the panel unmounts.
  panel.disableWorkbench();
  panel.resetConnection();
  await flush();
  await flush();
  await flush();

  assert.equal(panel.sources[0].closed, true, 'the stream is closed when the panel unmounts');
});
