import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { piMcpBridgePath, writePiMcpBridgeDescriptor } from '../dist/pi-mcp-bridge.js';
import bridgeExtension from '../assets/pi-extension/oneagents-conversation-bridge.js';

test('writePiMcpBridgeDescriptor writes a 0o600 per-session file and the Pi extension registers oneagents-conversation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-mcp-bridge-test-'));
  const prevEnv = process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR;
  process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR = dir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR;
    else process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  const agentSessionId = '01a2638e-4877-736a-8606-820d17ab2010';
  const dshSessionId = 'session-3c6c0a6a-c525-4100-81b0-c23493549874';
  const writtenPath = writePiMcpBridgeDescriptor({
    agentSessionId,
    dshSessionId,
    url: 'http://127.0.0.1:41234/api/1agents-acp/review-mcp',
    headers: {
      Authorization: 'Bearer test-token-1',
      'X-Oneagents-Session': dshSessionId,
    },
    directory: dir,
  });

  assert.equal(writtenPath, piMcpBridgePath(agentSessionId, dir));
  assert.equal(statSync(writtenPath).mode & 0o777, 0o600);
  const stored = JSON.parse(readFileSync(writtenPath, 'utf8'));
  assert.equal(stored.serverName, 'oneagents-conversation');
  assert.equal(stored.dshSessionId, dshSessionId);

  const handlers = new Map();
  const registered = [];
  let tools = [];
  const fakePi = {
    on(event, fn) { handlers.set(event, fn); },
    registerMcpServer(name, config) {
      registered.push({ name, config });
      // Simulate Pi's built-in MCP extension connecting immediately and exposing tools.
      tools = [{ name: 'mcp__oneagents_conversation__session_identity' }];
    },
    getAllTools() { return tools; },
  };

  bridgeExtension(fakePi);

  const ctx = { sessionManager: { getSessionId: () => agentSessionId } };
  await handlers.get('before_agent_start')({}, ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'oneagents-conversation');
  assert.equal(registered[0].config.url, 'http://127.0.0.1:41234/api/1agents-acp/review-mcp');
  assert.equal(registered[0].config.exposure, 'direct');
  assert.deepEqual(registered[0].config.headers, {
    Authorization: 'Bearer test-token-1',
    'X-Oneagents-Session': dshSessionId,
  });

  // Calling again with unchanged descriptor is a no-op.
  await handlers.get('before_agent_start')({}, ctx);
  assert.equal(registered.length, 1);

  // Updating the descriptor (e.g. DSH restarted on a new port) re-registers automatically.
  writePiMcpBridgeDescriptor({
    agentSessionId,
    dshSessionId,
    url: 'http://127.0.0.1:45678/api/1agents-acp/review-mcp',
    headers: {
      Authorization: 'Bearer test-token-2',
      'X-Oneagents-Session': dshSessionId,
    },
    directory: dir,
  });
  await handlers.get('before_agent_start')({}, ctx);
  assert.equal(registered.length, 2);
  assert.equal(registered[1].config.url, 'http://127.0.0.1:45678/api/1agents-acp/review-mcp');

  // Non-loopback URLs are rejected by the extension.
  writePiMcpBridgeDescriptor({
    agentSessionId: 'external-session',
    dshSessionId,
    url: 'https://evil.example.com/mcp',
    headers: { Authorization: 'Bearer nope' },
    directory: dir,
  });
  await handlers.get('before_agent_start')({}, { sessionManager: { getSessionId: () => 'external-session' } });
  assert.equal(registered.length, 2);
});
