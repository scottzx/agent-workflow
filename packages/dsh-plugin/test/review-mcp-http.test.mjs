import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  __resetLightNodeCache,
  __setLightNodeProbe,
  isHttpMcpAgent,
  resolveLightNode,
  ReviewHandBack,
  REVIEW_MCP_HTTP_PATH,
} from '../dist/review.js';

const ORIGIN = 'http://127.0.0.1:57020';
const SESSION = 'sess-http-9';
const CORE_TOOL_NAMES = ['session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox', 'role_rules_get',
  'room_create', 'room_members', 'room_post', 'room_history', 'submit_to_review'];
const A2A_TOOL_NAMES = ['ticket_show', 'ticket_mark', 'ticket_self_check', 'ticket_submit', 'task_submit', 'handoff_propose'];
const TOOL_NAMES = [...CORE_TOOL_NAMES, ...A2A_TOOL_NAMES];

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

function makeHandler(review, options = {}) {
  const log = { ticket: [], taskSubmit: [], handoff: [], role: [], conversation: [], reply: [], inbox: [], bind: [], ...options.calls };
  const handler = review.mcpHttpHandler({
    origin: ORIGIN,
    defaultHost: 'dsh-local',
    runTicket: async (sessionId, tool, args) => {
      log.ticket.push({ sessionId, tool, args });
      if (tool === 'ticket_submit') throw new Error('ticket not ready: 未打卡');
      return `ticket:${tool}`;
    },
    runTaskSubmit: async (sessionId, args) => {
      log.taskSubmit.push({ sessionId, args });
      return `task_submit:${args.status}`;
    },
    runHandoff: async (sessionId, tool, args) => { log.handoff.push({ sessionId, tool, args }); return `handoff:${args.toTargetId}`; },
    runRoleRules: async (sessionId, args) => { log.role.push({ sessionId, args }); return JSON.stringify({ sessionId, roleId: args.roleId, phase: args.phase ?? 'all' }); },
    runConversationSend: async (sessionId, args) => { log.conversation.push({ sessionId, args }); return `conversation:${args.toSessionId}`; },
    runConversationReply: async (sessionId, args) => { log.reply.push({ sessionId, args }); return `reply:${args.replyToMessageId}`; },
    runConversationInbox: async (sessionId, args) => { log.inbox.push({ sessionId, args }); return JSON.stringify({ sessionId, ...args }); },
    runSessionBind: async (sessionId, args) => { log.bind.push({ sessionId, args }); return `bind:${sessionId}:${args.host ?? 'default'}`; },
    ...(options.hasA2AExecution ? { hasA2AExecution: options.hasA2AExecution } : {}),
    ...(options.runCoordinator ? { runCoordinator: options.runCoordinator } : {}),
    ...(options.coordinatorPm ? { coordinatorPm: options.coordinatorPm } : {}),
    ...(options.allowedCoordinatorTools ? { allowedCoordinatorTools: options.allowedCoordinatorTools } : {}),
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
  assert.deepEqual(init.json.result.serverInfo, { name: 'oneagents-conversation', version: '1.0.0' });

  const initDefault = await send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal(initDefault.json.result.protocolVersion, '2025-06-18');

  const notified = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);
  assert.equal(notified.text, '');

  const ping = await send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 3, result: {} });

  const discover = await send({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: { query: 'oneagents-conversation' } });
  assert.equal(discover.status, 200, 'server/discover must not 500');
  assert.deepEqual(discover.json, { jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'Method not found: server/discover' } });

  const listed = await send({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  assert.equal(listed.json.result.tools.length, TOOL_NAMES.length);
  assert.deepEqual(listed.json.result.tools.map(tool => tool.name), TOOL_NAMES);
  const submitSpec = listed.json.result.tools.find(tool => tool.name === 'submit_to_review');
  assert.deepEqual(submitSpec.inputSchema.required, ['summary']);
  const roleSpec = listed.json.result.tools.find(tool => tool.name === 'role_rules_get');
  assert.deepEqual(roleSpec.inputSchema.required, ['roleId']);
  const convSpec = listed.json.result.tools.find(tool => tool.name === 'conversation_send');
  assert.deepEqual(convSpec.inputSchema.required, ['text'], 'toSessionId is optional because replyToMessageId can name the destination');
  assert.equal('replyToMessageId' in convSpec.inputSchema.properties, true);
  assert.equal('traceId' in convSpec.inputSchema.properties, true);
  assert.equal('fromSessionId' in convSpec.inputSchema.properties, false);
  assert.equal('fromHost' in convSpec.inputSchema.properties, false);
  assert.deepEqual(convSpec.inputSchema.properties.expectsReply, { type: 'boolean', description: '可选：是否期待对方通过 conversation_reply 回复；默认 false。' });
  const replySpec = listed.json.result.tools.find(tool => tool.name === 'conversation_reply');
  assert.equal(replySpec.inputSchema.additionalProperties, false);
  assert.deepEqual(replySpec.inputSchema.required, ['replyToMessageId', 'text']);
  for (const forbidden of ['toSessionId', 'toHost', 'fromSessionId', 'fromHost']) {
    assert.equal(forbidden in replySpec.inputSchema.properties, false);
  }
  const inboxSpec = listed.json.result.tools.find(tool => tool.name === 'conversation_inbox');
  assert.equal(inboxSpec.inputSchema.additionalProperties, false);
  assert.deepEqual(inboxSpec.inputSchema.required, []);
  for (const forbidden of ['sessionId', 'host', 'fromSessionId', 'fromHost']) {
    assert.equal(forbidden in inboxSpec.inputSchema.properties, false);
  }
  const bindSpec = listed.json.result.tools.find(tool => tool.name === 'session_bind');
  assert.deepEqual(bindSpec.inputSchema.required, []);
  assert.equal('originSessionId' in bindSpec.inputSchema.properties, false);
  assert.equal('sessionId' in bindSpec.inputSchema.properties, false);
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

  const submittedTask = await call('task_submit', { summary: '等待子任务完成', status: 'waiting' });
  assert.equal(submittedTask.json.result.isError, undefined);
  assert.equal(submittedTask.json.result.content[0].text, 'task_submit:waiting');
  assert.deepEqual(log.taskSubmit.at(-1), { sessionId: SESSION, args: { summary: '等待子任务完成', status: 'waiting' } });
  const forbiddenTaskSubmit = await call('task_submit', { summary: 'x', jobId: 'j1' });
  assert.equal(forbiddenTaskSubmit.json.result.isError, true);
  assert.match(forbiddenTaskSubmit.json.result.content[0].text, /unexpected argument: jobId/);

  const handoff = await call('handoff_propose', { toTargetId: 'host:dsh-host', purpose: 'make', reason: '版本可交' });
  assert.equal(handoff.json.result.content[0].text, 'handoff:host:dsh-host');
  assert.deepEqual(log.handoff.at(-1).tool, 'handoff_propose');

  const role = await call('role_rules_get', { roleId: 'pr-delivery', phase: 'gate' });
  assert.deepEqual(JSON.parse(role.json.result.content[0].text), { sessionId: SESSION, roleId: 'pr-delivery', phase: 'gate' });

  const badRole = await call('role_rules_get', { roleId: 'pr-delivery', phase: 'ship' });
  assert.equal(badRole.json.result.isError, true);
  assert.match(badRole.json.result.content[0].text, /invalid phase/);

  // conversation_send: the sender is always the authenticated session, never a caller-supplied id.
  const sent = await call('conversation_send', { toSessionId: 'target-sess', text: '你好', mode: 'steer', summary: '打个招呼' });
  assert.equal(sent.json.result.isError, undefined);
  assert.equal(sent.json.result.content[0].text, 'conversation:target-sess');
  assert.deepEqual(log.conversation.at(-1), { sessionId: SESSION, args: { toSessionId: 'target-sess', text: '你好', summary: '打个招呼', mode: 'steer' } });
  const forgedSender = await call('conversation_send', { toSessionId: 'target-sess', text: 'hi', fromSessionId: 'victim' });
  assert.equal(forgedSender.json.result.isError, true);
  assert.match(forgedSender.json.result.content[0].text, /fromSessionId is not accepted/);
  assert.equal(log.conversation.length, 1, 'a forged sender must not reach the handler');
  const emptyTarget = await call('conversation_send', { toSessionId: '  ', text: 'hi' });
  assert.equal(emptyTarget.json.result.isError, true);
  assert.match(emptyTarget.json.result.content[0].text, /toSessionId or replyToMessageId is required/);
  const badMode = await call('conversation_send', { toSessionId: 't', text: 'hi', mode: 'shout' });
  assert.equal(badMode.json.result.isError, true);
  assert.match(badMode.json.result.content[0].text, /invalid mode/);
  const badExpectsReply = await call('conversation_send', { toSessionId: 't', text: 'hi', expectsReply: 'yes' });
  assert.equal(badExpectsReply.json.result.isError, true);
  assert.match(badExpectsReply.json.result.content[0].text, /expectsReply must be a boolean/);
  const awaitingReply = await call('conversation_send', { toSessionId: 'target-sess', text: '请回复', expectsReply: true });
  assert.deepEqual(log.conversation.at(-1), { sessionId: SESSION, args: { toSessionId: 'target-sess', text: '请回复', expectsReply: true } });

  // conversation_reply routes from the referenced message; target/sender/host overrides never reach the handler.
  const replied = await call('conversation_reply', { replyToMessageId: 'msg-1', text: '收到', mode: 'queue', summary: '回复摘要' });
  assert.equal(replied.json.result.content[0].text, 'reply:msg-1');
  assert.deepEqual(log.reply.at(-1), { sessionId: SESSION, args: { replyToMessageId: 'msg-1', text: '收到', mode: 'queue', summary: '回复摘要' } });
  for (const key of ['toSessionId', 'toHost', 'fromSessionId', 'fromHost']) {
    const forgedReply = await call('conversation_reply', { replyToMessageId: 'msg-1', text: 'hi', [key]: 'victim' });
    assert.equal(forgedReply.json.result.isError, true);
    assert.match(forgedReply.json.result.content[0].text, /not accepted/);
  }
  assert.equal(log.reply.length, 1, 'forged reply identities must not reach the handler');

  // conversation_inbox always runs for the authenticated session, with no caller-supplied session/host.
  const inbox = await call('conversation_inbox', { direction: 'received', pendingOnly: true, limit: 20, offset: 2 });
  assert.deepEqual(JSON.parse(inbox.json.result.content[0].text), { sessionId: SESSION, direction: 'received', pendingOnly: true, limit: 20, offset: 2 });
  assert.deepEqual(log.inbox.at(-1), { sessionId: SESSION, args: { direction: 'received', pendingOnly: true, limit: 20, offset: 2 } });
  for (const key of ['sessionId', 'host', 'fromSessionId', 'fromHost']) {
    const forgedInbox = await call('conversation_inbox', { [key]: 'victim' });
    assert.equal(forgedInbox.json.result.isError, true);
    assert.match(forgedInbox.json.result.content[0].text, /not accepted/);
  }
  const badInbox = await call('conversation_inbox', { limit: -1 });
  assert.equal(badInbox.json.result.isError, true);
  assert.match(badInbox.json.result.content[0].text, /limit must be an integer between 1 and 200/);
  const oversizedInbox = await call('conversation_inbox', { limit: 201 });
  assert.equal(oversizedInbox.json.result.isError, true);
  assert.match(oversizedInbox.json.result.content[0].text, /limit must be an integer between 1 and 200/);
  assert.equal(log.inbox.length, 1, 'forged or invalid inbox calls must not reach the handler');

  // session_bind: both ids are the authenticated session; only host is caller-supplied.
  const bound = await call('session_bind', { host: 'dsh-local' });
  assert.equal(bound.json.result.isError, undefined);
  assert.equal(bound.json.result.content[0].text, `bind:${SESSION}:dsh-local`);
  assert.deepEqual(log.bind.at(-1), { sessionId: SESSION, args: { host: 'dsh-local' } });
  const boundDefault = await call('session_bind', {});
  assert.equal(boundDefault.json.result.content[0].text, `bind:${SESSION}:default`);
  assert.deepEqual(log.bind.at(-1), { sessionId: SESSION, args: {} });
  for (const forged of [{ originSessionId: 'victim' }, { sessionId: 'victim' }]) {
    const rejected = await call('session_bind', forged);
    assert.equal(rejected.json.result.isError, true);
    assert.match(rejected.json.result.content[0].text, /not accepted/);
  }
  assert.equal(log.bind.length, 2, 'a forged bind must not reach the handler');

  const unknown = await call('nope', {});
  assert.deepEqual(unknown.json.error, { code: -32602, message: 'Unknown tool: nope' });

  // A handler that throws (host rejection) surfaces as an MCP business error, not a transport failure.
  review.host = { resubmit: async () => { throw new Error('gateway rejected'); } };
  const hostRejected = await call('submit_to_review', { summary: 'retry' });
  assert.equal(hostRejected.json.result.isError, true);
  assert.match(hostRejected.json.result.content[0].text, /gateway rejected/);
});

