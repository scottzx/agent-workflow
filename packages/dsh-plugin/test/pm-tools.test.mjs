import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  bindA2AExecution,
  serveA2AGateway,
  unbindA2AExecution,
} from '@1agents/acp-service/a2a';
import { COORDINATOR_PROFILE_TOOLS } from '../../service/dist/src/a2a/approval-mcp.js';
import { realpathSync } from 'node:fs';
import {
  PM_FORBIDDEN_IDENTITY_KEYS,
  PM_MAX_BODY_BYTES,
  PM_MAX_SUMMARY_CODE_POINTS,
  PM_TOOL_NAMES,
  PM_TOOL_SPECS,
  pmDshParameters,
  pmMcpTools,
  validatePmArguments,
} from '../dist/pm-spec.js';
import { runPmToolText } from '../dist/pm-tools.js';
import { createTicketGateway } from '../dist/ticket-tools.js';
import { PM_MCP_PATH, REVIEW_MCP_HTTP_PATH } from '../dist/review.js';
import { CONVERSATION_MCP_SERVER_NAME } from '../dist/mcp-registry.js';
import {
  buildDefaultToolCatalog,
  resolveCoordinatorToolsForSession,
  resolvePmToolsForSession,
} from '../dist/tool-catalog.js';

// Substitute only DSH host runtime primitives; apply(), ReviewHandBack, HTTP/stdio MCP, and A2AGateway are real.
register(new URL('./helpers/hot-reload-host-hooks.mjs', import.meta.url));
const { apply } = await import(new URL('../dist/index.js', import.meta.url).href);

