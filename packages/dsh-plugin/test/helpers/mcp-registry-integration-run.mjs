/** Runs apply(ctx) and AcpAdapter MCP-registry integration checks under the host shim. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as acpAgent } from '@agentclientprotocol/sdk';
import { WebSocketServer } from 'ws';

await register(new URL('./hot-reload-host-hooks.mjs', import.meta.url));
const [{ apply, ACP_MCP_SERVICE_NAME }, { AcpAdapter }, { stream }, { AcpMcpServerRegistry }] = await Promise.all([
  import('../../dist/index.js'),
  import('../../dist/adapter.js'),
  import('../../dist/transport.js'),
  import('../../dist/mcp-registry.js'),
]);

function createCordisLikeHost() {
  const services = new Map();
  const injectors = [];
  const effects = [];
  const routes = new Map();
  const tools = new Map();
  const presets = new Map();
  let registeredAdapter;

  function runInjector(entry) {
    if (entry.disposeScope) return;
    if (!entry.deps.every(dep => services.has(dep))) return;
    const scopeEffects = [];
    const subCtx = {
      effect(fn) {
        const result = fn();
        if (typeof result === 'function') scopeEffects.push(result);
      },
      get(key) { return services.get(key); },
    };
    for (const dep of entry.deps) subCtx[dep] = services.get(dep);
    entry.fn(subCtx);
    entry.disposeScope = () => {
      for (const stop of [...scopeEffects].reverse()) stop();
      scopeEffects.length = 0;
    };
  }

  function reconcile() {
    for (const entry of injectors) {
      const ready = entry.deps.every(dep => services.has(dep));
      if (ready && !entry.disposeScope) {
        runInjector(entry);
      } else if (!ready && entry.disposeScope) {
        const dispose = entry.disposeScope;
        entry.disposeScope = undefined;
        dispose();
      }
    }
  }

  const ctx = {
    get(key) { return services.get(key); },
    provide(key, value) {
      services.set(key, value);
      ctx[key] = value;
      reconcile();
    },
    reflect: {
      provide(key, value) {
        services.set(key, value);
        ctx[key] = value;
        reconcile();
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (services.get(key) === value) {
            services.delete(key);
            delete ctx[key];
            reconcile();
          }
        };
      },
    },
    inject(deps, fn) {
      const entry = { deps: [...deps], fn, disposeScope: undefined };
      injectors.push(entry);
      runInjector(entry);
      return () => {
        const index = injectors.indexOf(entry);
        if (index >= 0) injectors.splice(index, 1);
        if (entry.disposeScope) {
          const dispose = entry.disposeScope;
          entry.disposeScope = undefined;
          dispose();
        }
      };
    },
    on() { return () => {}; },
    effect(run) {
      const result = run();
      if (typeof result === 'function') effects.push(result);
      else if (result && typeof result.then === 'function') {
        effects.push(async () => {
          const disposer = await result;
          if (typeof disposer === 'function') await disposer();
        });
      }
    },
    llm: {
      registerAdapter(_providers, adapter) {
        registeredAdapter = adapter;
        return () => { if (registeredAdapter === adapter) registeredAdapter = undefined; };
      },
    },
    webServer: {
      port: 19999,
      protocol: 'http:',
      register(route) {
        const key = `${route.kind}:${route.path}`;
        routes.set(key, route);
        return () => { routes.delete(key); };
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => { tools.delete(tool.name); };
      },
    },
    agentPresets: {
      async register(definition) {
        presets.set(definition.id, definition);
        return () => { presets.delete(definition.id); };
      },
    },
    sessionController: { async resolveAgent() { return { error: new Error('unused') }; } },
  };

  return {
    ctx,
    get adapter() { return registeredAdapter; },
    async disposePlugin() {
      for (const stop of [...effects].reverse()) await stop();
      effects.length = 0;
    },
  };
}

const scenario = process.argv[2];
const root = mkdtempSync(join(tmpdir(), 'acp-mcp-integration-'));
process.env.DSH_HOME = join(root, 'dsh-home');
process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC = '1';
process.env.DSH_ACP_ARCHIVE_SWEEP_MS = '0';

try {
  if (scenario === 'cordis-lifecycle') {
    const pluginInput = {
      serviceMode: 'external',
      serviceUrl: 'http://127.0.0.1:9/',
      agents: ['agy2'],
      stateDirectory: join(root, 'sessions'),
      diagnosticsDirectory: join(root, 'diagnostics'),
    };

    // Order 1: external plugin calls ctx.inject BEFORE oneagents-acp starts (without input.a2a).
    const host1 = createCordisLikeHost();
    let registrations = 0;
    let disposals = 0;
    host1.ctx.inject([ACP_MCP_SERVICE_NAME], acpCtx => {
      acpCtx.effect(() => {
        registrations += 1;
        const dispose = acpCtx[ACP_MCP_SERVICE_NAME].register({
          id: 'dreammate-node',
          resolve: ({ agent }) => ({
            type: 'stdio',
            name: 'dreammate-node',
            command: process.execPath,
            args: ['/abs/acp-mcp-stdio.js', '--agent', 'http://127.0.0.1:36908'],
            env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }, { name: 'TEST_AGENT', value: agent }],
          }),
        });
        return () => {
          disposals += 1;
          dispose();
        };
      });
    });
    assert.equal(registrations, 0);

    await apply(host1.ctx, pluginInput);
    assert.equal(registrations, 1);
    const resolved1 = await host1.adapter.mcpServersFor({
      sessionId: 'sess-order-1',
      agent: 'agy2',
      cwd: root,
      lifecycle: 'new',
    });
    assert.deepEqual(resolved1.map(server => server.name), ['oneagents-conversation', 'dreammate-node']);
    assert.equal('type' in resolved1[0], false);
    assert.deepEqual(resolved1[1].env, [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'TEST_AGENT', value: 'agy2' },
    ]);

    // Hot reload: unloading withdraws oneagentsAcpMcp and disposes external hook; remount re-attaches once.
    await host1.disposePlugin();
    assert.equal(disposals, 1);
    assert.equal(host1.ctx.get(ACP_MCP_SERVICE_NAME), undefined);

    await apply(host1.ctx, pluginInput);
    assert.equal(registrations, 2);
    const resolvedReload = await host1.adapter.mcpServersFor({
      sessionId: 'sess-reload',
      agent: 'agy2',
      cwd: root,
      lifecycle: 'restore',
    });
    assert.deepEqual(resolvedReload.map(server => server.name), ['oneagents-conversation', 'dreammate-node']);
    await host1.disposePlugin();
    assert.equal(disposals, 2);

    // Order 2: oneagents-acp starts BEFORE external plugin calls ctx.inject (with input.a2a enabled).
    const host2 = createCordisLikeHost();
    await apply(host2.ctx, {
      ...pluginInput,
      stateDirectory: join(root, 'sessions-2'),
      diagnosticsDirectory: join(root, 'diagnostics-2'),
      a2a: {
        token: 'test-placeholder-token',
        stateDirectory: join(root, 'a2a'),
        publicUrl: 'http://127.0.0.1:9',
        workbench: { url: 'http://127.0.0.1:9/workbench' },
      },
    });
    let lateActive = false;
    host2.ctx.inject([ACP_MCP_SERVICE_NAME], acpCtx => {
      acpCtx.effect(() => {
        lateActive = true;
        return acpCtx[ACP_MCP_SERVICE_NAME].register({
          id: 'dreammate-node',
          resolve: () => ({ name: 'dreammate-node', command: '/abs/dreammate', args: [], env: [] }),
        });
      });
    });
    assert.equal(lateActive, true);
    const resolvedWithA2A = await host2.adapter.mcpServersFor({
      sessionId: 'sess-with-a2a',
      agent: 'agy2',
      cwd: root,
      lifecycle: 'new',
    });
    assert.deepEqual(resolvedWithA2A.map(server => server.name), ['oneagents-conversation', 'dreammate-node']);
    await host2.disposePlugin();

    console.log(JSON.stringify({ ok: true, scenario, registrations, disposals, withoutA2A: resolved1.map(server => server.name), withA2A: resolvedWithA2A.map(server => server.name) }));
  } else if (scenario === 'adapter-wire') {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise(resolve => wss.once('listening', resolve));
    const received = [];
    const sockets = new Set();

    wss.on('connection', ws => {
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      const app = acpAgent()
        .onRequest('initialize', () => ({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, _meta: { '1agents': { version: 1 } } },
        }))
        .onRequest('session/new', ({ params }) => {
          received.push({ method: 'session/new', mcpServers: params.mcpServers });
          return { sessionId: 'remote-1', configOptions: [] };
        })
        .onRequest('session/load', ({ params }) => {
          received.push({ method: 'session/load', mcpServers: params.mcpServers });
          return { configOptions: [] };
        });
      app.connect(stream(ws));
    });

    const local = {
      id: 'dsh-sess-wire',
      session: { header: { cwd: root, agentPreset: 'oneagents-acp-agy2' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
      ctx: {
        inject: async (_deps, fn) => {
          fn({ commands: { register: () => () => {} }, effect: () => {} });
          return { dispose: async () => {} };
        },
      },
      followup: () => {},
    };
    const ctx = {
      sessionProjections: { stateOf: (session, key) => (key === 'turnBoundary' ? session.boundary : session.header.agentPreset) },
      agents: { get: id => (id === local.id ? local : undefined) },
      approval: { request: async () => 'allowed-once' },
      userQuestions: { ask: async () => ({ answers: [] }) },
    };
    const adapter = new AcpAdapter(ctx, {
      serviceUrl: `http://127.0.0.1:${wss.address().port}`,
      agents: ['agy2'],
      stateDirectory: root,
      reconnectAttempts: 1,
      reconnectDelayMs: 1,
    });

    try {
      const registry = new AcpMcpServerRegistry();
      const seenContexts = [];
      registry.register({
        id: 'dreammate-node',
        async resolve(sessionCtx) {
          seenContexts.push(sessionCtx);
          return {
            type: 'stdio',
            name: 'dreammate-node',
            command: process.execPath,
            args: ['/abs/acp-mcp-stdio.js', '--lifecycle', sessionCtx.lifecycle],
            env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
          };
        },
      });
      adapter.mcpServersFor = sessionCtx => registry.resolveAll(sessionCtx);

      await adapter.describe(local);
      assert.equal(received.length, 1);
      assert.equal(received[0].method, 'session/new');
      assert.equal('type' in received[0].mcpServers[0], false);
      assert.deepEqual(received[0].mcpServers[0].args, ['/abs/acp-mcp-stdio.js', '--lifecycle', 'new']);

      for (const ws of sockets) ws.close();
      await new Promise(resolve => setTimeout(resolve, 30));

      await adapter.describe(local);
      assert.equal(received.length, 2);
      assert.equal(received[1].method, 'session/load');
      assert.deepEqual(received[1].mcpServers[0].args, ['/abs/acp-mcp-stdio.js', '--lifecycle', 'restore']);
      assert.deepEqual(seenContexts, [
        { sessionId: 'dsh-sess-wire', agent: 'agy2', cwd: root, lifecycle: 'new' },
        { sessionId: 'dsh-sess-wire', agent: 'agy2', cwd: root, lifecycle: 'restore' },
      ]);
      console.log(JSON.stringify({ ok: true, scenario, methods: received.map(r => r.method) }));
    } finally {
      await adapter.dispose();
      for (const ws of wss.clients) ws.terminate();
      await new Promise(resolve => wss.close(resolve));
    }
  } else {
    throw new Error(`Unknown integration scenario: ${scenario}`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
