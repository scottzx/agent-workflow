import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  boundNoticeSummary,
  createSessionDeliverHandler,
  NOTICE_SOURCE_KIND,
  SESSION_DELIVER_PATH,
} from '../dist/session-notice.js';

async function startServer(t, ctx) {
  const handler = createSessionDeliverHandler(ctx);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === SESSION_DELIVER_PATH && req.method === 'POST') {
      void handler(req, res);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}`;
}

test('boundNoticeSummary collapses whitespace and caps at 120 characters', () => {
  assert.equal(boundNoticeSummary('  A2A过程审批\n\t工具「bash」  '), 'A2A过程审批 工具「bash」');
  const long = boundNoticeSummary('字'.repeat(150));
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('…'));
});

test('deliver endpoint steers ContextFormed notice, deduplicates retries, supports relay queue, and enforces origin/session checks', async t => {
  const steered = [];
  const followed = [];
  let flushed = 0;
  const events = [];
  const agent = {
    id: 'session-origin',
    inbox: { nextTurn: [], nextStep: [] },
    session: { snapshotEvents: () => events },
    steer(msg) { steered.push(msg); agent.inbox.nextStep.push(msg); },
    followup(msg) { followed.push(msg); agent.inbox.nextTurn.push(msg); },
  };
  const ctx = {
    sessionController: {
      async resolveAgent(id) {
        return id === 'session-origin' ? { agent } : { error: { code: 'session/not-found', message: 'missing' } };
      },
    },
    sessionPersistence: { async flush() { flushed++; } },
  };
  const base = await startServer(t, ctx);
  const post = (body, headers = {}) => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  // 1. Notice via steer
  const noticeReq = {
    type: 'client-request',
    rpcId: 'req-notice-1',
    method: '1agents-acp/session/deliver',
    payload: { args: { request: {
      requestId: 'req-notice-1',
      sessionId: 'session-origin',
      mode: 'steer',
      text: '<system-reminder>approve bash</system-reminder>',
      form: 'notice',
      summary: 'A2A过程审批 · 工具「bash」等待批准',
    } } },
  };
  const res1 = await post(noticeReq);
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), { type: 'server-response', rpcId: 'req-notice-1', result: { ok: true, value: { accepted: true } } });
  assert.equal(steered.length, 1);
  assert.equal(flushed, 1);
  assert.deepEqual(steered[0], {
    id: 'req-notice-1',
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>approve bash</system-reminder>' }],
    source: { kind: NOTICE_SOURCE_KIND, form: 'notice', summary: 'A2A过程审批 · 工具「bash」等待批准', rpcId: 'req-notice-1' },
  });

  // 2. Idempotent retry while pending in inbox does not duplicate
  const resReplay = await post(noticeReq);
  assert.equal(resReplay.status, 200);
  assert.equal(steered.length, 1);

  // 3. Idempotent retry after moved into persisted session events also does not duplicate
  agent.inbox.nextStep.length = 0;
  events.push({ type: 'user/message', data: steered[0] });
  const resHistoryReplay = await post(noticeReq);
  assert.equal(resHistoryReplay.status, 200);
  assert.equal(steered.length, 1);

  // 4. Relay via queue
  const resRelay = await post({
    type: 'client-request',
    rpcId: 'req-relay-1',
    method: '1agents-acp/session/deliver',
    payload: { args: { request: {
      requestId: 'req-relay-1',
      sessionId: 'session-origin',
      mode: 'queue',
      text: 'relay body',
      form: 'relay',
    } } },
  });
  assert.equal(resRelay.status, 200);
  assert.equal(followed.length, 1);
  assert.deepEqual(followed[0].source, { kind: NOTICE_SOURCE_KIND, form: 'relay', rpcId: 'req-relay-1' });

  // 5. Missing session returns structured 404 server-response
  const resMissing = await post({
    ...noticeReq,
    rpcId: 'req-missing',
    payload: { args: { request: { ...noticeReq.payload.args.request, requestId: 'req-missing', sessionId: 'no-such-session' } } },
  });
  assert.equal(resMissing.status, 404);
  const missingBody = await resMissing.json();
  assert.equal(missingBody.type, 'server-response');
  assert.equal(missingBody.rpcId, 'req-missing');
  assert.equal(missingBody.result.ok, false);

  // 6. Cross-origin rejected with 403
  const resCrossOrigin = await post(noticeReq, { Origin: 'https://evil.example' });
  assert.equal(resCrossOrigin.status, 403);
});

/** Mirrors DSH: queued messages and their content blocks are deep-frozen, so mutation throws. */
function freezeMessage(message) {
  const content = Array.isArray(message.content)
    ? Object.freeze(message.content.map(block => Object.freeze({ ...block })))
    : message.content;
  return Object.freeze({
    ...message,
    ...(content === undefined ? {} : { content }),
    ...(message.source && typeof message.source === 'object' ? { source: Object.freeze({ ...message.source }) } : {}),
  });
}

function noticeContext(t, options = {}) {
  const steered = [];
  const followed = [];
  const events = [];
  const state = { flushed: 0, replaced: [] };
  const replaceMode = options.replace ?? 'accept';
  const agent = {
    id: 'session-origin',
    inbox: {
      nextTurn: [],
      nextStep: [],
      ...(replaceMode === 'missing' ? {} : {
        replace(messageId, next) {
          if (replaceMode === 'reject') return false;
          const index = agent.inbox.nextTurn.findIndex(item => item.id === messageId);
          if (index < 0) return false;
          agent.inbox.nextTurn[index] = freezeMessage(next);
          state.replaced.push({ messageId, next });
          return true;
        },
      }),
    },
    session: { snapshotEvents: () => events },
    steer(msg) { steered.push(msg); agent.inbox.nextStep.push(freezeMessage(msg)); },
    followup(msg) { followed.push(msg); agent.inbox.nextTurn.push(freezeMessage(msg)); },
  };
  const ctx = {
    sessionController: { async resolveAgent(id) { return id === 'session-origin' ? { agent } : { error: { code: 'session/not-found', message: 'missing' } }; } },
    sessionPersistence: { async flush() { state.flushed += 1; } },
  };
  return { agent, steered, followed, events, state, ctx };
}

function deliveryEnvelope(requestId, request) {
  return {
    type: 'client-request',
    rpcId: requestId,
    method: '1agents-acp/session/deliver',
    payload: { args: { request: { requestId, sessionId: 'session-origin', ...request } } },
  };
}

const textOf = message => (Array.isArray(message.content) ? message.content : [])
  .map(block => (block && typeof block.text === 'string' ? block.text : '')).filter(Boolean).join('\n');

test('queue deliveries merge into the pending 1agents-acp inbox tail instead of waking the session twice', async t => {
  const { agent, steered, followed, state, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const first = deliveryEnvelope('queue-req-1', {
    mode: 'queue', form: 'notice', text: '第一条队列通知', summary: '任务一完成', fromSessionId: 'sender-a',
  });
  assert.equal((await post(first)).status, 200);
  assert.equal(followed.length, 1, 'the first queue message still uses agent.followup');
  assert.equal(state.flushed, 1);
  assert.equal(agent.inbox.nextTurn.length, 1);
  const original = agent.inbox.nextTurn[0];
  assert.ok(Object.isFrozen(original) && Object.isFrozen(original.content), 'the host queue is deep-frozen');
  const originalText = textOf(original);

  const second = deliveryEnvelope('queue-req-2', {
    mode: 'queue', form: 'notice', text: '第二条队列通知', summary: '任务二完成', fromSessionId: 'sender-b',
  });
  assert.equal((await post(second)).status, 200);
  assert.equal(followed.length, 1, 'the second queue message must not schedule another wakeup');
  assert.equal(state.flushed, 2, 'the merged message is persisted');
  assert.equal(agent.inbox.nextTurn.length, 1);

  const merged = agent.inbox.nextTurn[0];
  assert.notEqual(merged, original, 'the host message is replaced through inbox.replace, never mutated');
  assert.equal(state.replaced.length, 1, 'exactly one host replace call performed the merge');
  assert.equal(state.replaced[0].messageId, 'queue-req-1');
  assert.equal(textOf(original), originalText, 'the original frozen message is untouched');
  assert.equal(merged.id, 'queue-req-1');
  const mergedText = textOf(merged);
  assert.match(mergedText, /^\[队列合并 · 共 2 条消息\]/);
  assert.match(mergedText, /第一条队列通知/);
  assert.match(mergedText, /第二条队列通知/);
  assert.match(mergedText, /—— 第 2 条 ——/);
  assert.equal(merged.source.kind, NOTICE_SOURCE_KIND);
  assert.equal(merged.source.form, 'notice');
  assert.equal(merged.source.rpcId, 'queue-req-1');
  assert.deepEqual(merged.source.rpcIds, ['queue-req-1', 'queue-req-2']);
  assert.match(merged.source.summary, /任务一完成/);
  assert.match(merged.source.summary, /任务二完成/);

  // Every original request id keeps its own idempotency, including the one that only lives in rpcIds.
  for (const envelope of [second, first]) {
    assert.equal((await post(envelope)).status, 200);
    assert.equal(followed.length, 1);
    assert.equal(steered.length, 0);
    assert.equal(agent.inbox.nextTurn.length, 1);
    assert.deepEqual(agent.inbox.nextTurn[0].source.rpcIds, ['queue-req-1', 'queue-req-2']);
  }

  // steer never merges: it goes straight to agent.steer and leaves the queued tail untouched.
  const steer = deliveryEnvelope('steer-req-1', { mode: 'steer', form: 'notice', text: 'steer 通知', summary: '过程审批' });
  assert.equal((await post(steer)).status, 200);
  assert.equal(steered.length, 1);
  assert.equal(steered[0].id, 'steer-req-1');
  assert.equal(textOf(steered[0]), 'steer 通知');
  assert.equal(followed.length, 1);
  assert.equal(agent.inbox.nextTurn.length, 1);
  assert.equal(agent.inbox.nextStep.length, 1);
});

test('a queue delivery does not merge when the inbox tail is not an a2a notice', async t => {
  const { agent, followed, ctx } = noticeContext(t);
  agent.inbox.nextTurn.push({ id: 'human-1', role: 'user', content: [{ type: 'text', text: '人类消息' }], source: { kind: 'user' } });
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post(deliveryEnvelope('relay-req-1', { mode: 'queue', form: 'relay', text: 'relay 正文' }))).status, 200);
  assert.equal(followed.length, 1);
  assert.equal(agent.inbox.nextTurn.length, 2);
  assert.equal(agent.inbox.nextTurn[1].id, 'relay-req-1');
  assert.equal(agent.inbox.nextTurn[1].source.rpcId, 'relay-req-1');
  assert.equal(agent.inbox.nextTurn[1].source.rpcIds, undefined, 'an unmerged source keeps the old shape');
});

test('an invalid fromSessionId is rejected before the delivery reaches the agent', async t => {
  const { agent, followed, steered, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const response = await fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(deliveryEnvelope('bad-sender-1', { mode: 'queue', form: 'relay', text: '正文', fromSessionId: '   ' })),
  });
  assert.equal(response.status, 400);
  assert.equal(followed.length, 0);
  assert.equal(steered.length, 0);
  assert.equal(agent.inbox.nextTurn.length, 0);
});

test('a rejected inbox.replace falls back to agent.followup instead of losing the queued message', async t => {
  const { agent, followed, state, ctx } = noticeContext(t, { replace: 'reject' });
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await post(deliveryEnvelope('reject-req-1', { mode: 'queue', form: 'relay', text: '第一条' }))).status, 200);
  const first = agent.inbox.nextTurn[0];
  assert.equal((await post(deliveryEnvelope('reject-req-2', { mode: 'queue', form: 'relay', text: '第二条' }))).status, 200);
  assert.equal(state.replaced.length, 0, 'a refused swap must not report a merge');
  assert.equal(followed.length, 2, 'the new message is queued as its own turn');
  assert.equal(agent.inbox.nextTurn.length, 2);
  assert.equal(textOf(agent.inbox.nextTurn[0]), '第一条');
  assert.equal(agent.inbox.nextTurn[0], first, 'the consumed or rejected tail is left untouched');
  assert.equal(agent.inbox.nextTurn[1].id, 'reject-req-2');
});

test('an inbox without replace keeps the old followup path', async t => {
  const { agent, followed, ctx } = noticeContext(t, { replace: 'missing' });
  assert.equal(typeof agent.inbox.replace, 'undefined');
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  await post(deliveryEnvelope('old-req-1', { mode: 'queue', form: 'relay', text: '第一条' }));
  await post(deliveryEnvelope('old-req-2', { mode: 'queue', form: 'relay', text: '第二条' }));
  assert.equal(followed.length, 2);
  assert.equal(agent.inbox.nextTurn.length, 2);
});

test('a merge that would exceed MAX_TEXT_BYTES is refused: the tail stays intact and the new message is queued separately', async t => {
  const { agent, followed, state, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const big = 'a'.repeat(200 * 1024);
  assert.equal((await post(deliveryEnvelope('big-req-1', { mode: 'queue', form: 'notice', text: big, summary: '大消息 1' }))).status, 200);
  const tail = agent.inbox.nextTurn[0];
  const tailText = textOf(tail);
  assert.equal(tailText.length, big.length);
  assert.equal((await post(deliveryEnvelope('big-req-2', { mode: 'queue', form: 'notice', text: big, summary: '大消息 2' }))).status, 200);
  assert.equal(state.replaced.length, 0, 'an over-limit merge must not reach inbox.replace');
  assert.equal(followed.length, 2, 'the over-limit message becomes its own queued turn');
  assert.equal(agent.inbox.nextTurn.length, 2);
  assert.equal(agent.inbox.nextTurn[0], tail, 'the pending tail is unchanged');
  assert.equal(textOf(agent.inbox.nextTurn[0]), tailText);
  assert.equal(agent.inbox.nextTurn[1].id, 'big-req-2');
  assert.equal(textOf(agent.inbox.nextTurn[1]).length, big.length);
});

test('a correlated delivery writes the L0 MessageCorrelation into message.source.correlation and keeps the old shape without it', async t => {
  const { agent, steered, state, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const correlation = { job_id: 'job-1', a2a_task_id: 'a2a-task-1', pending_approval_id: 'prc-1' };
  assert.equal((await post(deliveryEnvelope('corr-steer-1', {
    mode: 'steer', form: 'notice', text: '过程审批', summary: '过程审批', correlation,
  }))).status, 200);
  assert.equal(steered.length, 1);
  assert.deepEqual(steered[0].source.correlation, correlation, 'the context tags reach the DSH host message source');
  assert.equal(steered[0].source.rpcId, 'corr-steer-1');

  // A queued correlated notice merges into the pending tail and keeps the tail's own context.
  assert.equal((await post(deliveryEnvelope('corr-queue-1', {
    mode: 'queue', form: 'notice', text: '第一条', summary: '任务一', correlation: { job_id: 'job-queue-1' },
  }))).status, 200);
  assert.equal(agent.inbox.nextTurn.length, 1);
  assert.deepEqual(agent.inbox.nextTurn[0].source.correlation, { job_id: 'job-queue-1' });
  const replacedBefore = state.replaced.length;
  assert.equal((await post(deliveryEnvelope('corr-queue-2', {
    mode: 'queue', form: 'notice', text: '第二条', summary: '任务二', correlation: { job_id: 'job-queue-2' },
  }))).status, 200);
  assert.equal(state.replaced.length, replacedBefore + 1, 'the merge still goes through the host inbox.replace');
  assert.equal(agent.inbox.nextTurn.length, 1);
  const merged = agent.inbox.nextTurn[0];
  assert.equal(merged.id, 'corr-queue-1');
  assert.deepEqual(merged.source.correlation, { job_id: 'job-queue-1' },
    'a merged tail keeps its own context instead of being retagged by the later message');
  assert.deepEqual(merged.source.rpcIds, ['corr-queue-1', 'corr-queue-2']);
  assert.match(textOf(merged), /第一条/);
  assert.match(textOf(merged), /第二条/);
  // Retrying either original id stays idempotent and leaves the merged message alone.
  assert.equal((await post(deliveryEnvelope('corr-queue-2', {
    mode: 'queue', form: 'notice', text: '第二条', summary: '任务二', correlation: { job_id: 'job-queue-2' },
  }))).status, 200);
  assert.equal(agent.inbox.nextTurn.length, 1, 'the correlated queue tail is not duplicated');
  assert.equal(state.replaced.length, replacedBefore + 1);

  // Without correlation the source object keeps exactly its previous shape.
  const plain = noticeContext(t);
  const plainBase = await startServer(t, plain.ctx);
  const plainPost = body => fetch(`${plainBase}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await plainPost(deliveryEnvelope('plain-relay-1', { mode: 'queue', form: 'relay', text: '无线索正文' }))).status, 200);
  assert.equal(plain.followed.length, 1);
  assert.equal(Object.hasOwn(plain.followed[0].source, 'correlation'), false, 'an uncorrelated message is byte-identical to before');
  assert.deepEqual(plain.followed[0].source, { kind: NOTICE_SOURCE_KIND, form: 'relay', rpcId: 'plain-relay-1' });
});

