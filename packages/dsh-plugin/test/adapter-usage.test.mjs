import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agent as acpAgent } from '@agentclientprotocol/sdk';
import { WebSocketServer } from 'ws';

// Allow running adapter unit tests even when DeepSeek Harness packages are not linked.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      try { return nextResolve(specifier, context); }
      catch { return { url: 'data:text/javascript,export class LlmError extends Error { constructor(m, c) { super(m); this.code = c; } }', shortCircuit: true }; }
    }
    return nextResolve(specifier, context);
  },
});

const { AcpAdapter } = await import('../dist/adapter.js');
const { stream } = await import('../dist/transport.js');

async function collect(adapter, options) {
  const chunks = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

test('leading slash in advertised command names is normalized and usage_update is recorded on capabilities', { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-slash-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.once('listening', r));
  wss.on('connection', ws => {
    let connection;
    const app = acpAgent()
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { '1agents': { version: 1 } } } }))
      .onRequest('session/new', async () => {
        const sessionId = 'remote-slash-1';
        await connection.client.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: '/compact', description: 'Compact context' }] },
        });
        await connection.client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 500,
            size: 100000,
            cost: { amount: 0.01, currency: 'USD' },
            _meta: { usage: { inputTokens: 300, outputTokens: 200 } },
          },
        });
        return { sessionId, configOptions: [] };
      });
    connection = app.connect(stream(ws));
  });
  const registered = new Map();
  const sent = [];
  const local = {
    id: 'dsh-slash-session',
    session: { header: { cwd: directory, agentPreset: 'oneagents-acp-codex' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
    ctx: {
      inject: async (_deps, apply) => {
        apply({
          commands: { register: def => { registered.set(def.name, def); return () => registered.delete(def.name); } },
          effect: () => {},
        });
        return { dispose: async () => {} };
      },
    },
    followup: msg => sent.push(msg),
  };
  const ctx = {
    sessionProjections: { stateOf: (session, key) => key === 'turnBoundary' ? session.boundary : session.header.agentPreset },
    agents: { get: id => id === local.id ? local : undefined },
  };
  const adapter = new AcpAdapter(ctx, {
    serviceUrl: `http://127.0.0.1:${wss.address().port}`,
    agents: ['codex'],
    stateDirectory: directory,
    reconnectAttempts: 1,
    reconnectDelayMs: 1,
  });
  t.after(async () => {
    await adapter.dispose();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(r => wss.close(r));
    rmSync(directory, { recursive: true, force: true });
  });

  const described = await adapter.describe(local);
  assert.equal(registered.has('compact'), true);
  registered.get('compact').handler({ rawInput: ' focus' });
  assert.equal(sent[0].content[0].text, '/compact focus');
  assert.deepEqual(described.usage, {
    used: 500,
    size: 100000,
    cost: { amount: 0.01, currency: 'USD' },
    breakdown: { inputTokens: 300, outputTokens: 200 },
  });
});

