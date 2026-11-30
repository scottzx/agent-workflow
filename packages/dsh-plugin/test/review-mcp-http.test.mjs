import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  isHttpMcpAgent,
  resolveLightNode,
  ReviewHandBack,
  REVIEW_MCP_HTTP_PATH,
} from '../dist/review.js';

const ORIGIN = 'http://127.0.0.1:57020';
const SESSION = 'sess-http-9';
const TOOL_NAMES = ['session_identity', 'submit_to_review', 'ticket_show', 'ticket_mark', 'ticket_self_check', 'ticket_submit', 'handoff_propose', 'role_rules_get'];

async function openReview(t) {
  const root = await mkdtemp(join(tmpdir(), 'review-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const review = await ReviewHandBack.open(join(root, 'review.secret'));
  // Force the stdio entry so we can read the per-session HMAC token deterministically.
  const env = Object.fromEntries(review.mcpServer(SESSION, ORIGIN, { transport: 'stdio' }).env.map(item => [item.name, item.value]));
  return { review, token: env.ONEAGENTS_REVIEW_TOKEN };
}

const authHeaders = token => ({ authorization: `Bearer ${token}`, 'x-oneagents-session': SESSION });

/** Drives the endpoint handler with a controllable incoming request, capturing status + body. */
function invoke(handler, { method = 'POST', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = headers;
  req.socket = { remoteAddress };
  const res = {
    statusCode: 0,
    headers: {},
    text: '',
    writeHead(status, incoming) { this.statusCode = status; if (incoming) Object.assign(this.headers, incoming); return this; },
    setHeader(name, value) { this.headers[name] = value; },
    end(chunk) { if (chunk !== undefined) this.text += String(chunk); this.ended = true; },
  };
  return Promise.resolve(handler(req, res)).then(() => ({
    status: res.statusCode,
    headers: res.headers,
    text: res.text,
    json: res.text ? JSON.parse(res.text) : undefined,
  }));
}

function makeHandler(review, calls = {}) {
  const log = { ticket: [], handoff: [], role: [], ...calls };
  const handler = review.mcpHttpHandler({
    origin: ORIGIN,
    defaultHost: 'dsh-local',
    runTicket: async (sessionId, tool, args) => {
      log.ticket.push({ sessionId, tool, args });
      if (tool === 'ticket_submit') throw new Error('ticket not ready: 未打卡');
      return `ticket:${tool}`;
    },
    runHandoff: async (sessionId, tool, args) => { log.handoff.push({ sessionId, tool, args }); return `handoff:${args.toTargetId}`; },
    runRoleRules: async (sessionId, args) => { log.role.push({ sessionId, args }); return JSON.stringify({ sessionId, roleId: args.roleId, phase: args.phase ?? 'all' }); },
  });
  return { handler, log };
}

test('review MCP HTTP endpoint enforces the same security boundary as the loopback callbacks', async t => {
  const { review, token } = await openReview(t);
  const { handler } = makeHandler(review);
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

  assert.equal((await invoke(handler, { method: 'GET', headers: authHeaders(token), body: rpc })).status, 405);
  assert.equal((await invoke(handler, { method: 'DELETE', headers: authHeaders(token), body: rpc })).status, 405);
  assert.equal((await invoke(handler, { headers: { ...authHeaders(token), origin: 'http://evil.example' }, body: rpc })).status, 403);
  assert.equal((await invoke(handler, { headers: authHeaders(token), body: rpc, remoteAddress: '203.0.113.7' })).status, 403);
  assert.equal((await invoke(handler, { headers: { 'x-oneagents-session': SESSION }, body: rpc })).status, 401);
  assert.equal((await invoke(handler, { headers: { authorization: 'Bearer nope', 'x-oneagents-session': SESSION }, body: rpc })).status, 401);
  assert.equal((await invoke(handler, { headers: authHeaders(token), body: { jsonrpc: '2.0', id: 1, method: 'tools/list', pad: 'x'.repeat(96 * 1024 + 1) } })).status, 400);
  // A well-formed authenticated request still succeeds.
  assert.equal((await invoke(handler, { headers: authHeaders(token), body: rpc })).status, 200);
});

test('review MCP HTTP endpoint speaks JSON-RPC: initialize, notifications, ping, discover, tools/list', async t => {
  const { review, token } = await openReview(t);
  const { handler } = makeHandler(review);
  const send = body => invoke(handler, { headers: authHeaders(token), body });

  const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.json.result.capabilities, { tools: {} });
  assert.deepEqual(init.json.result.serverInfo, { name: 'oneagents-review', version: '1.0.0' });

  const initDefault = await send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal(initDefault.json.result.protocolVersion, '2025-03-26');

  const notified = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);
  assert.equal(notified.text, '');

  const ping = await send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 3, result: {} });

  const discover = await send({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: { query: 'oneagents-review' } });
  assert.equal(discover.status, 200, 'server/discover must not 500');
  assert.deepEqual(discover.json, { jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'Method not found' } });

  const listed = await send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  assert.equal(listed.json.result.tools.length, 8);
  assert.deepEqual(listed.json.result.tools.map(tool => tool.name), TOOL_NAMES);
  const submitSpec = listed.json.result.tools.find(tool => tool.name === 'submit_to_review');
  assert.deepEqual(submitSpec.inputSchema.required, ['summary']);
  const roleSpec = listed.json.result.tools.find(tool => tool.name === 'role_rules_get');
  assert.deepEqual(roleSpec.inputSchema.required, ['roleId']);
});