test('cross-session message metadata reaches source and survives host-side queue merging', async t => {
  const { agent, steered, state, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await post(deliveryEnvelope('msg-host-1', {
    mode: 'steer', form: 'notice', text: '问题正文', summary: '需要回复',
    fromSessionId: 'sender-a', fromHost: 'dsh-a', logicalMessageId: 'public-1', threadId: 'public-1', expectsReply: true,
  }))).status, 200);
  assert.equal(steered.length, 1);
  assert.equal(steered[0].source.logicalMessageId, 'public-1');
  assert.equal(steered[0].source.threadId, 'public-1');
  assert.equal(steered[0].source.expectsReply, true);
  assert.deepEqual(steered[0].source.messages, [{
    logicalMessageId: 'public-1', threadId: 'public-1', fromSessionId: 'sender-a', fromHost: 'dsh-a', expectsReply: true,
  }]);

  assert.equal((await post(deliveryEnvelope('msg-host-2', {
    mode: 'queue', form: 'notice', text: '队列消息一', summary: '消息一',
    fromSessionId: 'sender-a', fromHost: 'dsh-a', logicalMessageId: 'public-2', threadId: 'public-2', expectsReply: false,
  }))).status, 200);
  assert.equal((await post(deliveryEnvelope('msg-host-3', {
    mode: 'queue', form: 'notice', text: '队列消息二', summary: '消息二',
    fromSessionId: 'sender-b', fromHost: 'dsh-b', logicalMessageId: 'public-3', threadId: 'public-2', replyToMessageId: 'public-2', expectsReply: false,
  }))).status, 200);
  assert.equal(agent.inbox.nextTurn.length, 1);
  assert.equal(state.replaced.length, 1);
  const merged = agent.inbox.nextTurn[0];
  assert.deepEqual(merged.source.messages.map(message => message.logicalMessageId), ['public-2', 'public-3']);
  assert.equal(merged.source.messages[1].replyToMessageId, 'public-2');
  assert.match(textOf(merged), /队列消息一/);
  assert.match(textOf(merged), /队列消息二/);

  const invalid = await post(deliveryEnvelope('msg-host-bad', {
    mode: 'steer', form: 'notice', text: '坏消息', summary: '坏消息', logicalMessageId: 'bad\nid',
  }));
  assert.equal(invalid.status, 400);
});

