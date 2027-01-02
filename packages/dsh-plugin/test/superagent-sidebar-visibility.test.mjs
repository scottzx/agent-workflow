import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  HIDE_A2A_STORAGE_KEY,
  HIDE_SUPERAGENT_STORAGE_KEY,
  createA2ASidebarVisibility,
  isSuperAgentSession,
} from '../src/a2a-sidebar-visibility.js';

async function loadInstallViewOptionsToggle() {
  const entry = fileURLToPath(new URL('../src/a2a-subagent-ui.js', import.meta.url));
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [{
      name: 'stub-react',
      setup(build) {
        build.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }));
        build.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'react-dom', namespace: 'stub-dom' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const createElement = () => null; export const Fragment = Symbol("Fragment"); export const useEffect = () => {}; export const useMemo = fn => fn(); export const useRef = v => ({ current: v }); export const useState = v => [typeof v === "function" ? v() : v, () => {}]; export const useCallback = fn => fn; export default { createElement, Fragment, useEffect, useMemo, useRef, useState, useCallback };',
          loader: 'js',
        }));
        build.onLoad({ filter: /.*/, namespace: 'stub-dom' }, () => ({
          contents: 'export const createPortal = node => node; export default { createPortal };',
          loader: 'js',
        }));
      },
    }],
  });
  const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString('base64');
  const mod = await import(`data:text/javascript;base64,${encoded}`);
  return mod.installViewOptionsToggle;
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function createFakeStore(initialById) {
  let state = { byId: structuredClone(initialById), ids: Object.keys(initialById) };
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    set: next => {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function createMiniDom() {
  class MiniEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.isConnected = true;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k) {
      if (k === 'class') return this.className || null;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.children.push(n);
      }
    }
    remove() {
      this.isConnected = false;
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    click() {
      const event = { preventDefault() {} };
      for (const fn of this.listeners.get('click') ?? []) fn(event);
    }
    querySelectorAll(selector) {
      const out = [];
      const match = el => {
        if (selector === '[role="menu"]') return el.getAttribute('role') === 'menu';
        const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
        if (!attrMatch) return false;
        const val = el.getAttribute(attrMatch[1]);
        if (val === null) return false;
        return attrMatch[2] === undefined ? true : val === attrMatch[2];
      };
      const walk = node => {
        for (const child of node.children) {
          if (match(child)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }
  const body = new MiniEl('body');
  const prevDoc = globalThis.document;
  globalThis.document = {
    body,
    createElement: tag => new MiniEl(tag),
    dispatchEvent: () => true,
  };
  return {
    body,
    makeEl: tag => new MiniEl(tag),
    restore: () => {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    },
  };
}

test('isSuperAgentSession matches resident shells, dsh-superagent presets, and legacy prefixes only', () => {
  const residents = new Set(['session-acp-current', 'session-acp-old-shell']);
  assert.equal(isSuperAgentSession('session-acp-current', { agentPreset: 'oneagents-acp-agy2-pm' }, residents), true);
  assert.equal(isSuperAgentSession('session-acp-old-shell', { agentPreset: 'standard' }, residents), true);
  assert.equal(isSuperAgentSession('session-native-alice', { agentPreset: 'dsh-superagent-superagent' }, residents), true);
  assert.equal(isSuperAgentSession('session-native-bob', { agentPreset: 'dsh-superagent-router' }, residents), true);
  assert.equal(isSuperAgentSession('session-native-person', { agentPreset: 'dsh-superagent-person' }, residents), true);
  assert.equal(isSuperAgentSession('session-native-worker', { agentPreset: 'dsh-superagent-worker' }, residents), true);
  assert.equal(isSuperAgentSession('orchestrator-abc123', {}, residents), true);
  assert.equal(isSuperAgentSession('person-def456', {}, residents), true);
  assert.equal(isSuperAgentSession('superagent-legacy', {}, residents), true);
  assert.equal(isSuperAgentSession('worker-legacy', {}, residents), true);
  assert.equal(isSuperAgentSession('session-ordinary-user', { agentPreset: 'standard', title: 'Alice' }, residents), false);
});

test('orthogonal A2A and SuperAgent visibility filters restore original fields cleanly and include rotated old shells', async () => {
  const store = createFakeStore({
    'session-ordinary': { title: 'My Chat', agentPreset: 'standard' },
    'session-a2a-child': { title: 'Child', agentPreset: 'standard', blank: true },
    'session-sa-new': { title: 'PM', agentPreset: 'oneagents-acp-agy2-pm' },
    'session-sa-old': { title: 'PM (old)', agentPreset: 'standard' },
    'session-both': { title: 'Both', agentPreset: 'dsh-superagent-superagent', blank: true },
    'person-seat': { title: 'You', agentPreset: 'dsh-superagent-person' },
  });
  const storage = createMemoryStorage();
  const vis = createA2ASidebarVisibility(
    { sessions: { list: store } },
    {
      storage,
      pollMs: 0,
      originSessionId: () => 'parent-1',
      fetchImpl: async url => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, json: async () => ({ available: true, sessionIds: ['session-a2a-child', 'session-both'], runningSessionIds: [] }) };
        }
        if (u.startsWith('/workbench/ui/api/tasks')) {
          return {
            ok: true,
            json: async () => ({
              items: [
                { jobId: 'j1', originSessionId: 'parent-1', backendSessionId: 'session-a2a-child', displayStatus: 'completed', updatedAt: '2027-01-01T00:00:00.000Z' },
                { jobId: 'j2', originSessionId: 'parent-1', backendSessionId: 'session-both', displayStatus: 'completed', updatedAt: '2027-01-01T00:00:00.000Z' },
              ],
              total: 2,
            }),
          };
        }
        if (u === '/workbench/ui/api/logical-sessions?resident=true&limit=200') {
          return {
            ok: true,
            json: async () => ({
              total: 1,
              sessions: [{
                logicalSessionId: 'sa-pm-1',
                kind: 'resident',
                status: 'active',
                currentShell: { sessionId: 'session-sa-new', host: 'dsh-local', boundAt: '2027-01-01T00:00:00.000Z' },
                shells: [
                  { sessionId: 'session-sa-old', host: 'dsh-local', boundAt: '2026-12-30T00:00:00.000Z', retiredAt: '2027-01-01T00:00:00.000Z', archived: true },
                  { sessionId: 'session-sa-new', host: 'dsh-local', boundAt: '2027-01-01T00:00:00.000Z' },
                ],
              }],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    },
  );

  vis.start();
  await new Promise(resolve => setTimeout(resolve, 25));

  let byId = store.getSnapshot().byId;
  assert.equal(byId['session-ordinary'].origin, undefined);
  assert.equal(byId['session-a2a-child'].origin, 'subagent');
  assert.equal(byId['session-a2a-child'].parentId, 'parent-1');
  assert.equal(byId['session-a2a-child'].blank, false);
  assert.equal(byId['session-sa-new'].origin, 'subagent');
  assert.equal(byId['session-sa-old'].origin, 'subagent');
  assert.equal(byId['person-seat'].origin, 'subagent');
  assert.equal(byId['session-both'].origin, 'subagent');
  assert.equal(byId['session-both'].parentId, 'parent-1');
  assert.equal(byId['session-both'].blank, false);

  // Turn off A2A hiding only: A2A-only child returns, `session-both` stays hidden for SuperAgent
  // while its A2A-derived parentId/blank are restored to original values.
  vis.setEnabled(false);
  assert.equal(storage.getItem(HIDE_A2A_STORAGE_KEY), 'false');
  byId = store.getSnapshot().byId;
  assert.equal(byId['session-a2a-child'].origin, undefined);
  assert.equal(byId['session-a2a-child'].parentId, undefined);
  assert.equal(byId['session-a2a-child'].blank, true);
  assert.equal(byId['session-sa-new'].origin, 'subagent');
  assert.equal(byId['session-sa-old'].origin, 'subagent');
  assert.equal(byId['session-both'].origin, 'subagent');
  assert.equal(byId['session-both'].parentId, undefined);
  assert.equal(byId['session-both'].blank, true);

  // Turn off SuperAgent hiding too: everything returns to its exact original state.
  vis.setSuperAgentEnabled(false);
  assert.equal(storage.getItem(HIDE_SUPERAGENT_STORAGE_KEY), 'false');
  byId = store.getSnapshot().byId;
  assert.equal(byId['session-sa-new'].origin, undefined);
  assert.equal(byId['session-sa-old'].origin, undefined);
  assert.equal(byId['person-seat'].origin, undefined);
  assert.equal(byId['session-both'].origin, undefined);

  // Turn SuperAgent back on while A2A stays off.
  vis.setSuperAgentEnabled(true);
  byId = store.getSnapshot().byId;
  assert.equal(byId['session-a2a-child'].origin, undefined);
  assert.equal(byId['session-sa-new'].origin, 'subagent');
  assert.equal(byId['session-sa-old'].origin, 'subagent');
  assert.equal(byId['session-both'].origin, 'subagent');

  vis.dispose();
  assert.equal(store.getSnapshot().byId['session-sa-new'].origin, undefined);
});

test('logical-sessions 404 degrades silently while preset and prefix fallbacks keep working', async () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const store = createFakeStore({
      'session-ordinary': { agentPreset: 'standard' },
      'person-abc': { agentPreset: 'dsh-superagent-person' },
      'orchestrator-xyz': { agentPreset: 'standard' },
    });
    const vis = createA2ASidebarVisibility(
      { sessions: { list: store } },
      {
        storage: createMemoryStorage(),
        pollMs: 0,
        fetchImpl: async url => {
          const u = String(url);
          if (u === '/workbench/ui/api/dsh/sessions') {
            return { ok: true, json: async () => ({ available: true, sessionIds: [], runningSessionIds: [] }) };
          }
          if (u.startsWith('/workbench/ui/api/tasks')) {
            return { ok: true, json: async () => ({ items: [], total: 0 }) };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        },
      },
    );
    vis.start();
    await vis.refresh();
    assert.equal(warnings.some(w => w.includes('logical-sessions')), false);
    assert.equal(store.getSnapshot().byId['person-abc'].origin, 'subagent');
    assert.equal(store.getSnapshot().byId['orchestrator-xyz'].origin, 'subagent');
    assert.equal(store.getSnapshot().byId['session-ordinary'].origin, undefined);
    vis.dispose();
  } finally {
    console.warn = origWarn;
  }
});

test('installViewOptionsToggle renders SuperAgent options and handles legacy mocks without setSuperAgentEnabled', async () => {
  const installViewOptionsToggle = await loadInstallViewOptionsToggle();
  const dom = createMiniDom();
  try {
    const menu = dom.makeEl('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('class', 'Kjh-qa_viewOptionsMenu');
    dom.body.append(menu);

    const calls = [];
    let state = { enabled: true, localSessionCount: 2, superAgentEnabled: true, superAgentSessionCount: 3 };
    const listeners = new Set();
    const emit = () => { for (const fn of listeners) fn(state); };
    const fullVis = {
      getSnapshot: () => state,
      subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
      setEnabled: next => { calls.push(['a2a', next]); state = { ...state, enabled: next }; emit(); },
      setSuperAgentEnabled: next => { calls.push(['sa', next]); state = { ...state, superAgentEnabled: next }; emit(); },
    };
    const t = key => key;
    const disposeFull = installViewOptionsToggle(fullVis, t);
    const saShow = menu.querySelector('[data-sa-vo-option="show"]');
    const saHide = menu.querySelector('[data-sa-vo-option="hide"]');
    assert.ok(saShow && saHide);
    assert.equal(saHide.getAttribute('aria-checked'), 'true');
    assert.equal(saShow.getAttribute('aria-checked'), 'false');
    saShow.click();
    assert.deepEqual(calls, [['sa', false]]);
    assert.equal(saHide.getAttribute('aria-checked'), 'false');
    assert.equal(saShow.getAttribute('aria-checked'), 'true');
    disposeFull();

    // Legacy mock without setSuperAgentEnabled omits SuperAgent group cleanly.
    const legacyMenu = dom.makeEl('div');
    legacyMenu.setAttribute('role', 'menu');
    legacyMenu.setAttribute('class', 'Kjh-qa_viewOptionsMenu');
    dom.body.append(legacyMenu);
    const disposeLegacy = installViewOptionsToggle({
      getSnapshot: () => ({ enabled: true, localSessionCount: 0 }),
      subscribe: () => () => {},
      setEnabled: () => {},
    }, t);
    assert.ok(legacyMenu.querySelector('[data-a2a-vo-option="hide"]'));
    assert.equal(legacyMenu.querySelector('[data-sa-vo-option="hide"]'), null);
    disposeLegacy();
  } finally {
    dom.restore();
  }
});

test('logical-sessions kind=a2a hides cold/rotated A2A worker shells, preserves parentId, and stays orthogonal to SuperAgent', async () => {
  const store = createFakeStore({
    'session-ordinary': { title: 'My Chat', agentPreset: 'standard' },
    'worker-old-shell': { title: 'Old Worker', agentPreset: 'standard' },
    'worker-new-shell': { title: 'New Worker', agentPreset: 'standard' },
    'session-sa-pm': { title: 'PM', agentPreset: 'dsh-superagent-superagent' },
  });
  const vis = createA2ASidebarVisibility(
    { sessions: { list: store } },
    {
      storage: createMemoryStorage(),
      pollMs: 0,
      fetchImpl: async url => {
        const u = String(url);
        if (u === '/workbench/ui/api/dsh/sessions') {
          return { ok: true, json: async () => ({ available: true, sessionIds: [], runningSessionIds: [] }) };
        }
        if (u.startsWith('/workbench/ui/api/tasks')) {
          return { ok: true, json: async () => ({ items: [], total: 0 }) };
        }
        if (u === '/workbench/ui/api/logical-sessions?resident=true&limit=200') {
          return { ok: true, json: async () => ({ total: 0, sessions: [] }) };
        }
        if (u === '/workbench/ui/api/logical-sessions?kind=a2a&limit=200') {
          return {
            ok: true,
            json: async () => ({
              total: 1,
              sessions: [{
                logicalSessionId: 'a2a:job-cold-1',
                kind: 'a2a',
                a2a: { jobId: 'job-cold-1', originSessionId: 'session-sa-pm', agentPreset: 'standard' },
                status: 'active',
                currentShell: { sessionId: 'worker-new-shell', host: 'local', boundAt: '2027-01-02T00:00:00.000Z' },
                shells: [
                  { sessionId: 'worker-old-shell', host: 'local', boundAt: '2027-01-01T00:00:00.000Z', retiredAt: '2027-01-02T00:00:00.000Z', archived: true, rotatedOutTo: 'worker-new-shell' },
                  { sessionId: 'worker-new-shell', host: 'local', boundAt: '2027-01-02T00:00:00.000Z' },
                ],
              }],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    },
  );

  vis.start();
  await new Promise(resolve => setTimeout(resolve, 25));

  const byId = store.getSnapshot().byId;
  assert.equal(byId['session-ordinary'].origin, undefined);
  assert.equal(byId['worker-old-shell'].origin, 'subagent');
  assert.equal(byId['worker-old-shell'].parentId, 'session-sa-pm');
  assert.equal(byId['worker-new-shell'].origin, 'subagent');
  assert.equal(byId['worker-new-shell'].parentId, 'session-sa-pm');
  assert.equal(byId['session-sa-pm'].origin, 'subagent');

  // Toggle SuperAgent off: PM returns, A2A worker shells remain hidden.
  vis.setSuperAgentEnabled(false);
  assert.equal(store.getSnapshot().byId['session-sa-pm'].origin, undefined);
  assert.equal(store.getSnapshot().byId['worker-old-shell'].origin, 'subagent');
  assert.equal(store.getSnapshot().byId['worker-new-shell'].origin, 'subagent');

  // Toggle A2A off too: everything restores cleanly.
  vis.setEnabled(false);
  assert.equal(store.getSnapshot().byId['worker-old-shell'].origin, undefined);
  assert.equal(store.getSnapshot().byId['worker-old-shell'].parentId, undefined);
  assert.equal(store.getSnapshot().byId['worker-new-shell'].origin, undefined);
  vis.dispose();
});