test('review MCP HTTP endpoint runs every tool in-process through the passed handlers', async t => {
  const { review, token } = await openReview(t);
  const submitted = [];
  review.host = { resubmit: async ({ sessionId, summary }) => { submitted.push({ sessionId, summary }); return { taskId: 'task-1', jobId: 'job-1', artifacts: [{}, {}] }; } };
  const { handler, log } = makeHandler(review);
  const call = (name, args) => invoke(handler, { headers: authHeaders(token), body: { jsonrpc: '2.0', id: name === 'x' ? 1 : 10, method: 'tools/call', params: { name, arguments: args } } });

  const identity = await call('session_identity', {});
  assert.equal(identity.json.result.isError, undefined);
  assert.deepEqual(JSON.parse(identity.json.result.content[0].text), { sessionId: SESSION, defaultHost: 'dsh-local', origin: ORIGIN });

  const submit = await call('submit_to_review', { summary: '已完成修改并更新清单' });
  assert.equal(submit.json.result.isError, undefined);
  assert.match(submit.json.result.content[0].text, /已提交回工作流/);
  assert.deepEqual(submitted, [{ sessionId: SESSION, summary: '已完成修改并更新清单' }]);

  const missingSummary = await call('submit_to_review', { summary: '   ' });
  assert.equal(missingSummary.json.result.isError, true);
  assert.match(missingSummary.json.result.content[0].text, /summary is required/);

  const show = await call('ticket_show', {});
  assert.equal(show.json.result.content[0].text, 'ticket:ticket_show');
  const mark = await call('ticket_mark', { id: 'P1', state: 'done', note: '已改' });
  assert.equal(mark.json.result.content[0].text, 'ticket:ticket_mark');
  assert.deepEqual(log.ticket.at(-1), { sessionId: SESSION, tool: 'ticket_mark', args: { id: 'P1', state: 'done', note: '已改' } });

  const failedTicket = await call('ticket_submit', {});
  assert.equal(failedTicket.json.result.isError, true);
  assert.match(failedTicket.json.result.content[0].text, /ticket not ready/);

  const handoff = await call('handoff_propose', { toTargetId: 'legacy:dsh-host', purpose: 'make', reason: '版本可交' });
  assert.equal(handoff.json.result.content[0].text, 'handoff:legacy:dsh-host');
  assert.deepEqual(log.handoff.at(-1).tool, 'handoff_propose');

  const role = await call('role_rules_get', { roleId: 'pr-delivery', phase: 'gate' });
  assert.deepEqual(JSON.parse(role.json.result.content[0].text), { sessionId: SESSION, roleId: 'pr-delivery', phase: 'gate' });

  const badRole = await call('role_rules_get', { roleId: 'pr-delivery', phase: 'ship' });
  assert.equal(badRole.json.result.isError, true);
  assert.match(badRole.json.result.content[0].text, /invalid phase/);

  const unknown = await call('nope', {});
  assert.deepEqual(unknown.json.error, { code: -32602, message: 'Unknown tool: nope' });

  // A handler that throws (host rejection) surfaces as an MCP business error, not a transport failure.
  review.host = { resubmit: async () => { throw new Error('gateway rejected'); } };
  const hostRejected = await call('submit_to_review', { summary: 'retry' });
  assert.equal(hostRejected.json.result.isError, true);
  assert.match(hostRejected.json.result.content[0].text, /gateway rejected/);
});

