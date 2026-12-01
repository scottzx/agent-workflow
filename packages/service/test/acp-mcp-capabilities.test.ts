import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { client } from '@agentclientprotocol/sdk';
import { AcpState } from '../src/acp-state.js';
import {
  attachAcpConnection,
  HTTP_MCP_CAPABLE_AGENTS,
  mcpCapabilitiesForAgent,
  webSocketStream,
  type RuntimeBackend,
} from '../src/acp-connection.js';

const AGENTS = ['antigravity', 'claude', 'codex', 'grok-build'] as const;

function workspace(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'acp-mcp-caps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'profiles.json');
  const write = (body: unknown) => writeFileSync(file, JSON.stringify(body));
  const options = { file, env: { HOME: home }, agents: [...AGENTS] };
  return { home, file, write, options };
}

test('HTTP_MCP_CAPABLE_AGENTS covers exactly the proven built-in Agents', () => {
  assert.deepEqual([...HTTP_MCP_CAPABLE_AGENTS].sort(), ['antigravity', 'claude', 'codex']);
});

test('mcpCapabilitiesForAgent advertises http only for capable built-in Agents', t => {
  const f = workspace(t);
  for (const agent of ['antigravity', 'claude', 'codex']) {
    assert.deepEqual(mcpCapabilitiesForAgent(agent, f.options), { http: true, sse: false }, `${agent} must be HTTP-capable`);
  }
  for (const agent of ['grok-build', 'gemini', 'cursor', 'unknown-agent']) {
    assert.deepEqual(mcpCapabilitiesForAgent(agent, f.options), { http: false, sse: false }, `${agent} must stay stdio`);
  }
});

test('mcpCapabilitiesForAgent follows the real underlying Agent of a custom profile', t => {
  const f = workspace(t);
  f.write({ profiles: {
    agy2: { agent: 'antigravity' },
    'codex-temp': { agent: 'grok-build' },
    'claude-work': { agent: 'claude' },
  } });
  // A wrapper that launches antigravity keeps the 0-child-process HTTP path.
  assert.deepEqual(mcpCapabilitiesForAgent('agy2', f.options), { http: true, sse: false });
  assert.deepEqual(mcpCapabilitiesForAgent('claude-work', f.options), { http: true, sse: false });
  // A profile named like a capable Agent but wrapping another must stay stdio (zero false positives).
  assert.deepEqual(mcpCapabilitiesForAgent('codex-temp', f.options), { http: false, sse: false });
  // An unknown profile id (no entry) is treated as itself.
  assert.deepEqual(mcpCapabilitiesForAgent('not-a-profile', f.options), { http: false, sse: false });
});

test('mcpCapabilitiesForAgent fails closed to stdio on a broken profile file', t => {
  const f = workspace(t);
  writeFileSync(f.file, '{not valid json');
  // A wrapper id resolves to itself when the profile cannot be read -> no HTTP claim.
  assert.deepEqual(mcpCapabilitiesForAgent('agy2', f.options), { http: false, sse: false });
  // A bare built-in Agent id still reports its own proven capability.
  assert.deepEqual(mcpCapabilitiesForAgent('antigravity', f.options), { http: true, sse: false });
});

/** Minimal backend: the initialize handshake never dispatches a runtime command. */
function backend(state: AcpState): RuntimeBackend {
  return {
    sessions: new Map(),
    async dispatch() {},
    async record() { return undefined; },
    async status() { return { configOptions: [] }; },
    async history() { return []; },
  };
}

test('a real initialize handshake broadcasts the capability of the underlying Agent', async t => {
  const f = workspace(t);
  f.write({ profiles: { agy2: { agent: 'antigravity' }, 'codex-temp': { agent: 'grok-build' } } });
  const previous = process.env.ACP_PROFILES_FILE;
  process.env.ACP_PROFILES_FILE = f.file;
  const directory = mkdtempSync(join(tmpdir(), 'acp-mcp-caps-state-'));
  const state = new AcpState(directory);
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => attachAcpConnection(ws, req, backend(state), state));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.ACP_PROFILES_FILE;
    else process.env.ACP_PROFILES_FILE = previous;
  });

  async function negotiate(agentName: string): Promise<{ http?: boolean; sse?: boolean }> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/agents/${agentName}`);
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const connection = client().connect(webSocketStream(ws));
    const result = await connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} }) as {
      agentCapabilities?: { mcpCapabilities?: { http?: boolean; sse?: boolean } };
    };
    ws.close();
    await connection.closed;
    return result.agentCapabilities?.mcpCapabilities ?? {};
  }

  // Directly supported built-ins.
  for (const agent of ['antigravity', 'claude', 'codex']) {
    assert.deepEqual(await negotiate(agent), { http: true, sse: false }, `${agent} must advertise http`);
  }
  assert.deepEqual(await negotiate('grok-build'), { http: false, sse: false });
  // A wrapper profile follows its underlying Agent in both directions.
  assert.deepEqual(await negotiate('agy2'), { http: true, sse: false }, 'agy2 (antigravity) must advertise http');
  assert.deepEqual(await negotiate('codex-temp'), { http: false, sse: false }, 'codex-temp (grok-build) must stay stdio');
});
