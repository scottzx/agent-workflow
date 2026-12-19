/**
 * The A2A panel's read path.
 *
 * The panel used to lag for minutes because three things happened at once:
 *
 *  1. every round walked EVERY page of the GLOBAL task list (4 pages, ~4.4 MB), so a round could
 *     not finish inside the poll interval;
 *  2. every round aborted the running one and threw its result away, so a round that was slower
 *     than the interval NEVER landed — the livelock;
 *  3. a failed read was swallowed without a word.
 *
 * These tests pin the fixed contract: one origin-scoped page, a slow round that still lands, a
 * bounded read window with partial settlement, and a task list that can be applied from an SSE
 * snapshot without a round-trip.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createA2ASidebarVisibility } from '../src/a2a-sidebar-visibility.js';

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A minimal session list store, like the one DSH hands to the plugin. */
function createStore(byId = {}) {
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

const taskRow = (overrides = {}) => ({
  jobId: 'job-1',
  title: 'A subtask',
  originSessionId: 'parent-1',
  backendSessionId: 'child-1',
  executionStatus: 'working',
  displayStatus: 'working',
  updatedAt: '2026-12-19T02:00:00Z',
  ...overrides,
});

test('the task list is read in ONE origin-scoped page and never walks the global list', async () => {
  const requested = [];
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: createStore(), active: { getSnapshot: () => 'parent-1' } } },
    {
      pollMs: 0,
      fetchImpl: async url => {
        const u = String(url);
        requested.push(u);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        return { ok: true, status: 200, json: async () => ({ items: [taskRow()], total: 1 }) };
      },
    },
  );
  visibility.start();
  await flush();
  await flush();

  const taskReads = requested.filter(url => url.includes('/tasks?'));
  assert.deepEqual(taskReads, ['/workbench/ui/api/tasks?originSessionId=parent-1&includeDescendants=1&filter=all&limit=200']);
  assert.equal(taskReads.some(url => url.includes('offset=')), false, 'the global list is never paged');
  assert.deepEqual(visibility.getSnapshot().tasks.map(task => task.jobId), ['job-1']);
  visibility.dispose();
});

test('a round that is slower than the poll interval still lands (no livelock)', async () => {
  let reads = 0;
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: createStore(), active: { getSnapshot: () => 'parent-1' } } },
    {
      // A poll interval far shorter than one read: the old reader aborted the running round every
      // tick and threw its result away, so the list NEVER arrived.
      pollMs: 5,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        reads += 1;
        await sleep(40, init.signal);
        return { ok: true, status: 200, json: async () => ({ items: [taskRow()], total: 1 }) };
      },
    },
  );
  visibility.start();
  await sleep(120);
  await flush();

  assert.ok(reads >= 1, 'the read ran');
  assert.deepEqual(visibility.getSnapshot().tasks.map(task => task.jobId), ['job-1'],
    'the slow round landed even though the poll interval was shorter than the read');
  visibility.dispose();
});

test('a burst of refreshes during a slow round still lands the rows (no starvation)', async () => {
  let reads = 0;
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: createStore(), active: { getSnapshot: () => 'parent-1' } } },
    {
      pollMs: 0,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        reads += 1;
        await sleep(80, init.signal);
        return { ok: true, status: 200, json: async () => ({ items: [taskRow()], total: 1 }) };
      },
    },
  );
  visibility.start();
  // An event storm: every 20ms something asks for a fresh read while one is still running.
  const storm = setInterval(() => { void visibility.refresh(); }, 20);
  await sleep(300);
  clearInterval(storm);

  assert.ok(reads >= 1, 'the read ran');
  assert.deepEqual(visibility.getSnapshot().tasks.map(task => task.jobId), ['job-1'],
    'the in-flight round landed even though refreshes kept arriving');
  visibility.dispose();
});
test('one slow endpoint cannot hold the round hostage: the read window bounds it and the rest still settles', async () => {
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: createStore(), active: { getSnapshot: () => 'parent-1' } } },
    {
      pollMs: 0,
      // The task list never answers; the session list does.
      fetchWindowMs: 40,
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: true, sessionIds: ['child-1'], runningSessionIds: [] }) };
        }
        // Never answers on its own: only the read window ends it.
        await new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
  );
  visibility.start();
  await sleep(120);
  await flush();

  assert.equal(visibility.getSnapshot().available, true, 'the half that answered is applied');
  assert.deepEqual([...visibility.getSnapshot().dshSessionIds], ['child-1']);
  assert.equal(visibility.getSnapshot().loading, false, 'the round settles at the read window');
  assert.deepEqual(visibility.getSnapshot().tasks, [], 'the endpoint that timed out contributes nothing');
  visibility.dispose();
});

test('a task list that arrived over SSE is applied without a round-trip', async () => {
  const store = createStore({ 'child-1': { id: 'child-1' } });
  let reads = 0;
  const visibility = createA2ASidebarVisibility(
    { sessions: { list: store, active: { getSnapshot: () => 'parent-1' } } },
    {
      pollMs: 0,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, status: 200, json: async () => ({ available: false, sessionIds: [], runningSessionIds: [] }) };
        }
        reads += 1;
        return { ok: true, status: 200, json: async () => ({ items: [], total: 0 }) };
      },
    },
  );
  visibility.start();
  await flush();
  await flush();
  const readsBefore = reads;

  assert.equal(visibility.applyTasks([taskRow({ jobId: 'job-sse' })]), true);
  await flush();

  assert.deepEqual(visibility.getSnapshot().tasks.map(task => task.jobId), ['job-sse']);
  assert.equal(reads, readsBefore, 'the snapshot did not trigger another read');
  assert.equal(store.getSnapshot().byId['child-1'].origin, 'subagent', 'the projected session is hidden right away');
  assert.equal(store.getSnapshot().byId['child-1'].parentId, 'parent-1');
  visibility.dispose();
});