test('mcpServer routes HTTP-capable agents (and profiles) to the in-process endpoint', async t => {
  const { review, token } = await openReview(t);
  for (const agent of ['antigravity', 'agy', 'agy2', 'claude', 'codex', 'claude-work', 'codex-2']) {
    const server = review.mcpServer(SESSION, ORIGIN, { agent });
    assert.equal(server.type, 'http', `${agent} should use HTTP`);
    assert.equal(server.name, 'oneagents-review');
    assert.equal(server.url, `${ORIGIN}${REVIEW_MCP_HTTP_PATH}`);
    assert.deepEqual(server.headers, [
      { name: 'Authorization', value: `Bearer ${token}` },
      { name: 'X-Oneagents-Session', value: SESSION },
    ]);
  }
  for (const agent of ['gemini', 'grok', 'unknown-agent', 'cursor', undefined]) {
    assert.equal(isHttpMcpAgent(agent), false);
  }
});

test('mcpServer falls back to a capped light stdio node for unknown agents', async t => {
  const { review } = await openReview(t);
  for (const agent of ['gemini', 'grok', 'unknown-agent']) {
    const server = review.mcpServer(SESSION, ORIGIN, { agent });
    assert.equal('type' in server, false, `${agent} must fall back to stdio`);
    assert.equal(typeof server.command, 'string');
    assert.ok(server.args.includes('--max-semi-space-size=4'));
    assert.ok(server.args.includes('--max-old-space-size=64'));
    assert.ok(server.args.at(-1).endsWith('review-mcp.js'));
    const env = Object.fromEntries(server.env.map(item => [item.name, item.value]));
    assert.equal(env.ONEAGENTS_REVIEW_SESSION, SESSION);
    assert.equal(env.ONEAGENTS_DSH_ORIGIN, ORIGIN);
  }
});

test('ONEAGENTS_REVIEW_MCP_TRANSPORT and explicit options override agent dispatch', async t => {
  const { review } = await openReview(t);
  const previous = process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT;
  try {
    process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT = 'stdio';
    const forcedStdio = review.mcpServer(SESSION, ORIGIN, { agent: 'agy' });
    assert.equal('type' in forcedStdio, false);

    process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT = 'http';
    const forcedHttp = review.mcpServer(SESSION, ORIGIN, { agent: 'gemini' });
    assert.equal(forcedHttp.type, 'http');

    delete process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT;
    assert.equal(review.mcpServer(SESSION, ORIGIN, { agent: 'gemini', transport: 'http' }).type, 'http');
    assert.equal('type' in review.mcpServer(SESSION, ORIGIN, { agent: 'agy', transport: 'stdio' }), false);
  } finally {
    if (previous === undefined) delete process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT;
    else process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT = previous;
  }
});

test('DSH_ACP_NODE overrides the stdio launcher', async t => {
  const { review } = await openReview(t);
  const previous = process.env.DSH_ACP_NODE;
  try {
    process.env.DSH_ACP_NODE = '/custom/light/node';
    assert.deepEqual(resolveLightNode(), { command: '/custom/light/node', electron: false });
    assert.equal(review.mcpServer(SESSION, ORIGIN, { agent: 'gemini' }).command, '/custom/light/node');
  } finally {
    if (previous === undefined) delete process.env.DSH_ACP_NODE;
    else process.env.DSH_ACP_NODE = previous;
  }
});
