import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { SessionDelivery, formatMergedBatchText, formatSessionMessageMetadata } from '../src/a2a/session-delivery.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import { parseSessionInboxArgs, parseSessionReplyArgs, parseSessionSendArgs } from '../bin/session.js';
import { createA2AApprovalMcpHandler } from '../src/a2a/approval-mcp.js';

interface HostCall { sessionId: string; text: string; request: Record<string, unknown> }

async function recordingHost(t: TestContext, behavior: (sessionId: string) => 'accept' | 'reject' = () => 'accept') {
  const calls: HostCall[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}') as { rpcId?: string; payload?: { args?: { request?: Record<string, unknown> } } };
      const request = body.payload?.args?.request ?? {};
      const sessionId = String(request.sessionId ?? '');
      const content = request.content as Array<{ text?: string }> | undefined;
      calls.push({ sessionId, text: String(request.text ?? content?.[0]?.text ?? ''), request });
      if (behavior(sessionId) === 'reject') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: false } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { calls, url: `http://127.0.0.1:${address.port}` };
}

async function gatewayFixture(t: TestContext, storageBackend: 'json' | 'sqlite' = 'json', behavior?: (sessionId: string) => 'accept' | 'reject') {
  const root = await mkdtemp(join(tmpdir(), `session-reply-inbox-${storageBackend}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t, behavior);
  const config: A2AGatewayConfig = {
    stateDirectory: root,
    port: 0,
    storageBackend,
    remotes: {},
    pollIntervalMs: 60_000,
    sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url, timeoutMs: 2000 }) },
  };
  const gateway = new RemoteAgentGateway(config);
  t.after(() => gateway.close());
  await gateway.invoke('session_bind', { originSessionId: 'session-a', host: 'dsh', sessionId: 'session-a' });
  await gateway.invoke('session_bind', { originSessionId: 'session-b', host: 'dsh', sessionId: 'session-b' });
  return { gateway, host, root };
}

test('cross-session send exposes only minimal reply metadata and reply-by-id routes back to the sender', async t => {
  const { gateway, host } = await gatewayFixture(t);
  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'root-1',
    text: '请确认这个结论', expectsReply: true,
  }) as any;
  assert.match(sent.threadId, /^session-thread:[a-f0-9]{64}$/);
  assert.equal(sent.expectsReply, true);
  assert.match(host.calls[0]!.text, /^\[跨会话留言\]\nmsg_id: root-1\n请回复。\n---\n请确认这个结论$/);
  assert.doesNotMatch(host.calls[0]!.text, /msg_thread_id|msg_from_session_id|msg_from_host|msg_expects_reply/);

  const replay = await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'root-1',
    text: '请确认这个结论', expectsReply: true,
  }) as any;
  assert.equal(replay.threadId, sent.threadId);
  assert.equal(host.calls.length, 1);

  const before = await gateway.invoke('session_message_inbox', { sessionId: 'session-b', host: 'dsh', pendingOnly: true }) as any;
  assert.equal(before.total, 1);
  assert.equal(before.items[0].replyState, 'awaiting_reply');

  const replied = await gateway.invoke('session_message_reply', {
    fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: 'root-1', messageId: 'reply-1', text: '确认无误',
  }) as any;
  assert.equal(replied.toSessionId, 'session-a');
  assert.equal(replied.threadId, sent.threadId);
  assert.equal(host.calls.length, 2);
  assert.match(host.calls[1]!.text, /^\[跨会话回复\]\nmsg_id: reply-1\n无需回复。\n---\n确认无误$/);
  assert.doesNotMatch(host.calls[1]!.text, /msg_reply_to_message_id|msg_original_|msg_thread_id|msg_from_session_id|msg_from_host/);
  const replyReplay = await gateway.invoke('session_message_reply', {
    fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: 'root-1', messageId: 'reply-1', text: '确认无误',
  }) as any;
  assert.equal(replyReplay.threadId, sent.threadId);
  assert.equal(host.calls.length, 2);

  const after = await gateway.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', pendingOnly: true }) as any;
  assert.equal(after.total, 0);
  const all = await gateway.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', direction: 'received' }) as any;
  assert.equal(all.items[0].replyState, 'replied');
  assert.equal(all.items[0].replyCount, 1);
  assert.ok(all.items[0].firstReplyAt);
  assert.equal(all.items[0].lastReplyAt, all.items[0].firstReplyAt);
  assert.equal(all.items[0].closedAt, all.items[0].firstReplyAt);
  assert.equal(all.items[0].lastMessageId, 'reply-1');
  const storedReply = gateway.sessions.get({ originSessionId: 'session-a', messageId: 'reply-1' });
  assert.equal(storedReply.notice?.form === 'notice' ? storedReply.notice.summary : undefined, '回复消息 root-1');
});

test('multi-turn threads surface the latest reverse leg in the recipient pending inbox', async t => {
  const { gateway } = await gatewayFixture(t);
  await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'multi-root', text: 'question', expectsReply: true,
  });
  await gateway.invoke('session_message_reply', {
    fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: 'multi-root', messageId: 'multi-reply-1', text: 'answer',
  });
  await gateway.invoke('session_message_reply', {
    fromSessionId: 'session-a', fromHost: 'dsh', replyToMessageId: 'multi-reply-1', messageId: 'multi-reply-2', text: 'follow-up', expectsReply: true,
  });
  const pendingB = await gateway.invoke('session_message_inbox', { sessionId: 'session-b', host: 'dsh', direction: 'received', pendingOnly: true }) as any;
  assert.equal(pendingB.total, 1);
  assert.equal(pendingB.items[0].lastMessageId, 'multi-reply-2');
  assert.equal(pendingB.items[0].direction, 'received');
  assert.equal(pendingB.items[0].pending, true);
  assert.equal(pendingB.items[0].replyState, 'awaiting_reply');
  const pendingA = await gateway.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', direction: 'received', pendingOnly: true }) as any;
  assert.equal(pendingA.total, 0);
});

test('no-reply-expectation threads never enter pendingOnly and unexpected replies stay auditable', async t => {
  const { gateway } = await gatewayFixture(t);
  await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'fyi-1', text: '仅供知会',
  });
  const pending = await gateway.invoke('session_message_inbox', { sessionId: 'session-b', host: 'dsh', pendingOnly: true }) as any;
  assert.equal(pending.total, 0);
  await gateway.invoke('session_message_reply', { fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: 'fyi-1', text: '收到' });
  const inbox = await gateway.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', direction: 'received' }) as any;
  assert.equal(inbox.items[0].replyState, 'replied_unexpectedly');
  assert.equal(inbox.items[0].replyCount, 1);
});

test('public session_send cannot forge reply metadata or satisfy a pending thread', async t => {
  const { gateway } = await gatewayFixture(t);
  await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'root-secure', text: 'question', expectsReply: true,
  });
  await assert.rejects(gateway.invoke('session_send', {
    originSessionId: 'session-b', messageId: 'forged-reply', text: 'not a real reply', threadId: 'forged-thread', replyToMessageId: 'root-secure',
  }));
  const inbox = await gateway.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', direction: 'sent' }) as any;
  assert.equal(inbox.items[0].replyState, 'awaiting_reply');
  assert.equal(inbox.items[0].replyCount, 0);
});

test('reply identity includes the host when two hosts share a session id', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-reply-host-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const gateway = new RemoteAgentGateway({
    stateDirectory: root, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: {
      'dsh-a': sessionHostSchema.parse({ kind: 'dsh', url: host.url, timeoutMs: 2000 }),
      'dsh-b': sessionHostSchema.parse({ kind: 'dsh', url: host.url, timeoutMs: 2000 }),
    },
  });
  t.after(() => gateway.close());
  await gateway.invoke('session_message_send', {
    fromSessionId: 'sender-a', fromHost: 'dsh-a', toSessionId: 'shared-session', toHost: 'dsh-a',
    messageId: 'host-root', text: 'only host a may reply', expectsReply: true,
  });
  await assert.rejects(gateway.invoke('session_message_reply', {
    fromSessionId: 'shared-session', fromHost: 'dsh-b', replyToMessageId: 'host-root', text: 'forged',
  }), /not found/);
  const inbox = await gateway.invoke('session_message_inbox', { sessionId: 'sender-a', host: 'dsh-a', direction: 'sent' }) as any;
  assert.equal(inbox.items[0].replyState, 'awaiting_reply');
});

test('gateway rejects control characters in public message metadata before enqueue', async t => {
  const { gateway } = await gatewayFixture(t);
  await assert.rejects(gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', toSessionId: 'session-b', messageId: 'bad\nid', text: 'x',
  }), /control characters/);
  await assert.rejects(gateway.invoke('session_message_send', {
    fromSessionId: 'bad\nsender', toSessionId: 'session-b', text: 'x',
  }), /control characters/);
});

test('a reply to an unbound target queue routes back to the bound sender', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-reply-unbound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const gateway = new RemoteAgentGateway({
    stateDirectory: root, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url, timeoutMs: 2000 }) },
  });
  t.after(() => gateway.close());
  await gateway.invoke('session_bind', { originSessionId: 'session-a', host: 'dsh', sessionId: 'session-a' });
  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'unbound-b', messageId: 'unbound-root', text: '请回复', expectsReply: true,
  }) as any;
  assert.equal(sent.queuedOn, 'target');
  const replied = await gateway.invoke('session_message_reply', {
    fromSessionId: 'unbound-b', fromHost: 'dsh', replyToMessageId: 'unbound-root', text: '已回复',
  }) as any;
  assert.equal(replied.queuedOn, 'owner');
  assert.equal(replied.toSessionId, 'session-a');
  assert.equal(replied.threadId, sent.threadId);
  const inbox = await gateway.invoke('session_message_inbox', { sessionId: 'unbound-b', host: 'dsh', direction: 'sent' }) as any;
  assert.equal(inbox.items[0].replyState, 'replied');
});

test('reply resolution fails closed for unknown, wrong-recipient, and unaccepted parents', async t => {
  const { gateway, root } = await gatewayFixture(t);
  await assert.rejects(gateway.invoke('session_message_reply', { fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: 'missing', text: 'x' }), /not found/);
  await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: 'root-2', text: 'hello', expectsReply: true,
  });
  await assert.rejects(gateway.invoke('session_message_reply', { fromSessionId: 'session-c', fromHost: 'dsh', replyToMessageId: 'root-2', text: 'x' }), /not found/);

  const sessions = new SessionDelivery(join(root, 'direct'), { dsh: sessionHostSchema.parse({ kind: 'dsh', url: 'http://127.0.0.1:9' }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'owner', host: 'dsh', sessionId: 'recipient' });
  sessions.enqueue({ originSessionId: 'owner', messageId: 'pending-root', fromSessionId: 'sender', fromHost: 'dsh', text: 'pending', expectsReply: true, threadId: 'pending-root' });
  await assert.rejects(async () => sessions.resolveReply({ replyToMessageId: 'pending-root', fromSessionId: 'recipient' }), /not been accepted/);
});

test('inbox counts only accepted replies and survives JSON/SQLite restart', async t => {
  for (const storageBackend of ['json', 'sqlite'] as const) {
    const { gateway, host, root } = await gatewayFixture(t, storageBackend);
    await gateway.invoke('session_message_send', {
      fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: 'session-b', messageId: `root-${storageBackend}`, text: 'body', expectsReply: true,
    });
    await gateway.invoke('session_message_reply', { fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: `root-${storageBackend}`, text: 'reply' });
    await gateway.close();

    const restored = new RemoteAgentGateway({
      stateDirectory: root, port: 0, storageBackend, remotes: {}, pollIntervalMs: 60_000,
      sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url, timeoutMs: 2000 }) },
    });
    t.after(() => restored.close());
    const inbox = await restored.invoke('session_message_inbox', { sessionId: 'session-a', host: 'dsh', direction: 'received' }) as any;
    assert.equal(inbox.items[0].replyState, 'replied');
    assert.equal(inbox.items[0].replyCount, 1);
  }
});

test('inbox ignores accepted records that do not follow the root message reply route', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-route-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'recipient', host: 'dsh', sessionId: 'recipient' });
  sessions.enqueue({ originSessionId: 'recipient', messageId: 'route-root', fromSessionId: 'sender', fromHost: 'dsh', text: 'question', expectsReply: true, threadId: 'route-root', preview: 'question' });
  await sessions.reconcile();
  sessions.enqueueTarget({ targetKey: 'session-msg:dsh:attacker', host: 'dsh', sessionId: 'attacker', messageId: 'wrong-route', fromSessionId: 'attacker', fromHost: 'dsh', text: 'spoof', replyToMessageId: 'route-root', threadId: 'route-root' });
  await sessions.reconcile();
  const inbox = sessions.inbox({ sessionId: 'recipient', host: 'dsh', direction: 'received', pendingOnly: true });
  assert.equal(inbox.total, 1);
  assert.equal(inbox.items[0]!.replyCount, 0);
});

test('inbox keeps reused custom message ids isolated by thread and reply route', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-reused-id-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url }) });
  t.after(() => sessions.close());
  for (const id of ['a', 'b', 'c', 'd']) sessions.bind({ originSessionId: id, host: 'dsh', sessionId: id });
  sessions.enqueue({ originSessionId: 'b', messageId: 'shared-id', fromSessionId: 'a', fromHost: 'dsh', text: 'question a', expectsReply: true, threadId: 'thread-a' });
  sessions.enqueue({ originSessionId: 'd', messageId: 'shared-id', fromSessionId: 'c', fromHost: 'dsh', text: 'question c', expectsReply: true, threadId: 'thread-c' });
  await sessions.reconcile();
  sessions.enqueue({ originSessionId: 'a', messageId: 'reply-a', fromSessionId: 'b', fromHost: 'dsh', text: 'answer a', replyToMessageId: 'shared-id', threadId: 'thread-a' });
  sessions.enqueue({ originSessionId: 'c', messageId: 'reply-c', fromSessionId: 'd', fromHost: 'dsh', text: 'answer c', replyToMessageId: 'shared-id', threadId: 'thread-c' });
  await sessions.reconcile();
  const inboxA = sessions.inbox({ sessionId: 'a', host: 'dsh', direction: 'received' });
  const inboxC = sessions.inbox({ sessionId: 'c', host: 'dsh', direction: 'received' });
  assert.equal(inboxA.total, 1);
  assert.equal(inboxC.total, 1);
  assert.equal(inboxA.items[0]!.threadId, 'thread-a');
  assert.equal(inboxC.items[0]!.threadId, 'thread-c');
  assert.equal(inboxA.items[0]!.replyCount, 1);
  assert.equal(inboxC.items[0]!.replyCount, 1);
});

test('a pending reply does not satisfy pendingOnly until the host accepts it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-pending-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'recipient', host: 'dsh', sessionId: 'recipient' });
  sessions.enqueue({ originSessionId: 'recipient', messageId: 'root-pending', fromSessionId: 'sender', fromHost: 'dsh', text: 'question', expectsReply: true, threadId: 'root-pending', preview: 'question' });
  await sessions.reconcile();
  sessions.enqueueTarget({ targetKey: 'session-msg:dsh:sender', host: 'dsh', sessionId: 'sender', messageId: 'reply-pending', fromSessionId: 'recipient', fromHost: 'dsh', text: 'answer', replyToMessageId: 'root-pending', threadId: 'root-pending' });
  const inbox = sessions.inbox({ sessionId: 'recipient', host: 'dsh', pendingOnly: true });
  assert.equal(inbox.total, 1);
  assert.equal(inbox.items[0]!.replyState, 'awaiting_reply');
  assert.equal(inbox.items[0]!.replyCount, 0);
});

test('inbox pagination reports total and hasMore across thread pages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'session-inbox-pagination-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await recordingHost(t);
  const sessions = new SessionDelivery(root, { dsh: sessionHostSchema.parse({ kind: 'dsh', url: host.url }) });
  t.after(() => sessions.close());
  sessions.bind({ originSessionId: 'recipient', host: 'dsh', sessionId: 'recipient' });
  for (const index of [1, 2, 3]) sessions.enqueue({ originSessionId: 'recipient', messageId: `page-${index}`, fromSessionId: 'sender', fromHost: 'dsh', text: `message ${index}`, threadId: `thread-${index}` });
  await sessions.reconcile();
  const first = sessions.inbox({ sessionId: 'sender', host: 'dsh', direction: 'sent', limit: 2, offset: 0 });
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  const last = sessions.inbox({ sessionId: 'sender', host: 'dsh', direction: 'sent', limit: 2, offset: 2 });
  assert.equal(last.total, 3);
  assert.equal(last.items.length, 1);
  assert.equal(last.hasMore, false);
});

test('merged queue segments keep each public message id and reply expectation', () => {
  const metadata = formatSessionMessageMetadata({ messageId: 'm-1', expectsReply: true });
  assert.match(metadata, /msg_id: m-1/);
  assert.match(metadata, /请回复。/);
  assert.doesNotMatch(metadata, /msg_thread_id|msg_from_session_id|msg_from_host|msg_expects_reply/);
  const merged = formatMergedBatchText([
    { messageId: 'm-1', threadId: 'thread-1', fromSessionId: 'a', expectsReply: true, createdAt: '2026-12-06T00:00:00.000Z', text: 'first' },
    { messageId: 'm-2', threadId: 'thread-1', fromSessionId: 'b', replyToMessageId: 'm-1', expectsReply: false, createdAt: '2026-12-06T00:00:01.000Z', text: 'second' },
  ]);
  assert.match(merged, /msg_id: m-1/);
  assert.match(merged, /msg_id: m-2/);
  assert.match(merged, /请回复。/);
  assert.match(merged, /无需回复。/);
  assert.doesNotMatch(merged, /msg_reply_to_message_id|msg_thread_id|msg_from_session_id|msg_from_host|msg_expects_reply|时间:/);
  // Real gateway messages already embed `msg_id:` and reply hints; merging must not print them twice.
  const deduped = formatMergedBatchText([
    { messageId: 'inline-1', fromSessionId: 'a', expectsReply: true, createdAt: '2026-12-06T00:00:00.000Z',
      text: '[跨会话留言]\nmsg_id: inline-1\n请回复。\n---\nfirst' },
    { messageId: 'inline-2', fromSessionId: 'b', replyToMessageId: 'inline-1', expectsReply: false, createdAt: '2026-12-06T00:00:01.000Z',
      text: '[跨会话回复]\nmsg_id: inline-2\n无需回复。\n---\nsecond' },
  ]);
  assert.equal((deduped.match(/msg_id: inline-1/g) ?? []).length, 1);
  assert.equal((deduped.match(/msg_id: inline-2/g) ?? []).length, 1);
  assert.equal((deduped.match(/请回复。/g) ?? []).length, 1);
  assert.equal((deduped.match(/无需回复。/g) ?? []).length, 1);
});

test('a message id extracted from a merged batch can be replied to through the gateway', async t => {
  const { gateway, host } = await gatewayFixture(t);
  const threadId = `session-thread:${'a'.repeat(64)}`;
  gateway.sessions.enqueue({ originSessionId: 'session-b', messageId: 'merge-1', fromSessionId: 'session-a', fromHost: 'dsh', text: 'first', expectsReply: true, threadId, notice: { form: 'notice', summary: 'first' } });
  gateway.sessions.enqueue({ originSessionId: 'session-b', messageId: 'merge-2', fromSessionId: 'session-a', fromHost: 'dsh', text: 'second', expectsReply: false, threadId, notice: { form: 'notice', summary: 'second' } });
  await gateway.sessions.reconcile();
  assert.equal(host.calls.length, 1);
  assert.match(host.calls[0]!.text, /msg_id: merge-1/);
  assert.match(host.calls[0]!.text, /msg_id: merge-2/);
  const extracted = /msg_id: (\S+)/.exec(host.calls[0]!.text)?.[1];
  assert.equal(extracted, 'merge-1');
  const replied = await gateway.invoke('session_message_reply', {
    fromSessionId: 'session-b', fromHost: 'dsh', replyToMessageId: extracted!, text: 'merged reply',
  }) as any;
  assert.equal(replied.toSessionId, 'session-a');
  assert.equal(host.calls.length, 2);
  assert.match(host.calls[1]!.text, /^\[跨会话回复\]\nmsg_id: session-msg:[0-9a-f-]{36}\n无需回复。\n---\nmerged reply$/);
  assert.doesNotMatch(host.calls[1]!.text, /msg_reply_to_message_id/);
});

test('approval MCP injects identity for send/reply/inbox and rejects caller-supplied destinations on reply', async t => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:1', defaultHostSessionId: 'session-a', defaultSessionHost: 'dsh',
    fetch: (async (_url: unknown, init?: { body?: unknown }) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch,
  });
  const send = (name: string, args: Record<string, unknown>) => mcp.handleJsonRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  await send('conversation_send', { toSessionId: 'session-b', text: 'hello', expectsReply: true });
  await send('conversation_send', { replyToMessageId: 'root-1', text: 'reply', expectsReply: true });
  await send('conversation_inbox', { pendingOnly: true });
  assert.deepEqual(calls.map(call => call.method), ['session_message_send', 'session_message_reply', 'session_message_inbox']);
  assert.equal(calls[0]!.params.fromSessionId, 'session-a');
  assert.equal(calls[0]!.params.fromHost, 'dsh');
  assert.equal(calls[0]!.params.expectsReply, true);
  assert.equal(calls[1]!.params.fromSessionId, 'session-a');
  assert.equal(calls[1]!.params.fromHost, 'dsh');
  assert.equal(calls[1]!.params.expectsReply, true);
  assert.equal('toSessionId' in calls[1]!.params, false);
  assert.equal(calls[2]!.params.sessionId, 'session-a');
  assert.equal(calls[2]!.params.host, 'dsh');
  const forged = await send('conversation_send', { replyToMessageId: 'root-1', text: 'reply', toSessionId: 'victim' }) as any;
  assert.equal(forged.result.isError, true);
  assert.equal(calls.length, 3);
});

test('CLI parsers support send reply expectations, reply-by-id, and inbox filters', () => {
  const env = { DSH_SESSION_ID: 'sender', ONEAGENTS_SESSION_HOST: 'dsh' } as NodeJS.ProcessEnv;
  assert.deepEqual(parseSessionSendArgs(['--to', 'target', '--expects-reply', 'hello'], env), {
    toSessionId: 'target', fromSessionId: 'sender', fromHost: 'dsh', text: 'hello', url: 'http://127.0.0.1:36814', json: false, expectsReply: true,
  });
  assert.equal('expectsReply' in parseSessionSendArgs(['--to', 'target', '--expects-reply=false', 'hello'], env), false);
  assert.deepEqual(parseSessionReplyArgs(['--reply-to', 'm-1', '--expects-reply', 'hello'], env), {
    replyToMessageId: 'm-1', fromSessionId: 'sender', fromHost: 'dsh', text: 'hello', url: 'http://127.0.0.1:36814', json: false, expectsReply: true,
  });
  assert.deepEqual(parseSessionInboxArgs(['--pending-only', '--direction', 'received', '--limit', '10'], env), {
    sessionId: 'sender', url: 'http://127.0.0.1:36814', json: false, direction: 'received', pendingOnly: true, limit: 10,
  });
  assert.throws(() => parseSessionReplyArgs(['--reply-to', 'm-1', '--to', 'other', 'x'], env), /Unknown option/);
});

test('session reply and inbox CLI commands call the expected gateway methods', async t => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}') as { method: string; params: Record<string, unknown> };
      calls.push(body);
      const result = body.method === 'session_message_reply'
        ? { messageId: 'reply-cli', toHost: 'dsh', toSessionId: 'sender', status: 'accepted', queuedOn: 'owner' }
        : { items: [], total: 0, hasMore: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const env = { ...process.env, DSH_SESSION_ID: '', ONEAGENTS_SESSION_ID: '', ONEAGENTS_SESSION_HOST: 'dsh' };
  const run = (args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'bin/acp-service.ts', 'session', ...args], { cwd, env, timeout: 60_000 });
  const reply = await run(['reply', '--reply-to', 'root-1', '--from', 'receiver', '--url', url, '--json', 'hello']);
  assert.equal(JSON.parse(reply.stdout).messageId, 'reply-cli');
  const inbox = await run(['inbox', '--session', 'receiver', '--host', 'dsh', '--pending-only', '--url', url, '--json']);
  assert.deepEqual(JSON.parse(inbox.stdout), { items: [], total: 0, hasMore: false });
  assert.deepEqual(calls.map(call => call.method), ['session_message_reply', 'session_message_inbox']);
  assert.equal(calls[0]!.params.replyToMessageId, 'root-1');
  assert.equal(calls[0]!.params.fromSessionId, 'receiver');
  assert.equal(calls[0]!.params.fromHost, 'dsh');
  assert.equal(calls[1]!.params.sessionId, 'receiver');
  assert.equal(calls[1]!.params.pendingOnly, true);
});

test('session_message_inbox accepts a bare DSH UUID session id and finds the canonical thread', async t => {
  const { gateway } = await gatewayFixture(t);
  const bare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const canonical = `session-${bare}`;
  await gateway.invoke('session_bind', { originSessionId: 'dsh-bare-origin', host: 'dsh', sessionId: bare });
  await gateway.invoke('session_message_send', {
    fromSessionId: 'session-a', fromHost: 'dsh', toSessionId: bare, toHost: 'dsh',
    messageId: 'bare-inbox-root', text: 'hello inbox', expectsReply: true,
  });
  const withHost = await gateway.invoke('session_message_inbox', { sessionId: bare, host: 'dsh', direction: 'received' }) as any;
  assert.equal(withHost.total, 1);
  assert.equal(withHost.items[0].toSessionId, canonical);
  assert.equal(withHost.items[0].replyState, 'awaiting_reply');
  const inferred = await gateway.invoke('session_message_inbox', { sessionId: bare }) as any;
  assert.equal(inferred.total, 1);
  const canonicalInbox = await gateway.invoke('session_message_inbox', { sessionId: canonical, host: 'dsh' }) as any;
  assert.equal(canonicalInbox.total, 1);
});

test('a DSH bare UUID sender can reply by message id and the reply routes to its canonical session', async t => {
  const { gateway, host } = await gatewayFixture(t);
  const a = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const b = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  await gateway.invoke('session_bind', { originSessionId: 'bare-origin-a', host: 'dsh', sessionId: a });
  await gateway.invoke('session_bind', { originSessionId: 'bare-origin-b', host: 'dsh', sessionId: b });
  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: a, fromHost: 'dsh', toSessionId: b, toHost: 'dsh', messageId: 'bare-reply-root', text: 'question', expectsReply: true,
  }) as any;
  assert.equal(sent.fromSessionId, `session-${a}`);
  assert.equal(sent.toSessionId, `session-${b}`);
  const reply = await gateway.invoke('session_message_reply', {
    fromSessionId: b, replyToMessageId: 'bare-reply-root', messageId: 'bare-reply-1', text: 'answer',
  }) as any;
  assert.equal(reply.fromSessionId, `session-${b}`);
  assert.equal(reply.toSessionId, `session-${a}`);
  assert.equal(reply.toHost, 'dsh');
  assert.equal(reply.status, 'accepted');
  assert.equal(host.calls.at(-1)!.sessionId, `session-${a}`);
});