const previousArchiveSweep = process.env.DSH_ACP_ARCHIVE_SWEEP_MS;
const previousSkipSync = process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC;
const previousSessionHost = process.env.ONEAGENTS_SESSION_HOST;
const previousSuperagentToken = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
process.env.DSH_ACP_ARCHIVE_SWEEP_MS = '0';
process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC = '1';
delete process.env.ONEAGENTS_SESSION_HOST;
test.after(() => {
  if (previousArchiveSweep === undefined) delete process.env.DSH_ACP_ARCHIVE_SWEEP_MS;
  else process.env.DSH_ACP_ARCHIVE_SWEEP_MS = previousArchiveSweep;
  if (previousSkipSync === undefined) delete process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC;
  else process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC = previousSkipSync;
  if (previousSessionHost === undefined) delete process.env.ONEAGENTS_SESSION_HOST;
  else process.env.ONEAGENTS_SESSION_HOST = previousSessionHost;
  if (previousSuperagentToken === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  else process.env.ONEAGENTS_SUPERAGENT_TOKEN = previousSuperagentToken;
});

async function listen(server) {
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  await new Promise(resolveClose => server.close(resolveClose));
}

async function rpc(server, method, params = {}) {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function call(server, name, args = {}) {
  const response = await rpc(server, 'tools/call', { name, arguments: args });
  assert.equal(response.error, undefined, `${name} must be recognized`);
  return response.result;
}

function parseOkJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

test('pm-spec enforces strict schema parity with approval-mcp, rejects identity spoofing, and caps summary/body', () => {
  assert.deepEqual([...PM_TOOL_NAMES], ['issue', 'pr']);
  assert.deepEqual(PM_TOOL_SPECS.map(s => s.name), ['issue', 'pr']);

  const mcpTools = pmMcpTools();
  assert.equal(mcpTools.length, 2);
  for (const tool of mcpTools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.required, ['action']);
    // 100% isomorphism with packages/service/src/a2a/approval-mcp.ts::COORDINATOR_PROFILE_TOOLS.
    const serviceTool = COORDINATOR_PROFILE_TOOLS.find(item => item.name === tool.name);
    assert.ok(serviceTool, `approval-mcp must expose ${tool.name}`);
    assert.deepEqual(tool, serviceTool, `${tool.name} schema must match acp-service mcp identically`);
  }

  const issueSchema = mcpTools.find(t => t.name === 'issue').inputSchema.properties;
  assert.deepEqual(issueSchema.parentIssueId.type, ['string', 'null']);
  const prSchema = mcpTools.find(t => t.name === 'pr').inputSchema.properties;
  assert.equal(prSchema.expectedDeliveryDigest.pattern, '^[a-f0-9]{64}$');

  // DSH parameter DSL conversion preserves scalar enums, nested arrays/objects, and required markers.
  const issueDsh = pmDshParameters(PM_TOOL_SPECS[0]);
  assert.equal(issueDsh.action.required, true);
  assert.deepEqual(issueDsh.action.enum, ['list', 'get', 'create', 'update', 'comment', 'close', 'reopen']);
  assert.equal(issueDsh.links.items.type, 'object');
  assert.equal(issueDsh.links.items.additionalProperties, false);
  assert.equal(issueDsh.links.items.properties.toId.required, true);

  // Valid payloads pass, including explicit parentIssueId: null.
  const okIssue = validatePmArguments('issue', {
    action: 'update',
    issueId: '#1',
    parentIssueId: null,
    links: [{ toId: '#2', relation: 'sub_issue' }],
  });
  assert.equal(okIssue.ok, true);
  assert.equal(okIssue.value.parentIssueId, null);

  const okPr = validatePmArguments('pr', {
    action: 'open',
    kind: 'code',
    title: 'Implement PM tools',
    summary: '完成双端同构注册与角色隔离。',
    expectedDeliveryDigest: 'a'.repeat(64),
    payload: { code: { branch: 'feat/pm', baseBranch: 'main' } },
  });
  assert.equal(okPr.ok, true);

  // Every forbidden identity/authority key is rejected fail-closed.
  for (const key of PM_FORBIDDEN_IDENTITY_KEYS) {
    const forgedIssue = validatePmArguments('issue', { action: 'list', [key]: 'evil' });
    assert.equal(forgedIssue.ok, false, `issue must reject ${key}`);
    assert.match(forgedIssue.error, /not accepted/);

    const forgedPr = validatePmArguments('pr', { action: 'list', [key]: 'evil' });
    assert.equal(forgedPr.ok, false, `pr must reject ${key}`);
    assert.match(forgedPr.error, /not accepted/);
  }

  // Unknown keys and invalid digest / size limits are rejected.
  assert.equal(validatePmArguments('issue', { action: 'list', bogus: 1 }).ok, false);
  assert.equal(validatePmArguments('pr', { action: 'merge', expectedDeliveryDigest: 'not-a-sha256' }).ok, false);
  assert.equal(validatePmArguments('issue', { action: 'comment', summary: 'x'.repeat(PM_MAX_SUMMARY_CODE_POINTS + 1) }).ok, false);
  // Surrogate pair emoji counts as 1 Unicode code point (not 2 UTF-16 code units).
  assert.equal(validatePmArguments('issue', { action: 'comment', summary: '🚀'.repeat(PM_MAX_SUMMARY_CODE_POINTS) }).ok, true);
  const bigSummary = validatePmArguments('issue', { action: 'comment', summary: '🚀'.repeat(PM_MAX_SUMMARY_CODE_POINTS + 1) });
  assert.equal(bigSummary.ok, false);
  assert.match(bigSummary.error, /PM_SUMMARY_TOO_LARGE/);

  const bigBody = validatePmArguments('pr', { action: 'open', body: '中'.repeat(Math.floor(PM_MAX_BODY_BYTES / 3) + 1) });
  assert.equal(bigBody.ok, false);
  assert.match(bigBody.error, /PM_BODY_TOO_LARGE/);
});

test('runPmToolText injects trusted originSessionId and defaults cwd only when omitted', async () => {
  const calls = [];
  const gateway = {
    async invoke(method, params) {
      calls.push({ method, params });
      return { ok: true, method, cwd: params.cwd, originSessionId: params.originSessionId };
    },
  };

  const out1 = JSON.parse(await runPmToolText(gateway, { sessionId: 'sess-1', cwd: '/repo' }, 'issue', { action: 'list' }));
  assert.deepEqual(out1, { ok: true, method: 'pm_issue', cwd: '/repo', originSessionId: 'sess-1' });

  const out2 = JSON.parse(await runPmToolText(gateway, { sessionId: 'sess-1', cwd: '/repo' }, 'pr', { action: 'list', cwd: '/repo/sub' }));
  assert.deepEqual(out2, { ok: true, method: 'pm_pr', cwd: '/repo/sub', originSessionId: 'sess-1' });

  await assert.rejects(
    runPmToolText(gateway, { sessionId: 'sess-1', cwd: '/repo' }, 'pr', { action: 'merge', roleKind: 'pm' }),
    /roleKind is not accepted/,
  );
  assert.equal(calls.length, 2);
});

test('three surfaces (native, HTTP /1agents-acp/mcp, stdio review-mcp) stay isomorphic with Worker and Bob isolation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pm-surfaces-'));
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });

  const capabilitiesBySession = new Map([
    ['sess-bob-pm-true', { pm: true, resident: true, homeCwd: repoDir, roleKind: 'bob', roleId: 'bob' }],
    ['sess-pm', { pm: true, resident: true, homeCwd: repoDir, roleKind: 'pm', roleId: 'pm-root' }],
    ['sess-worker', { pm: false, resident: false, homeCwd: repoDir }],
  ]);

  const gatewayCalls = [];
  const gatewayServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw || '{}');
    gatewayCalls.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (body.method === 'session_capability_get') {
      res.end(JSON.stringify({ originSessionId: body.params.originSessionId, capabilities: capabilitiesBySession.get(body.params.originSessionId) ?? null }));
      return;
    }
    res.end(JSON.stringify({ ok: true, method: body.method, params: body.params }));
  });
  const gatewayOrigin = await listen(gatewayServer);

  const routes = [];
  const dsh = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = routes.find(entry => entry.kind === 'exact' && entry.path === url.pathname);
      if (!route) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      await route.handler(req, res);
    })().catch(error => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });
  const origin = await listen(dsh);

  const effects = [];
  const tools = new Map();
  let adapter;
  const ctx = {
    provide(key, value) { ctx[key] = value; return () => { delete ctx[key]; }; },
    get(key) { return key === 'dshHomePath' ? (...parts) => join(root, 'dsh-home', ...parts) : undefined; },
    llm: { registerAdapter(_names, value) { adapter = value; return () => {}; } },
    webServer: {
      port: Number(new URL(origin).port),
      protocol: 'http:',
      register(route) {
        routes.push(route);
        return () => {
          const i = routes.indexOf(route);
          if (i >= 0) routes.splice(i, 1);
        };
      },
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    agentPresets: { async register() { return () => {}; } },
    sessionController: {
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, session: { header: { cwd: repoDir } } } };
      },
    },
    on() { return () => {}; },
    effect(setup) {
      const result = setup();
      if (result && typeof result.then === 'function') {
        effects.push(async () => { const dispose = await result; await dispose?.(); });
      } else if (typeof result === 'function') effects.push(result);
    },
  };

  await apply(ctx, {
    agents: ['agy2'],
    serviceMode: 'external',
    serviceUrl: 'http://127.0.0.1:9',
    stateDirectory: join(root, 'sessions'),
    diagnosticsDirectory: join(root, 'diagnostics'),
    a2a: {
      token: 'test-token',
      stateDirectory: join(root, 'a2a'),
      publicUrl: origin,
      workbench: { url: `${gatewayOrigin}/workbench`, token: 'wb-token', defaultHost: 'dsh-local' },
    },
  });

  t.after(async () => {
    unbindA2AExecution('sess-worker');
    for (const dispose of [...effects].reverse()) await dispose();
    await close(dsh);
    await close(gatewayServer);
    await rm(root, { recursive: true, force: true });
  });

  // 1) Native tools registered with exact PM DSL.
  for (const spec of PM_TOOL_SPECS) {
    const nativeTool = tools.get(spec.name);
    assert.ok(nativeTool, `missing native tool ${spec.name}`);
    assert.equal(nativeTool.description, spec.description);
    assert.deepEqual(nativeTool.parameters, pmDshParameters(spec));
  }

  // 2) Active A2A Worker sees issue/pr on HTTP MCP and stdio fallback, never delegation tools.
  bindA2AExecution('sess-worker', { jobId: 'job-w1', attemptId: 'att-w1' });
  const catalog = buildDefaultToolCatalog({ hasGateway: true });
  assert.deepEqual([...resolvePmToolsForSession(catalog, { isA2AWorker: true })].sort(), ['issue', 'pr']);
  assert.deepEqual([...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: true, pm: true })], []);

  const workerHttpServer = (await adapter.mcpServersFor({
    sessionId: 'sess-worker', agent: 'agy2', cwd: repoDir, lifecycle: 'new', mcpCapabilities: { http: true },
  }))[0];
  const workerHttpList = await rpc(workerHttpServer, 'tools/list');
  const workerHttpNames = workerHttpList.result.tools.map(tool => tool.name);
  assert.ok(workerHttpNames.includes('issue') && workerHttpNames.includes('pr'));
  for (const coord of ['todo', 'task', 'approval', 'discover', 'observe']) {
    assert.equal(workerHttpNames.includes(coord), false, `worker HTTP MCP must hide ${coord}`);
  }
  assert.deepEqual(
    workerHttpList.result.tools.filter(t => PM_TOOL_NAMES.includes(t.name)),
    pmMcpTools(),
  );

  // Worker can invoke issue/pr natively AND via HTTP MCP, while Layer B stays blocked.
  const nativeWorkerIssue = await tools.get('issue').execute({ action: 'list' }, { agent: { id: 'sess-worker' } });
  assert.deepEqual(JSON.parse(nativeWorkerIssue.message), {
    ok: true,
    method: 'pm_issue',
    params: { action: 'list', cwd: repoDir, originSessionId: 'sess-worker' },
  });
  const httpWorkerPr = parseOkJson(await call(workerHttpServer, 'pr', { action: 'list' }));
  assert.deepEqual(httpWorkerPr, {
    ok: true,
    method: 'pm_pr',
    params: { action: 'list', cwd: repoDir, originSessionId: 'sess-worker' },
  });
  const forgedHttp = await call(workerHttpServer, 'pr', { action: 'merge', actor: 'root-pm' });
  assert.equal(forgedHttp.isError, true);
  assert.match(forgedHttp.content[0].text, /actor is not accepted/);
  await assert.rejects(tools.get('task').execute({ action: 'query' }, { agent: { id: 'sess-worker' } }), /A2A 执行中/);

  // Stdio fallback injects ONEAGENTS_PM_URL (even for active Worker!) and hides coordinator URL.
  const workerStdioSpec = (await adapter.mcpServersFor({
    sessionId: 'sess-worker', agent: 'gemini', cwd: repoDir, lifecycle: 'new', mcpCapabilities: { http: false },
  }))[0];
  assert.equal(workerStdioSpec.name, CONVERSATION_MCP_SERVER_NAME);
  const stdioEnv = Object.fromEntries(workerStdioSpec.env.map(item => [item.name, item.value]));
  assert.equal(stdioEnv.ONEAGENTS_PM_URL, `${origin}${PM_MCP_PATH}`);
  assert.equal(stdioEnv.ONEAGENTS_COORDINATOR_URL, undefined);

  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/review-mcp.js', import.meta.url))], {
    env: { ...process.env, ...stdioEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) { lines.push(buffer.slice(0, idx)); buffer = buffer.slice(idx + 1); }
  });
  t.after(() => { child.kill(); });
  const askStdio = async message => {
    const before = lines.length;
    child.stdin.write(`${JSON.stringify(message)}\n`);
    const deadline = Date.now() + 5000;
    while (lines.length === before) {
      if (child.exitCode !== null) throw new Error(`review-mcp exited ${child.exitCode}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`review-mcp timed out: ${stderr}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    return JSON.parse(lines[before]);
  };

  const stdioList = await askStdio({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const stdioNames = stdioList.result.tools.map(tool => tool.name);
  assert.ok(stdioNames.includes('issue') && stdioNames.includes('pr'));
  for (const coord of ['todo', 'task', 'approval', 'discover', 'observe']) {
    assert.equal(stdioNames.includes(coord), false, `worker stdio MCP must hide ${coord}`);
  }
  assert.deepEqual(
    stdioList.result.tools.filter(t => PM_TOOL_NAMES.includes(t.name)),
    pmMcpTools(),
  );
  const stdioCall = await askStdio({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'issue', arguments: { action: 'list' } } });
  assert.deepEqual(parseOkJson(stdioCall.result), {
    ok: true,
    method: 'pm_issue',
    params: { action: 'list', cwd: repoDir, originSessionId: 'sess-worker' },
  });
  const stdioForged = await askStdio({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pr', arguments: { action: 'merge', isA2AWorker: false } } });
  assert.equal(stdioForged.result.isError, true);
  assert.match(stdioForged.result.content[0].text, /isA2AWorker is not accepted/);

  // 3) Bob (`roleKind: 'bob'`) with `pm: true` resolves to `org-builder`: sees PM tools, zero coordinator tools.
  const bobHttpServer = (await adapter.mcpServersFor({
    sessionId: 'sess-bob-pm-true', agent: 'agy2', cwd: repoDir, lifecycle: 'new', mcpCapabilities: { http: true },
  }))[0];
  const bobList = await rpc(bobHttpServer, 'tools/list');
  const bobNames = bobList.result.tools.map(tool => tool.name);
  assert.ok(bobNames.includes('issue') && bobNames.includes('pr'));
  for (const coord of ['todo', 'task', 'approval', 'discover', 'observe']) {
    assert.equal(bobNames.includes(coord), false, `Bob (org-builder) must not see ${coord} even when pm=true`);
  }
  const bobTaskDenied = await call(bobHttpServer, 'task', { action: 'query' });
  assert.equal(bobTaskDenied.isError, true);
  assert.match(bobTaskDenied.content[0].text, /PM stamp required/);
});

test('end-to-end against real A2AGateway: enforces action-level permissions, linkage, and Markdown SSOT', async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), 'dsh-pm-e2e-')));
  const monoDir = join(root, 'monorepo');
  const childDir = join(monoDir, 'backend');
  await mkdir(childDir, { recursive: true });
  const saToken = 'sa-secret-token-e2e';
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = saToken;

  const hostStub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: 'stub', result: { ok: true, value: { accepted: true } } }));
    });
  });
  const hostOrigin = await listen(hostStub);

  const gatewayStateDir = join(root, 'gateway-state');
  const served = await serveA2AGateway({
    stateDirectory: gatewayStateDir,
    port: 0,
    storageBackend: 'json',
    remotes: {},
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: hostOrigin, timeoutMs: 2000 } },
    pollIntervalMs: 60_000,
    superagentCapabilityTokenEnv: 'ONEAGENTS_SUPERAGENT_TOKEN',
  }, { report: false });
  const gatewayOrigin = `http://127.0.0.1:${served.port}`;
  const a2aGateway = served.gateway;

  const invokeGw = async (method, params, headers = {}) => {
    const res = await fetch(`${gatewayOrigin}/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ method, params }),
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  // Register root + child scopes via private SuperAgent channel.
  const saHeaders = { 'x-1agents-superagent-token': saToken };
  const regRoot = await invokeGw('pm_scope_register', { scopeRoot: monoDir, label: 'monorepo', roleId: 'role-root-pm' }, saHeaders);
  assert.equal(regRoot.status, 200, JSON.stringify(regRoot.json));
  const regChild = await invokeGw('pm_scope_register', { scopeRoot: childDir, parentScopeRoot: monoDir, label: 'backend', roleId: 'role-child-pm' }, saHeaders);
  assert.equal(regChild.status, 200, JSON.stringify(regChild.json));

  // Declare capabilities for Alice, Root PM, Child PM, and Bob.
  const declare = async (originSessionId, capabilities) => {
    const r = await invokeGw('session_capability_declare', {
      originSessionId, host: 'dsh-local', sessionId: originSessionId, capabilities,
    }, saHeaders);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  await declare('sess-alice', { pm: true, resident: true, homeCwd: monoDir, roleKind: 'alice', roleId: 'alice' });
  await declare('sess-root-pm', { pm: true, resident: true, homeCwd: monoDir, roleKind: 'pm', roleId: 'role-root-pm' });
  await declare('sess-child-pm', { pm: true, resident: true, homeCwd: childDir, roleKind: 'pm', roleId: 'role-child-pm' });
  await declare('sess-bob', { pm: false, resident: true, homeCwd: monoDir, roleKind: 'bob', roleId: 'bob' });

  // Register an active A2A Worker job inside gateway state so workerPmInfoOf() identifies it as `worker`.
  a2aGateway.state.jobs.push({
    sessionId: 'sess-e2e-worker',
    ledgerJobId: 'job-e2e-1',
    attemptId: 'att-e2e-1',
    cwd: childDir,
    task: { metadata: {} },
  });
  await declare('sess-e2e-worker', { pm: false, resident: false, homeCwd: childDir });

  // Mount real dsh-plugin pointing at the real A2AGateway.
  const routes = [];
  const tools = new Map();
  const cwdBySession = new Map([
    ['sess-alice', monoDir],
    ['sess-root-pm', monoDir],
    ['sess-child-pm', childDir],
    ['sess-bob', monoDir],
    ['sess-e2e-worker', childDir],
  ]);
  const dsh = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = routes.find(entry => entry.kind === 'exact' && entry.path === url.pathname);
      if (!route) { res.writeHead(404); res.end('{}'); return; }
      await route.handler(req, res);
    })();
  });
  const origin = await listen(dsh);
  const effects = [];
  let adapter;
  const ctx = {
    provide(key, value) { ctx[key] = value; return () => { delete ctx[key]; }; },
    get(key) { return key === 'dshHomePath' ? (...parts) => join(root, 'dsh-home', ...parts) : undefined; },
    llm: { registerAdapter(_names, value) { adapter = value; return () => {}; } },
    webServer: { port: Number(new URL(origin).port), protocol: 'http:', register(route) { routes.push(route); return () => {}; } },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    agentPresets: { async register() { return () => {}; } },
    sessionController: {
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, session: { header: { cwd: cwdBySession.get(sessionId) ?? monoDir } } } };
      },
    },
    on() { return () => {}; },
    effect(setup) {
      const result = setup();
      if (typeof result === 'function') effects.push(result);
    },
  };

  await apply(ctx, {
    agents: ['agy2'],
    serviceMode: 'external',
    serviceUrl: 'http://127.0.0.1:9',
    stateDirectory: join(root, 'sessions'),
    diagnosticsDirectory: join(root, 'diagnostics'),
    a2a: { enabled: false, workbench: { url: `${gatewayOrigin}/workbench`, token: 'wb-e2e-token', defaultHost: 'dsh-local' } },
  });

  t.after(async () => {
    for (const dispose of [...effects].reverse()) await dispose();
    await close(dsh);
    await served.close();
    hostStub.closeAllConnections();
    await close(hostStub);
    await rm(root, { recursive: true, force: true });
  });

  const serverFor = async sessionId => (await adapter.mcpServersFor({
    sessionId, agent: 'agy2', cwd: cwdBySession.get(sessionId), lifecycle: 'new', mcpCapabilities: { http: true },
  }))[0];

  const childPmServer = await serverFor('sess-child-pm');
  const rootPmServer = await serverFor('sess-root-pm');
  const aliceServer = await serverFor('sess-alice');
  const bobServer = await serverFor('sess-bob');
  const workerServer = await serverFor('sess-e2e-worker');

  // 1) Child PM creates an Issue.
  const createdIssue = parseOkJson(await call(childPmServer, 'issue', {
    action: 'create',
    title: 'Implement dual-surface PM tools',
    kind: 'task',
    body: 'Expose issue and pr identically across DSH native, HTTP MCP, and stdio fallback.',
  }));
  assert.ok(createdIssue.issueId.startsWith('iss_'));
  assert.equal(existsSync(createdIssue.filePath), true, 'ISSUE.md must exist on disk');

  // 2) Worker opens a code PR linked to that Issue.
  const openedPr = parseOkJson(await call(workerServer, 'pr', {
    action: 'open',
    kind: 'code',
    title: 'feat: dual-surface issue/pr tools',
    summary: '完成双端同构注册与鉴权透传，单测全绿。',
    closesIssues: [createdIssue.issueId],
    payload: { code: { branch: 'feat/pm-1c', baseBranch: 'main' } },
  }));
  assert.ok(openedPr.prId.startsWith('pr_'));
  assert.equal(existsSync(openedPr.filePath), true, 'PR.md must exist on disk');

  // Verify the linked Issue got a system linkage comment.
  const issueAfterOpen = parseOkJson(await call(childPmServer, 'issue', { action: 'get', issueId: createdIssue.issueId }));
  assert.ok(issueAfterOpen.comments.some(c => c.authorKind === 'system' && c.sourcePrId === openedPr.prId));

  // 3) Hard blocks enforced server-side:
  //    - Worker cannot merge/close/approve PR or close Issue.
  for (const [tool, args] of [
    ['pr', { action: 'merge', prId: openedPr.prId, expectedRevision: 1 }],
    ['pr', { action: 'close', prId: openedPr.prId }],
    ['pr', { action: 'review', prId: openedPr.prId, verdict: 'approve', summary: 'self-approve', expectedRevision: 1 }],
    ['issue', { action: 'close', issueId: createdIssue.issueId }],
  ]) {
    const blocked = await call(workerServer, tool, args);
    assert.equal(blocked.isError, true, `worker must be denied ${tool}(${args.action})`);
    assert.match(blocked.content[0].text, /Worker is not permitted/);
  }
  //    - Direct gateway check returns exact HTTP 403 PM_ROLE_FORBIDDEN.
  const directWorkerMerge = await invokeGw('pm_pr', {
    originSessionId: 'sess-e2e-worker', action: 'merge', prId: openedPr.prId, expectedRevision: 1,
  });
  assert.equal(directWorkerMerge.status, 403);
  assert.equal(directWorkerMerge.json.error, 'PM_ROLE_FORBIDDEN');

  //    - Bob is strictly read-only.
  const bobRead = parseOkJson(await call(bobServer, 'issue', { action: 'list', scopeMode: 'subtree' }));
  assert.equal(bobRead.total, 1);
  const bobWrite = await call(bobServer, 'issue', { action: 'create', title: 'Forbidden' });
  assert.equal(bobWrite.isError, true);
  assert.match(bobWrite.content[0].text, /read-only/);

  //    - Alice can review child PR, but cannot merge it.
  const aliceReview = parseOkJson(await call(aliceServer, 'pr', {
    action: 'review', prId: openedPr.prId, verdict: 'comment', summary: 'Looks good from L0.',
  }));
  assert.equal(aliceReview.prId, openedPr.prId);
  const prAfterAliceReview = parseOkJson(await call(aliceServer, 'pr', { action: 'get', prId: openedPr.prId }));
  assert.ok(prAfterAliceReview.comments.some(c => c.authorId === 'alice' && c.verdict === 'comment'));
  const aliceMerge = await call(aliceServer, 'pr', { action: 'merge', prId: openedPr.prId, expectedRevision: 1 });
  assert.equal(aliceMerge.isError, true);
  assert.match(aliceMerge.content[0].text, /alice/i);

  //    - Root PM can read subtree, but cannot merge child PM's PR (PM_SCOPE_FORBIDDEN).
  const rootSubtree = parseOkJson(await call(rootPmServer, 'issue', { action: 'list', scopeMode: 'subtree' }));
  assert.equal(rootSubtree.total, 1);
  assert.equal(rootSubtree.items[0].shortRef, 'backend#1');
  const rootCrossMerge = await call(rootPmServer, 'pr', { action: 'merge', prId: openedPr.prId, expectedRevision: 1 });
  assert.equal(rootCrossMerge.isError, true);
  assert.match(rootCrossMerge.content[0].text, /Parent PM cannot perform pr\(merge\)/);

  // 4) Child PM merges its own PR with autoCloseIssues=true and closes the linked Issue.
  const merged = parseOkJson(await call(childPmServer, 'pr', {
    action: 'merge', prId: openedPr.prId, expectedRevision: 1, autoCloseIssues: true, summary: '验收通过并合并。',
  }));
  assert.equal(merged.state, 'merged');
  const closedIssue = parseOkJson(await call(childPmServer, 'issue', { action: 'get', issueId: createdIssue.issueId }));
  assert.equal(closedIssue.issue.state, 'closed');
  assert.equal(closedIssue.issue.closedByPrId, openedPr.prId);
});

test('S8: ReviewHandBack.pmHandler maps PM_* error codes to exact HTTP 4xx statuses', async t => {
  const { ReviewHandBack } = await import('../dist/review.js');
  const root = await mkdtemp(join(tmpdir(), 'pm-s8-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handBack = await ReviewHandBack.open(join(root, 'secret'));

  const cases = [
    ['PM_SCOPE_UNREGISTERED', 400],
    ['PM_ROLE_FORBIDDEN', 403],
    ['PM_SCOPE_FORBIDDEN', 403],
    ['PM_NOT_FOUND', 404],
    ['PM_REVISION_CONFLICT', 409],
    ['PM_IDEMPOTENCY_CONFLICT', 409],
    ['PM_INVALID_STATE', 409],
    ['PM_LINK_CYCLE', 409],
    ['PM_SUMMARY_TOO_LARGE', 413],
    ['PM_BODY_TOO_LARGE', 413],
    ['PM_INDEX_UNAVAILABLE', 422],
  ];

  let activeCode = 'PM_NOT_FOUND';
  const handler = handBack.pmHandler(async () => {
    const err = new Error(`boom:${activeCode}`);
    err.code = activeCode;
    throw err;
  });

  const server = createServer((req, res) => { void handler(req, res); });
  const origin = await listen(server);
  t.after(() => close(server));
  const spec = handBack.mcpServer('sess-s8', origin, {
    transport: 'stdio',
    pm: { url: `${origin}${PM_MCP_PATH}` },
  });
  const env = Object.fromEntries(spec.env.map(e => [e.name, e.value]));

  for (const [code, expectedStatus] of cases) {
    activeCode = code;
    const res = await fetch(`${origin}${PM_MCP_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Oneagents-Session': env.ONEAGENTS_REVIEW_SESSION,
        Authorization: `Bearer ${env.ONEAGENTS_REVIEW_TOKEN}`,
      },
      body: JSON.stringify({ tool: 'issue', arguments: { action: 'list' } }),
    });
    assert.equal(res.status, expectedStatus, `${code} must map to HTTP ${expectedStatus}`);
    const body = await res.json();
    assert.equal(body.code, code);
  }
});