test('PR-T6: conversation_send({ replyToMessageId }) routes to the reply runner under the authenticated identity', async t => {
  const { review, token } = await openReview(t);
  const { handler, log } = makeHandler(review);
  const call = (name, args) => invoke(handler, { headers: authHeaders(token), body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });

  // A reply must reach runConversationReply — with the HMAC-authenticated session and the thread id —
  // and must never be sent through runConversationSend with a missing target.
  const replied = await call('conversation_send', {
    replyToMessageId: 'msg-77', text: '收到，已处理', mode: 'steer', summary: '回复摘要', expectsReply: true,
  });
  assert.equal(replied.json.result.isError, undefined, JSON.stringify(replied.json.result));
  assert.equal(replied.json.result.content[0].text, 'reply:msg-77');
  assert.equal(log.conversation.length, 0, 'a reply must not go through the send runner');
  assert.deepEqual(log.reply.at(-1), {
    sessionId: SESSION,
    args: { replyToMessageId: 'msg-77', text: '收到，已处理', mode: 'steer', summary: '回复摘要', expectsReply: true },
  });

  // A new message keeps the send runner and forwards traceId for cross_session_msg attribution.
  const sent = await call('conversation_send', { toSessionId: 'target-sess', text: '新消息', traceId: 'trace-causal-9' });
  assert.equal(sent.json.result.isError, undefined);
  assert.equal(log.reply.length, 1);
  assert.deepEqual(log.conversation.at(-1), {
    sessionId: SESSION, args: { toSessionId: 'target-sess', text: '新消息', traceId: 'trace-causal-9' },
  });

  // Ambiguous routing and a reply carrying send-only causal tags are refused before any handler.
  const ambiguous = await call('conversation_send', { toSessionId: 'target-sess', replyToMessageId: 'msg-77', text: 'x' });
  assert.equal(ambiguous.json.result.isError, true);
  assert.match(ambiguous.json.result.content[0].text, /either toSessionId or replyToMessageId/);
  const replyWithTrace = await call('conversation_send', { replyToMessageId: 'msg-77', text: 'x', traceId: 'trace-1' });
  assert.equal(replyWithTrace.json.result.isError, true);
  assert.match(replyWithTrace.json.result.content[0].text, /traceId is only accepted/);
  // A reply derives its host from the referenced message; a caller-supplied toHost must be refused
  // rather than silently overriding or being ignored.
  const replyWithHost = await call('conversation_send', { replyToMessageId: 'msg-77', text: 'x', toHost: 'victim' });
  assert.equal(replyWithHost.json.result.isError, true);
  assert.match(replyWithHost.json.result.content[0].text, /toHost is not accepted when replying/);
  const forged = await call('conversation_send', { replyToMessageId: 'msg-77', text: 'x', fromSessionId: 'victim' });
  assert.equal(forged.json.result.isError, true);
  assert.match(forged.json.result.content[0].text, /fromSessionId is not accepted/);
  assert.equal(log.conversation.length, 1, 'only the valid new message reached the send runner');
  assert.equal(log.reply.length, 1, 'only the valid reply reached the reply runner');
});