test('/usage and /quota prompts intercept locally for Antigravity and fall through for other Agents', { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-usage-'));
  const receivedPrompts = [];
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/agents/agy2/usage') {
      res.statusCode = 200;
      res.end(JSON.stringify({
        supported: true,
        ok: true,
        agent: 'agy2',
        type: 'antigravity',
        plan: 'pro',
        windows: [{ name: '5-hour', usedPct: 30, remainingPct: 70 }],
        formatted: 'Antigravity 配额（agy2） · 套餐：pro\n\n- **5-hour**：剩余 70% · 已用 30%',
      }));
      return;
    }
    if (req.url === '/agents/codex/usage') {
      res.statusCode = 404;
      res.end(JSON.stringify({ supported: false, ok: false, agent: 'codex', type: 'codex', error: 'unsupported' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => {
    let connection;
    const app = acpAgent()
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { '1agents': { version: 1 } } } }))
      .onRequest('session/new', () => ({ sessionId: 'remote-usage-1', configOptions: [] }))
      .onRequest('session/prompt', async ({ params }) => {
        receivedPrompts.push(params.prompt[0]?.text);
        const turnId = params._meta['1agents'].turnId;
        await connection.client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Remote codex reply' },
            _meta: { '1agents': { turnId, sequence: 1 } },
          },
        });
        return { stopReason: 'end_turn' };
      });
    connection = app.connect(stream(ws));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const agyLocal = {
    id: 'dsh-agy2',
    session: { header: { cwd: directory, agentPreset: 'oneagents-acp-agy2' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
    ctx: { inject: async (_deps, apply) => { apply({ commands: { register: () => () => {} }, effect: () => {} }); return { dispose: async () => {} }; } },
    followup: () => {},
  };
  const codexLocal = {
    id: 'dsh-codex',
    session: { header: { cwd: directory, agentPreset: 'oneagents-acp-codex' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
    ctx: { inject: async (_deps, apply) => { apply({ commands: { register: () => () => {} }, effect: () => {} }); return { dispose: async () => {} }; } },
    followup: () => {},
  };
  const ctx = {
    sessionProjections: { stateOf: (session, key) => key === 'turnBoundary' ? session.boundary : session.header.agentPreset },
    agents: { get: id => id === agyLocal.id ? agyLocal : id === codexLocal.id ? codexLocal : undefined },
  };
  const adapter = new AcpAdapter(ctx, {
    serviceUrl: `http://127.0.0.1:${port}`,
    agents: ['agy2', 'codex'],
    stateDirectory: directory,
    reconnectAttempts: 1,
    reconnectDelayMs: 1,
  });
  t.after(async () => {
    await adapter.dispose();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  // Direct adapter.usage() helper works for Antigravity profile and reports unsupported for Codex.
  const direct = await adapter.usage(agyLocal);
  assert.equal(direct.ok, true);
  assert.equal(direct.plan, 'pro');
  const unsupported = await adapter.usage(codexLocal);
  assert.equal(unsupported.supported, false);

  // Antigravity profile: /usage and /quota are answered locally without spawning or prompting agy acp.
  for (const cmd of ['/usage', '/quota']) {
    const chunks = await collect(adapter, {
      provider: '1agents-acp',
      model: 'agy2',
      sessionId: agyLocal.id,
      messages: [{ id: `m-agy-${cmd}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: cmd }] }],
    });
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
    assert.match(text, /Antigravity 配额（agy2）/);
    assert.match(text, /剩余 70%/);
  }
  assert.equal(receivedPrompts.length, 0);

  // Non-Antigravity agent: /usage falls through to remote session/prompt untouched.
  const codexChunks = await collect(adapter, {
    provider: '1agents-acp',
    model: 'codex',
    sessionId: codexLocal.id,
    messages: [{ id: 'm-codex-usage', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/usage' }] }],
  });
  const codexText = codexChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
  assert.equal(codexText, 'Remote codex reply');
  assert.deepEqual(receivedPrompts, ['/usage']);
});

test('DSH 0.3 slash commands skip usage, dedupe normalized names and default input hints', { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-command-compat-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.once('listening', r));
  wss.on('connection', ws => {
    let connection;
    const app = acpAgent()
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { '1agents': { version: 1 } } } }))
      .onRequest('session/new', async () => {
        const sessionId = 'remote-commands-1';
        await connection.client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: '/review', description: 'Review changes', input: { hint: 'Scope' } },
              { name: 'review', description: 'Duplicate review' },
              { name: '/usage', description: 'Usage collides with a DSH host command' },
              { name: 'usage', description: 'Usage collides with a DSH host command' },
              { name: 'model', description: 'Model picker' },
              { name: 'deploy', description: 'Deploy app' },
            ],
          },
        });
        return { sessionId, configOptions: [] };
      });
    connection = app.connect(stream(ws));
  });
  const registered = new Map();
  const registrations = [];
  const sent = [];
  const local = {
    id: 'dsh-command-compat-session',
    session: { header: { cwd: directory, agentPreset: 'oneagents-acp-codex' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
    ctx: {
      inject: async (_deps, apply) => {
        apply({
          commands: {
            register: def => {
              if (registered.has(def.name)) throw new Error(`command "${def.name}" is already registered in this scope`);
              registered.set(def.name, def);
              registrations.push(def.name);
              return () => registered.delete(def.name);
            },
          },
          effect: () => {},
        });
        return { dispose: async () => {} };
      },
    },
    followup: msg => sent.push(msg),
  };
  const ctx = {
    sessionProjections: { stateOf: (session, key) => key === 'turnBoundary' ? session.boundary : session.header.agentPreset },
    agents: { get: id => id === local.id ? local : undefined },
  };
  const adapter = new AcpAdapter(ctx, {
    serviceUrl: `http://127.0.0.1:${wss.address().port}`,
    agents: ['codex'],
    stateDirectory: directory,
    reconnectAttempts: 1,
    reconnectDelayMs: 1,
  });
  t.after(async () => {
    await adapter.dispose();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(r => wss.close(r));
    rmSync(directory, { recursive: true, force: true });
  });

  await adapter.describe(local);
  assert.equal(registrations.filter(name => name === 'review').length, 1);
  assert.equal(registered.get('review').description, 'Review changes');
  assert.deepEqual(registered.get('review').input, { hint: 'Scope' });
  assert.equal(registered.has('usage'), false);
  assert.equal(registered.has('model'), false);
  assert.deepEqual(registered.get('deploy').input, { hint: 'Arguments' });
  // No remote plan was advertised: the session-scoped fallback shadows DSH's global /plan.
  assert.ok(registered.has('plan'));
  assert.deepEqual(registered.get('plan').input, { hint: 'Arguments' });

  registered.get('deploy').handler({ rawInput: 'production' });
  assert.equal(sent.at(-1).content[0].text, '/deploy production');
  registered.get('deploy').handler({ rawInput: '  production' });
  assert.equal(sent.at(-1).content[0].text, '/deploy  production');
  registered.get('plan').handler({ rawInput: ' refactor the module' });
  assert.equal(sent.at(-1).content[0].text, '/plan refactor the module');
});

test('a remote plan advertisement replaces the session-scoped /plan fallback', { timeout: 5000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-acp-plan-override-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.once('listening', r));
  wss.on('connection', ws => {
    let connection;
    const app = acpAgent()
      .onRequest('initialize', () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { '1agents': { version: 1 } } } }))
      .onRequest('session/new', async () => {
        const sessionId = 'remote-plan-1';
        await connection.client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'plan', description: 'Remote plan mode', input: { hint: 'goal' } }],
          },
        });
        return { sessionId, configOptions: [] };
      });
    connection = app.connect(stream(ws));
  });
  const registered = new Map();
  const sent = [];
  const local = {
    id: 'dsh-plan-override-session',
    session: { header: { cwd: directory, agentPreset: 'oneagents-acp-codex' }, boundary: { openTurnStartSeq: null, lastTurn: 0 } },
    ctx: {
      inject: async (_deps, apply) => {
        apply({
          commands: {
            register: def => {
              if (registered.has(def.name)) throw new Error(`command "${def.name}" is already registered in this scope`);
              registered.set(def.name, def);
              return () => registered.delete(def.name);
            },
          },
          effect: () => {},
        });
        return { dispose: async () => {} };
      },
    },
    followup: msg => sent.push(msg),
  };
  const ctx = {
    sessionProjections: { stateOf: (session, key) => key === 'turnBoundary' ? session.boundary : session.header.agentPreset },
    agents: { get: id => id === local.id ? local : undefined },
  };
  const adapter = new AcpAdapter(ctx, {
    serviceUrl: `http://127.0.0.1:${wss.address().port}`,
    agents: ['codex'],
    stateDirectory: directory,
    reconnectAttempts: 1,
    reconnectDelayMs: 1,
  });
  t.after(async () => {
    await adapter.dispose();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(r => wss.close(r));
    rmSync(directory, { recursive: true, force: true });
  });

  await adapter.describe(local);
  assert.equal(registered.get('plan').description, 'Remote plan mode');
  assert.deepEqual(registered.get('plan').input, { hint: 'goal' });
  registered.get('plan').handler({ rawInput: ' ship it' });
  assert.equal(sent.at(-1).content[0].text, '/plan ship it');
});