test('S8-R1: real serveA2AGateway -> createTicketGateway -> runPmToolText -> pmHandler preserves PM_* status and code', async t => {
  const { ReviewHandBack } = await import('../dist/review.js');
  const root = await mkdtemp(join(tmpdir(), 'pm-s8-r1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projRoot = join(root, 'proj');
  const unregistered = join(root, 'unregistered');
  await mkdir(projRoot, { recursive: true });
  await mkdir(unregistered, { recursive: true });
  const prevSaToken = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
  process.env.ONEAGENTS_SUPERAGENT_TOKEN = 'sa-secret-s8-r1';
  t.after(() => {
    if (prevSaToken === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    else process.env.ONEAGENTS_SUPERAGENT_TOKEN = prevSaToken;
  });

  const served = await serveA2AGateway({
    stateDirectory: join(root, 'state'),
    port: 0,
    storageBackend: 'json',
    remotes: {},
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 2000 } },
    pollIntervalMs: 60_000,
    superagentCapabilityTokenEnv: 'ONEAGENTS_SUPERAGENT_TOKEN',
    workbench: { token: 'wb-s8-r1', reviewerId: 'owner', reviewerName: 'Owner', requestTimeoutMinutes: 5 },
  }, { report: false });
  t.after(() => served.close());
  const gwUrl = `http://127.0.0.1:${served.port}`;
  const saHeaders = { 'Content-Type': 'application/json', 'x-1agents-superagent-token': 'sa-secret-s8-r1' };
  const gwPost = (method, params, headers = { 'Content-Type': 'application/json' }) =>
    fetch(`${gwUrl}/invoke`, { method: 'POST', headers, body: JSON.stringify({ method, params }) });

  assert.equal((await gwPost('pm_scope_register', { scopeRoot: projRoot, label: 'proj', roleId: 'pm-proj' }, saHeaders)).status, 200);
  assert.equal((await gwPost('session_capability_declare', {
    originSessionId: 'sess-alice-s8',
    host: 'dsh-local',
    sessionId: 'sess-alice-s8',
    capabilities: { pm: true, resident: true, homeCwd: projRoot, roleKind: 'alice', roleId: 'alice' },
  }, saHeaders)).status, 200);
  assert.equal((await gwPost('session_capability_declare', {
    originSessionId: 'sess-pm-s8',
    host: 'dsh-local',
    sessionId: 'sess-pm-s8',
    capabilities: { pm: true, resident: true, homeCwd: projRoot, roleKind: 'pm', roleId: 'pm-proj' },
  }, saHeaders)).status, 200);

  const ticketGateway = createTicketGateway({ url: gwUrl });
  const handBack = await ReviewHandBack.open(join(root, 'secret'));
  const handler = handBack.pmHandler(async (sessionId, tool, args) => {
    const cwd = sessionId === 'sess-unreg-s8' ? unregistered : projRoot;
    return runPmToolText(ticketGateway, { sessionId, cwd }, tool, args);
  });
  const server = createServer((req, res) => { void handler(req, res); });
  const origin = await listen(server);
  t.after(() => close(server));

  const callPm = async (sessionId, tool, args) => {
    const spec = handBack.mcpServer(sessionId, origin, { transport: 'stdio', pm: { url: `${origin}${PM_MCP_PATH}` } });
    const env = Object.fromEntries(spec.env.map(e => [e.name, e.value]));
    const res = await fetch(`${origin}${PM_MCP_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Oneagents-Session': env.ONEAGENTS_REVIEW_SESSION,
        Authorization: `Bearer ${env.ONEAGENTS_REVIEW_TOKEN}`,
      },
      body: JSON.stringify({ tool, arguments: args }),
    });
    return { status: res.status, body: await res.json() };
  };

  // 404 PM_NOT_FOUND
  const missing = await callPm('sess-pm-s8', 'issue', { action: 'get', issueId: 'iss_does_not_exist' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'PM_NOT_FOUND');

  // 403 PM_ROLE_FORBIDDEN (Alice cannot merge PR)
  const opened = JSON.parse(await runPmToolText(ticketGateway, { sessionId: 'sess-pm-s8', cwd: projRoot }, 'pr', {
    action: 'open', kind: 'report', title: 'S8-R1', summary: 'Check 403 propagation.',
  }));
  const forbidden = await callPm('sess-alice-s8', 'pr', { action: 'merge', prId: opened.prId, expectedRevision: 1 });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'PM_ROLE_FORBIDDEN');

  // 400 PM_SCOPE_UNREGISTERED
  const unreg = await callPm('sess-unreg-s8', 'issue', { action: 'list' });
  assert.equal(unreg.status, 400);
  assert.equal(unreg.body.code, 'PM_SCOPE_UNREGISTERED');
});