test('an invalid correlation is rejected with 400 before the delivery reaches the agent', async t => {
  const { agent, followed, steered, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = correlation => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(deliveryEnvelope('bad-corr-1', { mode: 'steer', form: 'notice', text: '正文', summary: '摘要', correlation })),
  });
  const rejected = [
    'job-1',
    ['job-1'],
    { bogus: 'x' },
    { job_id: '   ' },
    { job_id: 7 },
    { job_id: 'a\u0000b' },
    { a2a_task_id: 'a'.repeat(513) },
    { pending_approval_id: null },
  ];
  for (const correlation of rejected) {
    const response = await post(correlation);
    assert.equal(response.status, 400, `${JSON.stringify(correlation)} must be a 400`);
    const body = await response.json();
    assert.equal(body.result.ok, false);
  }
  assert.equal(steered.length, 0, 'no rejected request ever reaches agent.steer');
  assert.equal(followed.length, 0, 'no rejected request ever reaches agent.followup');
  assert.equal(agent.inbox.nextTurn.length, 0);
  assert.equal(agent.inbox.nextStep.length, 0);

  // An empty object carries no context: it is accepted and leaves the source shape unchanged.
  const empty = await post({});
  assert.equal(empty.status, 200);
  assert.equal(steered.length, 1);
  assert.equal(Object.hasOwn(steered[0].source, 'correlation'), false);
});

