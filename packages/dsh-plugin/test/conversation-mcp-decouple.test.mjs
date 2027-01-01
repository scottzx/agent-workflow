import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CONVERSATION_MCP_SERVER_NAME } from '../dist/mcp-registry.js';
import { REVIEW_MCP_HTTP_PATH } from '../dist/review.js';
import { ROLE_RULES_PATH } from '../dist/role-rules-spec.js';

// Exercise the real plugin entry without requiring a linked DSH installation. The hook only
// substitutes host primitives; apply(), the MCP registry, review HTTP handler and HTTP servers are real.
register(new URL('./helpers/hot-reload-host-hooks.mjs', import.meta.url));
const { apply } = await import(new URL('../dist/index.js', import.meta.url).href);

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const previousArchiveSweep = process.env.DSH_ACP_ARCHIVE_SWEEP_MS;
const previousSkipSync = process.env.ACP_SERVICE_SKIP_GLOBAL_SYNC;
const previousSessionHost = process.env.ONEAGENTS_SESSION_HOST;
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

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return JSON.parse(body || '{}');
}

async function fixture(t, mode, pm = false, replyFor) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-conversation-decouple-'));
  const gatewayCalls = [];
  const gateway = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/invoke') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const body = await readJson(req);
    gatewayCalls.push({ body, authorization: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const capabilities = pm === true
      ? { pm: true, resident: true, homeCwd: repoRoot }
      : pm === false
        ? { pm: false, resident: true, homeCwd: repoRoot }
        : null;
    const custom = replyFor ? replyFor(body) : undefined;
    const result = custom !== undefined
      ? custom
      : body.method === 'session_capability_get'
        ? { ok: true, capabilities }
        : { ok: true, ...body.params };
    res.end(JSON.stringify(result));
  });
  const gatewayOrigin = await listen(gateway);

  const routes = [];
  const dsh = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = routes.find(entry => entry.kind === 'exact' && entry.path === url.pathname)
        ?? routes.find(entry => entry.kind === 'prefix' && url.pathname.startsWith(entry.path));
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
  const listeners = new Map();
  let adapter;
  const ctx = {
    provide(key, value) { ctx[key] = value; return () => { delete ctx[key]; }; },
    get(key) { return key === 'dshHomePath' ? (...parts) => join(root, 'dsh-home', ...parts) : undefined; },
    llm: { registerAdapter(_names, value) { adapter = value; return () => {}; } },
    webServer: {
      port: Number(new URL(origin).port),
      protocol: 'http:',
      register(route) {
        const key = `${route.kind}:${route.path}`;
        assert.equal(routes.some(entry => `${entry.kind}:${entry.path}` === key), false, `duplicate route ${key}`);
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    },
    tools: {
      register(tool) {
        assert.equal(tools.has(tool.name), false, `duplicate tool ${tool.name}`);
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    agentPresets: { async register() { return () => {}; } },
    sessionController: {
      async resolveAgent(sessionId) {
        return { agent: { id: sessionId, session: { header: { cwd: repoRoot } } } };
      },
    },
    on(name, listener) {
      const entries = listeners.get(name) ?? [];
      entries.push(listener);
      listeners.set(name, entries);
      return () => {
        const index = entries.indexOf(listener);
        if (index >= 0) entries.splice(index, 1);
      };
    },
    effect(setup) {
      const result = setup();
      if (result && typeof result.then === 'function') {
        effects.push(async () => { const dispose = await result; await dispose?.(); });
      } else if (typeof result === 'function') effects.push(result);
    },
  };

  const workbench = { url: `${gatewayOrigin}/workbench`, token: 'workbench-test-token', defaultHost: 'superagent-3082' };
  const input = {
    agents: ['agy2'],
    serviceMode: 'external',
    serviceUrl: 'http://127.0.0.1:9',
    stateDirectory: join(root, 'sessions'),
    diagnosticsDirectory: join(root, 'diagnostics'),
    ...(mode === 'none' ? {} : {
      a2a: mode === 'enabled'
        ? { token: 'a2a-test-token', stateDirectory: join(root, 'a2a'), publicUrl: origin, workbench }
        : { enabled: false, workbench },
    }),
  };

  await apply(ctx, input);
  assert.ok(adapter, 'apply must register the ACP adapter');
  t.after(async () => {
    for (const dispose of [...effects].reverse()) await dispose();
    await close(dsh);
    await close(gateway);
    await rm(root, { recursive: true, force: true });
  });
  return { ctx, adapter, routes, tools, listeners, gatewayCalls, origin };
}

async function conversationServer(fixtureValue, sessionId = 'agy2-session') {
  const servers = await fixtureValue.adapter.mcpServersFor({
    sessionId,
    agent: 'agy2',
    cwd: repoRoot,
    lifecycle: 'new',
    mcpCapabilities: { http: true },
  });
  assert.equal(servers.length, 1);
  assert.equal(servers[0].name, CONVERSATION_MCP_SERVER_NAME);
  assert.equal(servers[0].type, 'http');
  assert.equal(servers[0].url, `${fixtureValue.origin}${REVIEW_MCP_HTTP_PATH}`);
  return servers[0];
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
  assert.equal(response.error, undefined, `${name} must be a recognized tool`);
  return response.result;
}

function text(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return result.content[0].text;
}

test('a2a.disabled keeps conversation MCP and gateway tools without mounting inbound A2A', async t => {
  const f = await fixture(t, 'disabled');
  const paths = f.routes.map(route => route.path);
  for (const path of [REVIEW_MCP_HTTP_PATH, ROLE_RULES_PATH, '/1agents-acp/conversation/send', '/1agents-acp/conversation/reply', '/1agents-acp/conversation/inbox', '/1agents-acp/conversation/bind']) {
    assert.ok(paths.includes(path), `missing conversation route ${path}`);
  }
  for (const path of ['/.well-known/agent-card.json', '/a2a', '/1agents-acp/review-submit', '/1agents-acp/ticket', '/1agents-acp/handoff']) {
    assert.equal(paths.includes(path), false, `inbound A2A route must not be mounted: ${path}`);
  }
  assert.equal(f.ctx.oneagentsA2aHost?.current, undefined);
  assert.equal((f.listeners.get('approval/request') ?? []).length, 0);
  assert.equal((f.listeners.get('user-questions/request') ?? []).length, 0);
  // Step 1: a workbench-backed host also registers the 13 Layer B coordinator tools as native tools;
  // their per-session visibility is decided by the SuperAgent tools.restrict allowlist.
  assert.deepEqual([...f.tools.keys()].sort(), [
    'approval', 'conversation_inbox', 'conversation_reply', 'conversation_send', 'discover',
    'issue', 'observe', 'pr', 'room_create', 'room_history', 'room_members', 'room_post',
    'session_bind', 'task', 'todo',
  ]);

  const server = await conversationServer(f);
  const initialized = await rpc(server, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initialized.result.serverInfo.name, CONVERSATION_MCP_SERVER_NAME);
  const listed = await rpc(server, 'tools/list');
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [
    'session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox', 'role_rules_get',
    'room_create', 'room_members', 'room_post', 'room_history', 'issue', 'pr',
  ], 'non-PM sessions must not see Layer B coordinator tools, while still seeing PM tools');

  const identity = await call(server, 'session_identity');
  assert.deepEqual(JSON.parse(text(identity)), {
    sessionId: 'agy2-session', defaultHost: 'superagent-3082', origin: f.origin,
  });

  const bound = await call(server, 'session_bind', {});
  assert.deepEqual(JSON.parse(text(bound)), {
    ok: true, originSessionId: 'agy2-session', host: 'superagent-3082', sessionId: 'agy2-session',
  });
  const sent = await call(server, 'conversation_send', { toSessionId: 'target-session', text: 'hello', mode: 'queue' });
  assert.deepEqual(JSON.parse(text(sent)), {
    ok: true, fromSessionId: 'agy2-session', fromHost: 'superagent-3082', toSessionId: 'target-session', text: 'hello', mode: 'queue',
  });
  const forged = await call(server, 'conversation_send', { toSessionId: 'target-session', text: 'forged', fromSessionId: 'victim' });
  assert.equal(forged.isError, true);
  assert.match(forged.content[0].text, /fromSessionId is not accepted/);
  assert.equal(f.gatewayCalls.length, 4, 'forged sender must not reach the gateway');
  assert.deepEqual(f.gatewayCalls.map(entry => entry.body.method), ['session_capability_get', 'session_capability_get', 'session_bind', 'session_message_send']);
  assert.ok(f.gatewayCalls.every(entry => typeof entry.authorization === 'string' && entry.authorization.startsWith('Bearer ')));

  for (const [name, args] of [
    ['submit_to_review', { summary: 'not allowed' }],
    ['ticket_show', {}],
    ['handoff_propose', { toTargetId: 'host:dsh-host', purpose: 'make', reason: 'not allowed' }],
  ]) {
    const rejected = await call(server, name, args);
    assert.equal(rejected.isError, true, `${name} must be rejected when A2A is disabled`);
  }
  assert.equal(f.gatewayCalls.length, 4, 'A2A-only tools must never reach the gateway');

  const room = await call(server, 'room_create', { title: 'native room' });
  assert.equal(room.isError, undefined);
  assert.equal(f.gatewayCalls.at(-1).body.method, 'room_create');
  assert.deepEqual(f.gatewayCalls.at(-1).body.params, { title: 'native room', sessionId: 'agy2-session', host: 'superagent-3082' });
  const forgedRoom = await call(server, 'room_post', { roomId: 'room-x', text: 'hi', sessionId: 'victim', authorKind: 'person' });
  assert.equal(forgedRoom.isError, true);
  assert.match(forgedRoom.content[0].text, /not accepted/);
  assert.equal(f.gatewayCalls.at(-1).body.method, 'room_create', 'forged room identity must not reach the gateway');

  const beforeDenied = f.gatewayCalls.length;
  const deniedCoordinator = await call(server, 'task', { action: 'query', jobId: 'job-x' });
  assert.equal(deniedCoordinator.isError, true);
  assert.match(deniedCoordinator.content[0].text, /PM stamp required/);
  assert.equal(f.gatewayCalls.length, beforeDenied + 1);
  assert.equal(f.gatewayCalls.at(-1).body.method, 'session_capability_get');
  await assert.rejects(f.tools.get('task').execute({ action: 'query', jobId: 'job-native' }, { agent: { id: 'agy2-session' } }), /PM stamp required/);
  assert.equal(f.gatewayCalls.at(-1).body.method, 'session_capability_get', 'native non-PM execute stops before task access');
});

test('a declared PM sees and executes Layer B coordinator tools', async t => {
  const f = await fixture(t, 'a2a.disabled', true);
  const server = await conversationServer(f);
  const listed = await rpc(server, 'tools/list');
  assert.equal(listed.result.tools.some(tool => tool.name === 'task'), true);
  assert.equal(listed.result.tools.some(tool => tool.name === 'todo'), true);
  assert.equal(listed.result.tools.some(tool => tool.name === 'observe'), true);
  const allowed = await call(server, 'task', { action: 'query', jobId: 'job-pm' });
  assert.equal(allowed.isError, undefined);
  assert.deepEqual(f.gatewayCalls.map(entry => entry.body.method), ['session_capability_get', 'session_capability_get', 'session_capability_get', 'execution_get']);
  assert.equal(f.gatewayCalls.at(-1).body.params.originSessionId, 'agy2-session');
});

test('conversation_send and conversation_reply compact receipt-bearing gateway responses', async t => {
  const f = await fixture(t, 'a2a.disabled', true, body => {
    if (body.method === 'session_message_send') {
      return {
        messageId: 'm-send', fromSessionId: 'agy2-session', toHost: 'superagent-3082', toSessionId: 'target',
        mode: 'queue', status: 'accepted', expectsReply: true, threadId: 'th-1', queuedOn: 'owner',
        receipt: { messageId: 'm-send', status: 'accepted', attempts: 1 },
      };
    }
    if (body.method === 'session_message_reply') {
      return {
        messageId: 'm-reply', fromSessionId: 'agy2-session', fromHost: 'superagent-3082', toHost: 'superagent-3082', toSessionId: 'target',
        replyToMessageId: 'm-send', mode: 'queue', status: 'accepted', expectsReply: false, threadId: 'th-1', queuedOn: 'owner',
        receipt: { messageId: 'm-reply', status: 'accepted', attempts: 1 },
      };
    }
    return undefined;
  });
  const server = await conversationServer(f);
  const sent = await call(server, 'conversation_send', { toSessionId: 'target', text: 'hi', expectsReply: true });
  assert.deepEqual(JSON.parse(text(sent)), {
    messageId: 'm-send', threadId: 'th-1', toSessionId: 'target', status: 'accepted', expectsReply: true,
  });
  const replied = await call(server, 'conversation_reply', { replyToMessageId: 'm-send', text: 'ok' });
  assert.deepEqual(JSON.parse(text(replied)), {
    messageId: 'm-reply', threadId: 'th-1', toSessionId: 'target', replyToMessageId: 'm-send', status: 'accepted',
  });
});

test('an undeclared external ACP session automatically receives planning + delegation packs while keeping observability PM-only', async t => {
  const f = await fixture(t, 'a2a.disabled', null);
  const server = await conversationServer(f);
  const listed = await rpc(server, 'tools/list');
  const names = listed.result.tools.map(tool => tool.name);
  for (const name of ['todo', 'task', 'approval', 'discover']) {
    assert.equal(names.includes(name), true, `external ACP session should automatically bridge ${name}`);
  }
  assert.equal(names.includes('observe'), false, 'observability must remain PM-only for undeclared external ACP sessions');

  const allowed = await call(server, 'task', { action: 'query', jobId: 'job-short-lived' });
  assert.equal(allowed.isError, undefined);
  assert.equal(f.gatewayCalls.at(-1).body.method, 'execution_get');

  const deniedObserve = await call(server, 'observe', { action: 'telemetry', view: 'traces' });
  assert.equal(deniedObserve.isError, true);
  assert.match(deniedObserve.content[0].text, /PM stamp required/);
});

test('without a2a config ACP sessions keep identity and role rules, while gateway tools fail gracefully', async t => {
  const f = await fixture(t, 'none');
  const paths = f.routes.map(route => route.path);
  assert.ok(paths.includes(REVIEW_MCP_HTTP_PATH));
  assert.ok(paths.includes(ROLE_RULES_PATH));
  assert.equal(paths.includes('/1agents-acp/conversation/send'), false);
  assert.equal(paths.includes('/1agents-acp/conversation/bind'), false);
  assert.equal(paths.includes('/.well-known/agent-card.json'), false);
  assert.deepEqual([...f.tools.keys()], []);

  const server = await conversationServer(f, 'plain-session');
  const listed = await rpc(server, 'tools/list');
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [
    'session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox', 'role_rules_get',
    'room_create', 'room_members', 'room_post', 'room_history',
  ]);
  assert.deepEqual(JSON.parse(text(await call(server, 'session_identity'))), {
    sessionId: 'plain-session', defaultHost: 'dsh-local', origin: f.origin,
  });
  const rules = JSON.parse(text(await call(server, 'role_rules_get', { roleId: 'pr-delivery', phase: 'gate' })));
  assert.equal(rules.roleId, 'pr-delivery');
  assert.equal(rules.phase, 'gate');
  for (const [name, args] of [
    ['session_bind', {}],
    ['conversation_send', { toSessionId: 'target', text: 'hello' }],
    ['conversation_reply', { replyToMessageId: 'message-1', text: 'hello' }],
    ['conversation_inbox', {}],
  ]) {
    const unavailable = await call(server, name, args);
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content[0].text, /without its DSH session binding/);
  }
  assert.equal(f.gatewayCalls.length, 0);
});

