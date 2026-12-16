/**
 * Read-only A2A sessions get a per-session isolated `TMPDIR` that the OS sandbox
 * may write, and it never outlives the session.
 *
 * These tests mount the REAL `@1agents/dsh-path-fence` plugin on a structural
 * Cordis host and drive the REAL `DshA2ABackend.prepare()` / `close()`, so they
 * fail when:
 *   - a `read-only` task stops pre-creating/reusing `oneagents-ro-tmp-*`;
 *   - `isolatedTempDir` stops reaching `setPathBoundary`;
 *   - a `read-only` session is granted a writable (`rw`) root again;
 *   - a non-read-only task starts creating an isolated temp dir;
 *   - closing a session stops deleting its dir, or the cleanup starts deleting
 *     anything that is not a strict `oneagents-ro-tmp-*` child of `os.tmpdir()`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply as mountPathFence, resolveEffectiveSessionFence } from '../../dsh-path-fence/dist/index.js';
import { DshA2ABackend } from '../dist/a2a-executor.js';

const allow = async () => ({ kind: 'allow' });

/** A structural Cordis host: sessions, projections, approvals, tools and waterfall listeners. */
function createHost() {
  const sessions = new Map();
  const agents = new Map();
  const listeners = new Map();
  const approvals = [];
  const tools = [];
  const presets = [];
  const ctx = {
    sessions: { get: (id) => sessions.get(id), list: () => [...sessions.values()] },
    sessionProjections: {
      async register(definition) {
        const fold = (session) => {
          let state = definition.init(session.header, 0);
          for (const event of session.events) state = definition.apply(state, event);
          return state;
        };
        return { stateOf: fold, readerFor: (session) => () => fold(session), async dispose() {} };
      },
    },
    approval: {
      requests: approvals,
      outcome: 'allowed-once',
      async request(request) {
        approvals.push(request);
        return ctx.approval.outcome;
      },
    },
    permissionPresets: {
      applied: presets,
      async set(_session, preset) {
        presets.push(preset);
      },
    },
    tools: {
      registered: tools,
      register(tool) {
        tools.push(tool);
        return () => {};
      },
    },
    on(name, listener, options) {
      const list = listeners.get(name) ?? [];
      if (options?.prepend) list.unshift(listener);
      else list.push(listener);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    get(name) {
      if (name === 'pathFence') return ctx.pathFence;
      if (name === 'permissionPresets') return ctx.permissionPresets;
      return undefined;
    },
  };
  return {
    ctx, sessions, agents, approvals, tools, presets, listeners,
    dispatch(name, ...args) {
      const list = listeners.get(name) ?? [];
      assert.ok(list.length > 0, `no listener registered for ${name}`);
      return list[0](...args);
    },
    runTool(session, name, args) {
      return this.dispatch('tools/pre-execute', { name, arguments: args, agent: { session } }, allow);
    },
  };
}

function addSession(host, id, options = {}) {
  const header = { id, cwd: options.cwd };
  if (options.agentPreset !== undefined) header.agentPreset = options.agentPreset;
  const session = {
    id,
    header,
    events: [],
    append(type, data) {
      this.events.push({ type, data });
    },
    snapshotEvents() {
      return this.events;
    },
  };
  host.sessions.set(id, session);
  return session;
}

function addAgent(host, session) {
  const agent = {
    id: session.id,
    session,
    whenIdle: async () => {},
    cancel() {},
    inbox: { remove: () => false },
    ctx: { on: () => () => {} },
  };
  host.agents.set(agent.id, agent);
  return agent;
}

function installSessionController(host) {
  const created = [];
  return {
    created,
    controller: {
      async inspect(id) {
        const session = host.sessions.get(id);
        if (!session) throw new Error(`Session ${id} not found`);
        const { cwd, agentPreset } = session.header;
        return { meta: { id, ...(cwd === undefined ? {} : { cwd }), ...(agentPreset === undefined ? {} : { agentPreset }) } };
      },
      async create(request) {
        const session = addSession(host, `a2a-session-${created.length + 1}`, { cwd: request.cwd, agentPreset: request.agentPreset });
        addAgent(host, session);
        created.push(request);
        return { sessionId: session.id, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) };
      },
      async resolveAgent(id) {
        const agent = host.agents.get(id);
        return agent === undefined ? { error: new Error('DSH Agent is unavailable') } : { agent };
      },
    },
  };
}