// --- Delivered-but-reported-rejected regression (cross-session send falsely rejected) ---------------

function singleAgentContext(overrides = {}) {
  const followed = [];
  const steered = [];
  const agent = {
    id: 'session-origin',
    inbox: { nextTurn: [], nextStep: [] },
    session: { snapshotEvents: () => [] },
    steer(msg) { steered.push(msg); agent.inbox.nextStep.push(msg); },
    followup(msg) { followed.push(msg); agent.inbox.nextTurn.push(msg); },
    ...overrides,
  };
  const ctx = {
    sessionController: {
      async resolveAgent(id) {
        if (overrides.resolveAgentThrows) throw overrides.resolveAgentThrows;
        return id === 'session-origin' ? { agent } : { error: { code: 'session/not-found', message: 'missing' } };
      },
    },
    sessionPersistence: { async flush() {} },
    ...(overrides.sessionPersistence ? { sessionPersistence: overrides.sessionPersistence } : {}),
  };
  return { agent, followed, steered, ctx };
}

const postTo = (base, body, headers = {}) => fetch(`${base}${SESSION_DELIVER_PATH}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('A: a persistence flush failure after a successful enqueue still returns 200 accepted, never 400', async t => {
  const followed = [];
  const { agent, ctx } = singleAgentContext({
    followup(msg) { followed.push(msg); agent.inbox.nextTurn.push(msg); },
    sessionPersistence: { async flush() { throw new Error('disk full while persisting secret-token'); } },
  });
  const base = await startServer(t, ctx);

  const response = await postTo(base, deliveryEnvelope('flush-fail-1', { mode: 'queue', form: 'relay', text: '已经入队的正文' }));
  assert.equal(response.status, 200, 'a flush failure must never become a 400 rejection');
  assert.deepEqual(await response.json(), {
    type: 'server-response', rpcId: 'flush-fail-1', result: { ok: true, value: { accepted: true } },
  });
  assert.equal(followed.length, 1, 'the message was enqueued exactly once');
  assert.equal(agent.inbox.nextTurn.length, 1);
});

test('B: a followup that throws after pushing the message into the inbox still reports 200 accepted', async t => {
  const followed = [];
  const { agent, ctx } = singleAgentContext({
    followup(msg) {
      followed.push(msg);
      agent.inbox.nextTurn.push(msg);
      throw new Error('host callback failed after enqueue secret-token');
    },
  });
  const base = await startServer(t, ctx);

  const response = await postTo(base, deliveryEnvelope('post-admission-1', { mode: 'queue', form: 'relay', text: '已压入队列的正文' }));
  assert.equal(response.status, 200, 'a throw after the message reached inbox.nextTurn is still a delivery');
  assert.deepEqual(await response.json(), {
    type: 'server-response', rpcId: 'post-admission-1', result: { ok: true, value: { accepted: true } },
  });
  assert.equal(followed.length, 1);
  assert.equal(agent.inbox.nextTurn.length, 1, 'the injected message proves the delivery happened');
});

test('C: an unexpected runtime failure before admission is a 500, while client input errors stay 400', async t => {
  const { ctx } = singleAgentContext({ resolveAgentThrows: new Error('boom internal secret detail') });
  const base = await startServer(t, ctx);

  // An unexpected runtime failure carries no status: it is a server-side 500, not a client rejection.
  const runtime = await postTo(base, deliveryEnvelope('runtime-500-1', { mode: 'queue', form: 'relay', text: '正文' }));
  assert.equal(runtime.status, 500);
  const runtimeBody = await runtime.json();
  assert.equal(runtimeBody.result.ok, false);
  assert.doesNotMatch(runtimeBody.result.error.message, /boom internal|secret/, 'a 5xx must not echo internal detail');

  // A missing sessionId is a client input error: still 400.
  const missingSession = await postTo(base, {
    type: 'client-request',
    rpcId: 'missing-session-1',
    method: '1agents-acp/session/deliver',
    payload: { args: { request: { requestId: 'missing-session-1', mode: 'queue', form: 'relay', text: '正文' } } },
  });
  assert.equal(missingSession.status, 400);
  assert.equal((await missingSession.json()).result.ok, false);

  // Malformed JSON is a client input error: still 400.
  const badJson = await fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json',
  });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).result.ok, false);
});

test('D: anonymous deliver route enforces POST-only, direct loopback socket/Host, no proxy forwarding headers, and safe Origin parsing', async t => {
  const { agent, ctx } = singleAgentContext();
  const handler = createSessionDeliverHandler(ctx);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === SESSION_DELIVER_PATH) {
      void handler(req, res);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${address.port}`;

  // 1. Non-POST method rejected with 405 + Allow: POST
  const getRes = await fetch(`${base}${SESSION_DELIVER_PATH}`, { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');
  assert.equal((await getRes.json()).result.ok, false);

  // 2. Proxy forwarding headers (including tailscale-user-* prefix) rejected with 403 even on loopback socket
  for (const [headerName, headerValue] of [
    ['x-forwarded-for', '100.88.1.2'],
    ['x-forwarded-host', 'scott-mac.tailfb4720.ts.net:3082'],
    ['x-real-ip', '100.88.1.2'],
    ['forwarded', 'for=100.88.1.2'],
    ['tailscale-user-login', 'scott@example.com'],
    ['tailscale-user-name', 'Scott'],
    ['tailscale-user-profile-pic', 'https://example.invalid/avatar.png'],
  ]) {
    const proxied = await postTo(base, deliveryEnvelope(`proxied-${headerName}`, { mode: 'queue', form: 'relay', text: 'blocked' }), {
      [headerName]: headerValue,
    });
    assert.equal(proxied.status, 403, `${headerName} must be rejected`);
    assert.match((await proxied.json()).result.error.message, /Proxied delivery is not allowed/);
  }

  // 3. Malformed Origin (e.g. sandboxed iframe `Origin: null`) returns 403, never 500
  const nullOrigin = await postTo(base, deliveryEnvelope('null-origin', { mode: 'queue', form: 'relay', text: 'blocked' }), {
    Origin: 'null',
  });
  assert.equal(nullOrigin.status, 403);
  assert.match((await nullOrigin.json()).result.error.message, /Cross-origin delivery is not allowed/);

  // 4. Direct invocation with non-loopback socket or Tailscale/external Host header fails closed with 403
  //    (and runs before the 405 method check so remote probes cannot distinguish route existence)
  const callSynthetic = async ({ method = 'POST', remoteAddress, host, requestId = 'synthetic' }) => {
    let statusCode = 200;
    const headers = {};
    let body = '';
    const req = Object.assign((async function* () {
      yield Buffer.from(JSON.stringify(deliveryEnvelope(requestId, { mode: 'queue', form: 'relay', text: 'payload' })));
    })(), {
      method,
      headers: host === undefined ? {} : { host },
      socket: { remoteAddress },
    });
    const res = {
      setHeader(name, value) { headers[name.toLowerCase()] = value; },
      set statusCode(code) { statusCode = code; },
      get statusCode() { return statusCode; },
      end(chunk) { body += String(chunk ?? ''); },
    };
    await handler(req, res);
    return { statusCode, body: JSON.parse(body) };
  };

  for (const probe of [
    { remoteAddress: '100.88.227.56', host: '127.0.0.1:3082' },
    { method: 'GET', remoteAddress: '100.88.227.56', host: '127.0.0.1:3082' },
    { remoteAddress: undefined, host: '127.0.0.1:3082' },
    { remoteAddress: '127.0.0.1', host: 'scott-mac.tailfb4720.ts.net:3082' },
    { remoteAddress: '127.0.0.1', host: '127.0.0.1.evil.example:3082' },
    { remoteAddress: '127.0.0.1', host: '127.0.0.1@evil.example:3082' },
    { remoteAddress: '127.0.0.1', host: undefined },
  ]) {
    const out = await callSynthetic(probe);
    assert.equal(out.statusCode, 403, `expected 403 for ${JSON.stringify(probe)}`);
    assert.equal(out.body.result.ok, false);
    assert.match(out.body.result.error.message, /Loopback delivery only/);
  }

  // 5. Nothing was delivered by any rejected attempt; valid direct localhost, same-origin, and
  //    local dsh-token-gateway (loopback Host rewrite without forwarding headers) deliveries succeed.
  assert.equal(agent.inbox.nextTurn.length, 0);
  const okRes = await fetch(`http://localhost:${address.port}${SESSION_DELIVER_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(deliveryEnvelope('direct-localhost-ok', { mode: 'queue', form: 'relay', text: 'delivered' })),
  });
  assert.equal(okRes.status, 200);
  assert.equal(agent.inbox.nextTurn.length, 1);

  const sameOriginRes = await postTo(base, deliveryEnvelope('same-origin-ok', { mode: 'steer', form: 'notice', summary: 'ok', text: 'same origin' }), {
    Origin: base,
  });
  assert.equal(sameOriginRes.status, 200);
  assert.equal(agent.inbox.nextStep.length, 1);

  const tokenGatewayRes = await callSynthetic({
    remoteAddress: '127.0.0.1',
    host: '127.0.0.1:3466',
    requestId: 'token-gateway-shape-ok',
  });
  assert.equal(tokenGatewayRes.statusCode, 200);
  assert.equal(tokenGatewayRes.body.result.ok, true);
});

test('replacePendingQueueTail deduplicates Async Todo Snapshot blocks and keeps only the latest boardRevision at the end', async t => {
  const { agent, ctx } = noticeContext(t);
  const base = await startServer(t, ctx);
  const post = body => fetch(`${base}${SESSION_DELIVER_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const snap = (rev, item) => `[Async Todo Snapshot · board r${rev}]\nactive 1 · parked_waiting 0 · blocked_human 0 · terminal 2\n- ${item} “任务” [awaiting_acceptance]\n（已结束 2 项已折叠；完整列表查 todo）`;
  const text1 = `[A2A任务通知] 任务已完成\n任务一\n\n---\nnoticeId=n1\nstate=TASK_STATE_COMPLETED\n\n${snap(31, 't1')}`;
  const text2 = `[A2A任务通知] 任务已完成\n任务二\n\n---\nnoticeId=n2\nstate=TASK_STATE_COMPLETED\n\n${snap(31, 't2')}`;
  const text3 = `[A2A任务通知] 任务已完成\n任务三\n\n---\nnoticeId=n3\nstate=TASK_STATE_COMPLETED\n\n${snap(32, 't3')}`;

  assert.equal((await post(deliveryEnvelope('snap-1', { mode: 'queue', form: 'notice', text: text1, summary: '一' }))).status, 200);
  assert.equal((await post(deliveryEnvelope('snap-2', { mode: 'queue', form: 'notice', text: text2, summary: '二' }))).status, 200);
  let merged = textOf(agent.inbox.nextTurn[0]);
  assert.equal((merged.match(/\[Async Todo Snapshot · board r\d+\]/g) ?? []).length, 1);
  assert.ok(merged.endsWith(snap(31, 't2')));
  assert.ok(merged.includes('noticeId=n1') && merged.includes('noticeId=n2'));

  assert.equal((await post(deliveryEnvelope('snap-3', { mode: 'queue', form: 'notice', text: text3, summary: '三' }))).status, 200);
  merged = textOf(agent.inbox.nextTurn[0]);
  assert.equal((merged.match(/\[Async Todo Snapshot · board r\d+\]/g) ?? []).length, 1);
  assert.ok(!merged.includes('board r31'));
  assert.ok(merged.endsWith(snap(32, 't3')));
  assert.ok(merged.includes('noticeId=n1') && merged.includes('noticeId=n2') && merged.includes('noticeId=n3'));
  assert.deepEqual(agent.inbox.nextTurn[0].source.rpcIds, ['snap-1', 'snap-2', 'snap-3']);
});
