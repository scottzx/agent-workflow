import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGatewayServiceManifest, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AApprovalMcpHandler, COORDINATOR_PROFILE_TOOLS } from '../src/a2a/approval-mcp.js';

async function fixture(t: TestContext, storageBackend: 'json' | 'sqlite' = 'json') {
  const root = await mkdtemp(join(tmpdir(), 'stage1-pm-guard-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    storageBackend, sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
  };
  const host = await serveA2AGateway(config, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  return { ...host, root, base: `http://127.0.0.1:${host.port}` };
}

const identity = { originSessionId: 'session-pm', host: 'dsh-local', sessionId: 'session-pm' };

test('PM capability declaration is private, frozen, persistent, and absent from the manifest', async t => {
  const app = await fixture(t);
  const before = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  const bound = await app.gateway.invoke('session_bind', identity) as Record<string, unknown>;
  assert.equal('capabilities' in bound, false, 'public session_bind never exposes the private stamp');
  const declared = await app.gateway.invoke('session_capability_declare', {
    ...identity, capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' },
  }) as { capabilities: { pm: boolean; resident: boolean; homeCwd: string } };
  assert.deepEqual(declared.capabilities, { pm: true, resident: true, homeCwd: '/workspace/project' });
  assert.deepEqual(await app.gateway.invoke('session_capability_get', { originSessionId: identity.originSessionId }), {
    originSessionId: identity.originSessionId,
    capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' },
  });
  const rebound = await app.gateway.invoke('session_bind', identity) as Record<string, unknown>;
  assert.equal('capabilities' in rebound, false);
  const status = await app.gateway.invoke('session_binding_get', { originSessionId: identity.originSessionId }) as { binding?: Record<string, unknown> };
  assert.equal('capabilities' in (status.binding ?? {}), false, 'public binding status never exposes the private stamp');
  await app.gateway.invoke('session_capability_declare', {
    ...identity, capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' },
  });
  await assert.rejects(app.gateway.invoke('session_capability_declare', {
    ...identity, capabilities: { pm: false, resident: true, homeCwd: '/workspace/project' },
  }), /capabilities are frozen/);
  await app.close();
  const restarted = await serveA2AGateway({
    stateDirectory: join(app.root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    storageBackend: 'json', sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
  }, { report: false });
  t.after(() => restarted.close());
  assert.deepEqual(await restarted.gateway.invoke('session_capability_get', { originSessionId: identity.originSessionId }), {
    originSessionId: identity.originSessionId,
    capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' },
  });
  const after = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.equal(after, before, 'private capability RPCs add zero manifest bytes');
  assert.equal(Object.hasOwn(buildGatewayServiceManifest(36814).methods!, 'session_capability_declare'), false);
  assert.equal(Object.hasOwn(buildGatewayServiceManifest(36814).methods!, 'session_capability_get'), false);
});

test('SQLite restart preserves the frozen PM capability', async t => {
  const app = await fixture(t, 'sqlite');
  await app.gateway.invoke('session_capability_declare', { ...identity,
    capabilities: { pm: true, resident: false, homeCwd: '/workspace/sqlite' } });
  await app.close();
  const restarted = await serveA2AGateway({
    stateDirectory: join(app.root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    storageBackend: 'sqlite', sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
  }, { report: false });
  t.after(() => restarted.close());
  assert.deepEqual(await restarted.gateway.invoke('session_capability_get', { originSessionId: identity.originSessionId }), {
    originSessionId: identity.originSessionId,
    capabilities: { pm: true, resident: false, homeCwd: '/workspace/sqlite' },
  });
});

test('HTTP capability declaration requires the SuperAgent-only token', async t => {
  const app = await fixture(t);
  const previous = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = 'stage1-test-token';
  t.after(() => {
    if (previous === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    else process.env.ONEAGENTS_SUPERAGENT_TOKEN = previous;
  });
  const params = { originSessionId: 'session-http-pm', host: 'dsh-local', sessionId: 'session-http-pm',
    capabilities: { pm: true, resident: true, homeCwd: '/workspace/http' } };
  const send = (token?: string) => fetch(`${app.base}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json',
    ...(token ? { 'x-1agents-superagent-token': token } : {}) }, body: JSON.stringify({ method: 'session_capability_declare', params }) });
  assert.equal((await send()).status, 403);
  assert.equal((await send('wrong')).status, 403);
  const allowed = await send('stage1-test-token');
  assert.equal(allowed.status, 200);
  assert.deepEqual(await app.gateway.invoke('session_capability_get', { originSessionId: params.originSessionId }), {
    originSessionId: params.originSessionId, capabilities: params.capabilities,
  });
});

test('coordinator MCP hides Layer B from non-PMs and returns 403 semantics on execute', async t => {
  const app = await fixture(t);
  await app.gateway.invoke('session_bind', identity);
  const handler = createA2AApprovalMcpHandler({ profile: 'coordinator', gatewayUrl: app.base,
    defaultOriginSessionId: identity.originSessionId, defaultSessionHost: identity.host, defaultHostSessionId: identity.sessionId });
  const layerA = COORDINATOR_PROFILE_TOOLS.filter(tool => !['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
    'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read', 'todo_list', 'todo_update'].includes(tool.name));
  const listed = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
  assert.deepEqual(listed.result.tools.map(tool => tool.name), layerA.map(tool => tool.name));
  const denied = await handler.invokeTool('task_get', { jobId: 'job-1' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /PM stamp required/);

  await app.gateway.invoke('session_capability_declare', { ...identity,
    capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' } });
  const allowed = await handler.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
  assert.equal(allowed.result.tools.some(tool => tool.name === 'task_dispatch'), true);
});