/** Session control stub: `close()`/`delete()` reach it only after the temp-dir cleanup. */
const sessionControl = {
  released: [],
  deleted: [],
  async release(sessionId) {
    this.released.push(sessionId);
    return { processReleased: true, acp: true };
  },
  async delete(sessionId) {
    this.deleted.push(sessionId);
    return { processReleased: true, acp: true };
  },
  async status() {
    return { attached: false, activeTurn: false };
  },
};

/** A host with the real path-fence plugin mounted on `ctx.pathFence`. */
async function mountFencedHost(t) {
  const host = createHost();
  const sessions = installSessionController(host);
  host.ctx.sessionController = sessions.controller;
  const unmount = await mountPathFence(host.ctx, {});
  t.after(unmount);
  assert.ok(host.ctx.pathFence, 'the plugin must register ctx.pathFence');
  return host;
}

/** A real fixture directory under `os.tmpdir()`, removed after the test. */
function mkFixture(t, prefix) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('a read-only A2A task pre-creates one isolated temp dir, passes it through and downgrades every grant to ro', async (t) => {
  const host = await mountFencedHost(t);
  const workspace = mkFixture(t, 'cr-a2a-ws-');
  const jobDirectory = mkFixture(t, 'cr-a2a-job-');
  const artifactSpace = mkFixture(t, 'cr-a2a-artifact-');
  const backend = new DshA2ABackend(host.ctx, undefined, sessionControl);

  const target = await backend.prepare({
    cwd: workspace,
    sandboxMode: 'read-only',
    preflight: { jobDirectory, artifactSpace },
  });
  const session = host.sessions.get(target.sessionId);
  const fence = resolveEffectiveSessionFence(host.ctx, session);

  assert.equal(fence.boundary, 'strict');
  // The host applies the read-only permission preset as before.
  assert.deepEqual(host.presets, ['read-only']);

  const isolated = fence.isolatedTempDir;
  assert.equal(typeof isolated, 'string', 'the fence must carry an isolated temp dir');
  assert.match(isolated, /\/oneagents-ro-tmp-[^/]+$/, 'the dir is a dedicated oneagents-ro-tmp-* child');
  assert.ok(isolated.startsWith(`${realpathSync(tmpdir())}/`), 'the dir lives directly under the real os.tmpdir()');
  assert.ok(statSync(isolated).isDirectory(), 'the dir really exists');
  assert.equal(statSync(isolated).mode & 0o777, 0o700, 'the dir is private to the session');

  // The task directories are still granted (so the worker can reach its own job
  // dir), but NOTHING is writable in a read-only session.
  const granted = fence.extraRoots.map((root) => [root.path, root.access]);
  assert.ok(granted.length > 0, 'the task directories are still granted');
  for (const [path, access] of granted) {
    assert.equal(access, 'ro', `${path} must be read-only in a read-only session`);
  }
  assert.ok(granted.some(([path]) => path === realpathSync(jobDirectory)));
  assert.ok(granted.some(([path]) => path === realpathSync(artifactSpace)));

  // 1A still enforces the strict boundary: a host path outside it stays denied.
  // (Read-only itself is enforced by 2A — the OS sandbox — not by 1A, which is a
  // boundary check; this asserts the fence is genuinely live for the session.)
  assert.equal((await host.runTool(session, 'read', { path: '/etc/passwd' })).kind, 'deny');
  assert.equal((await host.runTool(session, 'read', { path: join(workspace, 'x.txt') })).kind, 'allow');
});

test('a second read-only prepare of the same session reuses the same isolated temp dir', async (t) => {
  const host = await mountFencedHost(t);
  const workspace = mkFixture(t, 'cr-a2a-ws-');
  const backend = new DshA2ABackend(host.ctx, undefined, sessionControl);

  const target = await backend.prepare({ cwd: workspace, sandboxMode: 'read-only' });
  const first = resolveEffectiveSessionFence(host.ctx, host.sessions.get(target.sessionId)).isolatedTempDir;
  assert.equal(typeof first, 'string');

  const again = await backend.prepare({ sessionId: target.sessionId, cwd: workspace, sandboxMode: 'read-only' });
  const second = resolveEffectiveSessionFence(host.ctx, host.sessions.get(again.sessionId)).isolatedTempDir;
  assert.equal(second, first, 'a follow-up turn keeps its temp dir instead of leaking a second one');
});