test('M3: an active A2A executor cannot invoke a Layer B coordinator tool natively or over HTTP', async t => {
  const f = await fixture(t, 'enabled');
  const { bindA2AExecution, unbindA2AExecution } = await import('@1agents/acp-service/a2a');
  const sessionId = 'executor-session';
  bindA2AExecution(sessionId, { jobId: 'job-exec', attemptId: 'attempt-1' });
  try {
    const before = f.gatewayCalls.length;
    const native = f.tools.get('observe');
    assert.ok(native, 'the coordinator tools are registered as native tools');
    await assert.rejects(native.execute({ action: 'telemetry', view: 'trace' }, { agent: { id: sessionId } }), /A2A 执行中/);
    const dispatch = f.tools.get('task');
    await assert.rejects(dispatch.execute({ action: 'dispatch', todoId: 'todo-1' }, { agent: { id: sessionId } }), /A2A 执行中/);
    for (const [name, args] of [['todo', { action: 'list' }], ['todo', { action: 'update', items: [{ title: 'T', goal: '完成具体测试任务目标' }] }]]) {
      const tool = f.tools.get(name);
      assert.ok(tool, `${name} is registered as a native tool`);
      await assert.rejects(tool.execute(args, { agent: { id: sessionId } }), /A2A 执行中/);
    }
    assert.equal(f.gatewayCalls.length, before, 'a blocked native call never reaches the gateway');

    const server = await conversationServer(f, sessionId);
    for (const [name, args] of [['observe', { action: 'telemetry', view: 'trace' }], ['task', { action: 'dispatch', todoId: 'todo-1' }],
      ['todo', { action: 'list' }], ['todo', { action: 'update', items: [{ title: 'T', goal: '完成具体测试任务目标' }] }]]) {
      const denied = await call(server, name, args);
      assert.equal(denied.isError, true, `${name} must be refused over HTTP too`);
      assert.match(denied.content[0].text, /A2A 执行中/);
    }
    assert.equal(f.gatewayCalls.length, before, 'a blocked HTTP call never reaches the gateway');
  } finally {
    unbindA2AExecution(sessionId);
  }
});