test('tools/list hides ticket_* and handoff_propose for a non-A2A session and shows all for an A2A session', async t => {
  const { review, token } = await openReview(t);
  const send = (handler, body) => invoke(handler, { headers: authHeaders(token), body });

  // A non-A2A main session sees only the identity-anchor core.
  const nonA2A = makeHandler(review, { hasA2AExecution: () => false }).handler;
  const listedNon = await send(nonA2A, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const namesNon = listedNon.json.result.tools.map(tool => tool.name);
  assert.deepEqual(namesNon, CORE_TOOL_NAMES);
  assert.ok(!namesNon.some(name => name.startsWith('ticket_')));
  assert.ok(!namesNon.includes('task_submit'));
  assert.ok(!namesNon.includes('handoff_propose'));

  // An old cached client that still calls a hidden ticket tool is recognized (no protocol fault) and runs the same logic.
  const hiddenCall = await send(nonA2A, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ticket_show', arguments: {} } });
  assert.equal(hiddenCall.json.error, undefined, 'a hidden tool must remain a recognized tool name');
  assert.equal(hiddenCall.json.result.content[0].text, 'ticket:ticket_show');

  // During an A2A execution task the full 13-tool catalogue is exposed.
  const a2a = makeHandler(review, { hasA2AExecution: () => true }).handler;
  const listedA2A = await send(a2a, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(listedA2A.json.result.tools.map(tool => tool.name), TOOL_NAMES);

  // No callback at all (older host): full catalogue for compatibility.
  const legacy = makeHandler(review).handler;
  const listedLegacy = await send(legacy, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
  assert.deepEqual(listedLegacy.json.result.tools.map(tool => tool.name), TOOL_NAMES);
});

test('HTTP MCP filters Layer B by the per-session PM stamp', async t => {
  const { review, token } = await openReview(t);
  const send = (handler, body) => invoke(handler, { headers: authHeaders(token), body });
  const runCoordinator = async (_sessionId, tool) => `coordinator:${tool}`;
  const nonPm = makeHandler(review, { hasA2AExecution: () => false, runCoordinator, coordinatorPm: async () => false }).handler;
  const hidden = await send(nonPm, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(hidden.json.result.tools.some(tool => tool.name === 'task'), false);
  const pm = makeHandler(review, { hasA2AExecution: () => false, runCoordinator, coordinatorPm: async () => true }).handler;
  const shown = await send(pm, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(shown.json.result.tools.some(tool => tool.name === 'task'), true);
  assert.equal(shown.json.result.tools.some(tool => tool.name === 'todo'), true);
  const failed = makeHandler(review, { hasA2AExecution: () => false, runCoordinator, coordinatorPm: async () => { throw new Error('gateway down'); } }).handler;
  const hiddenOnFailure = await send(failed, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(hiddenOnFailure.json.result.tools.some(tool => tool.name === 'task'), false);

  // Per-tool CapabilityPack filtering (`planning + delegation` for external ACP `short-lived` sessions).
  const shortLived = makeHandler(review, {
    hasA2AExecution: () => false,
    runCoordinator,
    allowedCoordinatorTools: async () => new Set(['todo', 'task', 'approval', 'discover']),
  }).handler;
  const packListed = await send(shortLived, { jsonrpc: '2.0', id: 4, method: 'tools/list' });
  const packNames = packListed.json.result.tools.map(tool => tool.name);
  for (const name of ['todo', 'task', 'approval', 'discover']) {
    assert.equal(packNames.includes(name), true, `expected ${name} in short-lived CapabilityPack list`);
  }
  assert.equal(packNames.includes('observe'), false, 'observability stays PM-only for short-lived sessions');
});

test('stdio tools/list filters Layer B by the host PM/pack visibility answer and fails closed', async t => {
  let visibility = { pm: false, tools: [] };
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: JSON.stringify(parsed.tool === '__coordinator_visibility__' ? visibility : { ok: true }) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/review-mcp.js', import.meta.url))], {
    env: { ...process.env, ONEAGENTS_COORDINATOR_URL: `http://127.0.0.1:${port}/coordinator`,
      ONEAGENTS_REVIEW_SESSION: 'exec-session', ONEAGENTS_REVIEW_TOKEN: 'tok' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = []; let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index; while ((index = buffer.indexOf('\n')) >= 0) { lines.push(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
  });
  t.after(() => { child.kill(); return new Promise(resolve => server.close(resolve)); });
  const ask = async message => {
    const before = lines.length;
    child.stdin.write(`${JSON.stringify(message)}\n`);
    const deadline = Date.now() + 5000;
    while (lines.length === before) {
      if (child.exitCode !== null) throw new Error(`review-mcp exited ${child.exitCode}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`review-mcp timed out: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return JSON.parse(lines[before]);
  };
  const hidden = await ask({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(hidden.result.tools.some(tool => tool.name === 'task'), false);
  visibility = { pm: false, tools: ['todo', 'task', 'approval', 'discover'] };
  const packsOnly = await ask({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(packsOnly.result.tools.some(tool => tool.name === 'task'), true);
  assert.equal(packsOnly.result.tools.some(tool => tool.name === 'todo'), true);
  assert.equal(packsOnly.result.tools.some(tool => tool.name === 'observe'), false);
  visibility = { pm: true };
  const shown = await ask({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(shown.result.tools.some(tool => tool.name === 'observe'), true);
});

test('mcpServer routes only exact built-in agents to the in-process HTTP endpoint', async t => {
  const { review, token } = await openReview(t);
  for (const agent of ['antigravity', 'agy', 'claude', 'codex']) {
    const server = review.mcpServer(SESSION, ORIGIN, { agent });
    assert.equal(server.type, 'http', `${agent} should use HTTP`);
    assert.equal(server.name, 'oneagents-conversation');
    assert.equal(server.url, `${ORIGIN}${REVIEW_MCP_HTTP_PATH}`);
    assert.deepEqual(server.headers, [
      { name: 'Authorization', value: `Bearer ${token}` },
      { name: 'X-Oneagents-Session', value: SESSION },
    ]);
  }
  // Aliases are never guessed into HTTP: they would fail the ACP handshake.
  for (const agent of ['agy2', 'claude-work', 'codex-2', 'codex-temp', 'gemini', 'grok', 'unknown-agent', 'cursor', undefined]) {
    assert.equal(isHttpMcpAgent(agent), false, `${agent} must not be treated as HTTP`);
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

test('M2: capability negotiation and the explicit allowlist decide auto dispatch', async t => {
  const { review } = await openReview(t);
  __resetLightNodeCache();
  const previous = process.env.ONEAGENTS_REVIEW_MCP_HTTP_AGENTS;
  try {
    // Aliases with no advertised capability stay on stdio; only exact built-ins go HTTP.
    for (const agent of ['codex-temp', 'claude-work', 'agy2', 'codex-2']) {
      assert.equal('type' in review.mcpServer(SESSION, ORIGIN, { agent }), false, `${agent} must default to stdio`);
    }
    for (const agent of ['claude', 'codex', 'agy', 'antigravity']) {
      assert.equal(review.mcpServer(SESSION, ORIGIN, { agent }).type, 'http', `${agent} must default to HTTP`);
    }

    // An explicit capability false forces stdio even for built-in agents (never send HTTP when unsupported).
    for (const agent of ['claude', 'codex', 'agy']) {
      assert.equal('type' in review.mcpServer(SESSION, ORIGIN, { agent, mcpCapabilities: { http: false } }), false,
        `${agent} with http:false must be stdio`);
    }

    // An explicit capability true selects HTTP for any agent id, even unknown aliases.
    for (const agent of ['gemini', 'codex-temp', undefined]) {
      assert.equal(review.mcpServer(SESSION, ORIGIN, { agent, mcpCapabilities: { http: true } }).type, 'http',
        `${agent} with http:true must be HTTP`);
    }

    // The explicit allowlist enables a known custom profile, but an explicit false still wins.
    process.env.ONEAGENTS_REVIEW_MCP_HTTP_AGENTS = 'agy2';
    assert.equal(isHttpMcpAgent('agy2'), true);
    assert.equal(review.mcpServer(SESSION, ORIGIN, { agent: 'agy2' }).type, 'http');
    assert.equal('type' in review.mcpServer(SESSION, ORIGIN, { agent: 'agy2', mcpCapabilities: { http: false } }), false);
  } finally {
    if (previous === undefined) delete process.env.ONEAGENTS_REVIEW_MCP_HTTP_AGENTS;
    else process.env.ONEAGENTS_REVIEW_MCP_HTTP_AGENTS = previous;
  }
});

test('DSH_ACP_NODE overrides the stdio launcher and uses the safe probe for electron', async t => {
  const { review } = await openReview(t);
  const previous = process.env.DSH_ACP_NODE;
  try {
    process.env.DSH_ACP_NODE = '/custom/light/node';
    // A confirmed plain node is not Electron.
    __setLightNodeProbe(() => '22.13.0');
    assert.deepEqual(resolveLightNode(), { command: '/custom/light/node', electron: false });
    assert.equal(review.mcpServer(SESSION, ORIGIN, { agent: 'gemini' }).command, '/custom/light/node');
    // An Electron shell (probe prints "electron") stays conservative.
    __setLightNodeProbe(() => 'electron');
    assert.deepEqual(resolveLightNode(), { command: '/custom/light/node', electron: true });
    // A failed probe also stays conservative.
    __setLightNodeProbe(() => undefined);
    assert.deepEqual(resolveLightNode(), { command: '/custom/light/node', electron: true });
  } finally {
    __setLightNodeProbe(undefined);
    __resetLightNodeCache();
    if (previous === undefined) delete process.env.DSH_ACP_NODE;
    else process.env.DSH_ACP_NODE = previous;
  }
});

/** Create a fake executable named `node` in a fresh temp dir and return { root, binDir, candidate }. */
function makeFakeNode(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const candidate = join(binDir, process.platform === 'win32' ? 'node.exe' : 'node');
  writeFileSync(candidate, '#!/bin/sh\nexit 0\n');
  chmodSync(candidate, 0o755);
  return { root, binDir, candidate };
}

test('resolveLightNode rejects an Electron candidate and falls back to execPath with ELECTRON_RUN_AS_NODE', async () => {
  const { root, binDir } = makeFakeNode('review-node-electron-');
  const previousPath = process.env.PATH;
  const previousOverride = process.env.DSH_ACP_NODE;
  try {
    delete process.env.DSH_ACP_NODE;
    process.env.PATH = binDir;
    __resetLightNodeCache();
    __setLightNodeProbe(() => 'electron');
    const node = resolveLightNode();
    assert.equal(node.command, process.execPath, 'an Electron shell on PATH must be skipped');
    assert.equal(node.electron, true);
    // Even though process.execPath does not contain .app/Contents/MacOS/, ELECTRON_RUN_AS_NODE must be injected.
    const review = await ReviewHandBack.open(join(root, 'review.secret'));
    const server = review.mcpServer(SESSION, ORIGIN, { transport: 'stdio' });
    const env = Object.fromEntries(server.env.map(item => [item.name, item.value]));
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1', 'execPath fallback must always set ELECTRON_RUN_AS_NODE=1');
  } finally {
    __setLightNodeProbe(undefined);
    __resetLightNodeCache();
    process.env.PATH = previousPath;
    if (previousOverride === undefined) delete process.env.DSH_ACP_NODE;
    else process.env.DSH_ACP_NODE = previousOverride;
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLightNode rejects a Node below 22.13.0', async () => {
  const { root, binDir } = makeFakeNode('review-node-old-');
  const previousPath = process.env.PATH;
  const previousOverride = process.env.DSH_ACP_NODE;
  try {
    delete process.env.DSH_ACP_NODE;
    process.env.PATH = binDir;
    __resetLightNodeCache();
    __setLightNodeProbe(() => '22.12.9');
    const node = resolveLightNode();
    assert.equal(node.command, process.execPath, 'a too-old node must be skipped');
    assert.equal(node.electron, true);
  } finally {
    __setLightNodeProbe(undefined);
    __resetLightNodeCache();
    process.env.PATH = previousPath;
    if (previousOverride === undefined) delete process.env.DSH_ACP_NODE;
    else process.env.DSH_ACP_NODE = previousOverride;
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveLightNode accepts a modern non-Electron Node candidate', async () => {
  const { root, binDir, candidate } = makeFakeNode('review-node-modern-');
  const previousPath = process.env.PATH;
  const previousOverride = process.env.DSH_ACP_NODE;
  try {
    delete process.env.DSH_ACP_NODE;
    process.env.PATH = binDir;
    __resetLightNodeCache();
    __setLightNodeProbe(() => '22.13.0');
    assert.deepEqual(resolveLightNode(), { command: candidate, electron: false });
  } finally {
    __setLightNodeProbe(undefined);
    __resetLightNodeCache();
    process.env.PATH = previousPath;
    if (previousOverride === undefined) delete process.env.DSH_ACP_NODE;
    else process.env.DSH_ACP_NODE = previousOverride;
    rmSync(root, { recursive: true, force: true });
  }
});

test('review MCP HTTP endpoint handles protocol boundaries', async t => {
  const { review, token } = await openReview(t);
  const { handler } = makeHandler(review);
  const send = body => invoke(handler, { headers: authHeaders(token), body });

  // Malformed JSON and an empty body are both 400.
  assert.equal((await send('{not-json')).status, 400);
  assert.equal((await send('')).status, 400);

  // tools/call with missing params is an invalid-params JSON-RPC error, not a crash.
  const missing = await send({ jsonrpc: '2.0', id: 1, method: 'tools/call' });
  assert.equal(missing.status, 200);
  assert.equal(missing.json.error.code, -32602);

  // An unsupported protocolVersion negotiates down to the default instead of echoing it.
  const unknown = await send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(unknown.json.result.protocolVersion, '2025-06-18');
  // A supported client version is echoed back unchanged.
  const supported = await send({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(supported.json.result.protocolVersion, '2025-11-25');
});

test('conversation reply/inbox loopback handlers bind identity and reject forged routing', async t => {
  const { review, token } = await openReview(t);
  const replies = [], inboxes = [];
  const replyHandler = review.conversationReplyHandler(async (sessionId, args) => {
    replies.push({ sessionId, args }); return 'reply-ok';
  });
  const inboxHandler = review.conversationInboxHandler(async (sessionId, args) => {
    inboxes.push({ sessionId, args }); return 'inbox-ok';
  });
  const post = (handler, body) => invoke(handler, { headers: authHeaders(token), body });

  assert.equal((await post(replyHandler, { tool: 'conversation_reply', arguments: { replyToMessageId: 'm1', text: 'hi' } })).json.text, 'reply-ok');
  assert.deepEqual(replies, [{ sessionId: SESSION, args: { replyToMessageId: 'm1', text: 'hi' } }]);
  assert.equal((await post(inboxHandler, { tool: 'conversation_inbox', arguments: { pendingOnly: true } })).json.text, 'inbox-ok');
  assert.deepEqual(inboxes, [{ sessionId: SESSION, args: { pendingOnly: true } }]);

  const foreign = invoke(replyHandler, { headers: { ...authHeaders(token), origin: 'http://evil.example' }, body: {} });
  assert.equal((await foreign).status, 403);
  const forged = await post(replyHandler, { tool: 'conversation_reply', arguments: { replyToMessageId: 'm1', text: 'hi', toHost: 'victim' } });
  assert.equal(forged.status, 400);
  assert.match(forged.json.error, /not accepted/);
  assert.equal(replies.length, 1);
});

test('stdio review-mcp.js: conversation send/reply/inbox, session_bind, serverInfo name and protocol negotiation', async t => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    seen.push({ url: req.url, session: req.headers['x-oneagents-session'], body: parsed });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: `ok:${parsed.tool}` }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/review-mcp.js', import.meta.url))], {
    env: {
      ...process.env,
      ONEAGENTS_REVIEW_URL: `http://127.0.0.1:${port}/review`,
      ONEAGENTS_CONVERSATION_SEND_URL: `http://127.0.0.1:${port}/conversation/send`,
      ONEAGENTS_CONVERSATION_REPLY_URL: `http://127.0.0.1:${port}/conversation/reply`,
      ONEAGENTS_CONVERSATION_INBOX_URL: `http://127.0.0.1:${port}/conversation/inbox`,
      ONEAGENTS_SESSION_BIND_URL: `http://127.0.0.1:${port}/conversation/bind`,
      ONEAGENTS_REVIEW_SESSION: 'exec-session',
      ONEAGENTS_REVIEW_TOKEN: 'tok',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index; while ((index = buffer.indexOf('\n')) >= 0) { lines.push(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
  });
  t.after(() => { child.kill(); return new Promise(resolve => server.close(resolve)); });
  const ask = async message => {
    const before = lines.length;
    child.stdin.write(`${JSON.stringify(message)}\n`);
    const deadline = Date.now() + 5000;
    while (lines.length === before) {
      if (child.exitCode !== null) throw new Error(`review-mcp exited ${child.exitCode}: ${stderr}`);
      if (Date.now() > deadline) throw new Error(`review-mcp timed out: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return JSON.parse(lines[before]);
  };

  const init = await ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.deepEqual(init.result.serverInfo, { name: 'oneagents-conversation', version: '1.0.0' });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const initDefault = await ask({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(initDefault.result.protocolVersion, '2025-06-18');

  const listed = await ask({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const names = listed.result.tools.map(tool => tool.name);
  assert.ok(names.includes('conversation_send'));
  assert.ok(names.includes('conversation_reply'));
  assert.ok(names.includes('conversation_inbox'));
  assert.ok(names.includes('session_bind'));
  const convSpec = listed.result.tools.find(tool => tool.name === 'conversation_send');
  assert.equal('fromSessionId' in convSpec.inputSchema.properties, false);
  const replySpec = listed.result.tools.find(tool => tool.name === 'conversation_reply');
  assert.equal(replySpec.inputSchema.additionalProperties, false);
  assert.deepEqual(replySpec.inputSchema.required, ['replyToMessageId', 'text']);
  const inboxSpec = listed.result.tools.find(tool => tool.name === 'conversation_inbox');
  assert.equal(inboxSpec.inputSchema.additionalProperties, false);

  const conv = await ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'conversation_send', arguments: { toSessionId: 'target', text: 'hi', mode: 'queue' } } });
  assert.equal(conv.result.isError, undefined);
  assert.equal(seen.at(-1).url, '/conversation/send');
  assert.deepEqual(seen.at(-1).body, { tool: 'conversation_send', arguments: { toSessionId: 'target', text: 'hi', mode: 'queue' } });
  assert.equal(seen.at(-1).session, 'exec-session');

  // A forged sender is rejected locally and never reaches the host.
  const before = seen.length;
  const forged = await ask({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'conversation_send', arguments: { toSessionId: 'target', text: 'hi', fromSessionId: 'victim' } } });
  assert.equal(forged.result.isError, true);
  assert.match(forged.result.content[0].text, /fromSessionId is not accepted/);
  assert.equal(seen.length, before);

  const reply = await ask({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', expectsReply: true } } });
  assert.equal(reply.result.isError, undefined);
  assert.equal(seen.at(-1).url, '/conversation/reply');
  assert.deepEqual(seen.at(-1).body, { tool: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', expectsReply: true } });
  const replyOk = await ask({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', mode: 'steer' } } });
  assert.equal(replyOk.result.isError, undefined);
  assert.equal(seen.at(-1).url, '/conversation/reply');
  assert.deepEqual(seen.at(-1).body, { tool: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', mode: 'steer' } });
  const badExpectsReply = await ask({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', expectsReply: 'yes' } } });
  assert.equal(badExpectsReply.result.isError, true);
  assert.match(badExpectsReply.result.content[0].text, /expectsReply must be a boolean/);
  const forgedReply = await ask({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'conversation_reply', arguments: { replyToMessageId: 'msg-1', text: '收到', toSessionId: 'victim' } } });
  assert.equal(forgedReply.result.isError, true);
  assert.match(forgedReply.result.content[0].text, /not accepted/);
  assert.equal(seen.length, before + 2);

  const inbox = await ask({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'conversation_inbox', arguments: { direction: 'sent', pendingOnly: false, limit: 5, offset: 1 } } });
  assert.equal(inbox.result.isError, undefined);
  assert.equal(seen.at(-1).url, '/conversation/inbox');
  assert.deepEqual(seen.at(-1).body, { tool: 'conversation_inbox', arguments: { direction: 'sent', pendingOnly: false, limit: 5, offset: 1 } });
  const forgedInbox = await ask({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'conversation_inbox', arguments: { sessionId: 'victim' } } });
  assert.equal(forgedInbox.result.isError, true);
  assert.match(forgedInbox.result.content[0].text, /not accepted/);
  assert.equal(seen.length, before + 3);

  const bind = await ask({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'session_bind', arguments: { host: 'dsh-local' } } });
  assert.equal(bind.result.isError, undefined);
  assert.equal(seen.at(-1).url, '/conversation/bind');
  assert.deepEqual(seen.at(-1).body, { tool: 'session_bind', arguments: { host: 'dsh-local' } });
  const forgedBind = await ask({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'session_bind', arguments: { originSessionId: 'victim' } } });
  assert.equal(forgedBind.result.isError, true);
});