test('a non-read-only A2A task never creates an isolated temp dir', async (t) => {
  const host = await mountFencedHost(t);
  const workspace = mkFixture(t, 'cr-a2a-ws-');
  const jobDirectory = mkFixture(t, 'cr-a2a-job-');
  const backend = new DshA2ABackend(host.ctx, undefined, sessionControl);

  const target = await backend.prepare({ cwd: workspace, preflight: { jobDirectory } });
  const fence = resolveEffectiveSessionFence(host.ctx, host.sessions.get(target.sessionId));

  assert.equal(fence.isolatedTempDir, undefined, 'workspace-write tasks keep the previous behaviour');
  assert.equal(fence.extraRoots.find((root) => root.path === realpathSync(jobDirectory))?.access, 'rw');
});

test('closing a session deletes its isolated temp dir but never a parent or a foreign directory', async (t) => {
  const host = await mountFencedHost(t);
  const workspace = mkFixture(t, 'cr-a2a-ws-');
  const foreign = mkFixture(t, 'cr-a2a-foreign-');
  const backend = new DshA2ABackend(host.ctx, undefined, sessionControl);

  const target = await backend.prepare({ cwd: workspace, sandboxMode: 'read-only' });
  const isolated = resolveEffectiveSessionFence(host.ctx, host.sessions.get(target.sessionId)).isolatedTempDir;
  assert.equal(typeof isolated, 'string');
  assert.ok(existsSync(isolated));

  // A forged / corrupted map entry must never delete anything outside the safe set.
  backend.readonlyTempDirs.set('forged-parent', tmpdir());
  backend.readonlyTempDirs.set('forged-foreign', foreign);
  backend.readonlyTempDirs.set('forged-traversal', join(tmpdir(), '..', 'oneagents-ro-tmp-forged'));

  await backend.close({ sessionId: target.sessionId, agentPreset: 'oneagents-acp-test', cwd: workspace });
  assert.equal(existsSync(isolated), false, 'the session temp dir is removed on close');
  assert.ok(existsSync(realpathSync(tmpdir())), 'the shared temp root survives');
  assert.ok(existsSync(foreign), 'a directory without the prefix survives');

  await backend.close({ sessionId: 'forged-parent', agentPreset: 'oneagents-acp-test' });
  await backend.close({ sessionId: 'forged-foreign', agentPreset: 'oneagents-acp-test' });
  await backend.close({ sessionId: 'forged-traversal', agentPreset: 'oneagents-acp-test' });
  assert.ok(existsSync(realpathSync(tmpdir())), 'closing a forged entry never removes os.tmpdir()');
  assert.ok(existsSync(foreign), 'closing a forged entry never removes a foreign directory');
});

test('a read-only session records its isolated temp dir so a later turn can reuse it', async (t) => {
  const host = await mountFencedHost(t);
  const workspace = mkFixture(t, 'cr-a2a-ws-');
  const backend = new DshA2ABackend(host.ctx, undefined, sessionControl);

  const target = await backend.prepare({ cwd: workspace, sandboxMode: 'read-only' });
  const session = host.sessions.get(target.sessionId);
  const fence = host.ctx.pathFence.getSessionFence(session);
  assert.equal(typeof fence?.isolatedTempDir, 'string');
  assert.equal(
    session.events.filter((event) => String(event.type).startsWith('oneagents/')).length,
    0,
    'must not append unknown oneagents/* events into DSH 0.3 session logs',
  );
  // A follow-up turn reuses the exact same isolated temp dir.
  await backend.prepare({ sessionId: target.sessionId, sandboxMode: 'read-only' });
  assert.equal(host.ctx.pathFence.getSessionFence(session)?.isolatedTempDir, fence?.isolatedTempDir);
});