test('enabled A2A retains inbound routes and native A2A tools alongside conversation MCP', async t => {
  const f = await fixture(t, 'enabled');
  const paths = f.routes.map(route => route.path);
  assert.ok(paths.includes('/.well-known/agent-card.json'));
  assert.ok(paths.includes('/a2a'));
  assert.ok(paths.includes('/1agents-acp/review-submit'));
  for (const name of ['submit_to_review', 'ticket_show', 'handoff_propose', 'conversation_send', 'conversation_reply', 'conversation_inbox', 'session_bind']) {
    assert.ok(f.tools.has(name), `missing native tool ${name}`);
  }
  assert.ok(f.ctx.oneagentsA2aHost?.current);
  const server = await conversationServer(f, 'full-mode-session');
  const listed = await rpc(server, 'tools/list');
  assert.ok(listed.result.tools.some(tool => tool.name === 'submit_to_review'));
  assert.ok(listed.result.tools.some(tool => tool.name === 'session_identity'));
});

test('DSH 0.3 webServer routes mark self-authenticated A2A/HMAC and loopback deliver endpoints anonymous while keeping host auth on /api/1agents-acp', async t => {
  const f = await fixture(t, 'enabled');
  const byPath = new Map(f.routes.map(route => [route.path, route]));
  assert.equal(byPath.get('/api/1agents-acp')?.auth, undefined, '/api/1agents-acp must keep default host auth');
  assert.equal(byPath.get('/api/1agents-acp')?.kind, 'prefix');
  assert.equal(byPath.get('/api/1agents-acp/session/deliver')?.kind, 'exact');
  const anonymousPaths = [
    '/api/1agents-acp/session/deliver',
    '/.well-known/agent-card.json',
    '/a2a',
    '/a2a/preflight',
    '/a2a/model-catalog',
    '/a2a/option-catalog',
    '/a2a/sessions/close',
    '/a2a/sessions/status',
    '/a2a/sessions/delete',
    '/a2a/artifacts/content',
    '/a2a/tasks/lookup',
    '/1agents-acp/role-rules',
    '/1agents-acp/review-submit',
    '/1agents-acp/rooms',
    '/1agents-acp/coordinator',
    '/1agents-acp/pm',
    '/1agents-acp/ticket',
    '/1agents-acp/task-submit',
    '/1agents-acp/handoff',
    '/1agents-acp/conversation/send',
    '/1agents-acp/conversation/reply',
    '/1agents-acp/conversation/inbox',
    '/1agents-acp/conversation/bind',
    '/1agents-acp/mcp',
    '/1agents-acp/timeline',
  ];
  for (const path of anonymousPaths) {
    const route = byPath.get(path);
    assert.ok(route, `expected route ${path} to be registered`);
    assert.equal(route.auth, 'anonymous', `${path} must opt out of DSH browser cookie auth`);
  }
  assert.equal(f.routes.length, anonymousPaths.length + 1, 'every registered route must be explicitly accounted for');

  // Verify A2A-disabled profiles (such as superagent) also register /api/1agents-acp/session/deliver as anonymous exact
  // while keeping /api/1agents-acp browser routes behind default host auth.
  const disabled = await fixture(t, 'disabled');
  const disabledByPath = new Map(disabled.routes.map(route => [route.path, route]));
  assert.equal(disabledByPath.get('/api/1agents-acp')?.auth, undefined, '/api/1agents-acp must keep default host auth when A2A is disabled');
  assert.equal(disabledByPath.get('/api/1agents-acp/session/deliver')?.kind, 'exact');
  assert.equal(disabledByPath.get('/api/1agents-acp/session/deliver')?.auth, 'anonymous');
});
