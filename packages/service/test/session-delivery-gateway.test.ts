import { testCapacity } from './capacity-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { REMOTE_AGENT_METHODS, RemoteAgentGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

class Backend implements A2ABackend {
  private nextSession = 0;
  readonly runs: Array<{ finish: (result: A2ARunResult) => void }> = [];

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `remote-session-${++this.nextSession}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }

  async run(_target: A2ATarget, _prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await operation();
    if (predicate(result)) return result;
    if (Date.now() >= deadline) throw new Error('Session delivery test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

type GatewayConfig = ConstructorParameters<typeof RemoteAgentGateway>[0];
type RecordedRequest = { url: string; authorization?: string; body: any };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'session-delivery-gateway-'));
  const backend = new Backend();
  const dsh = { mode: 'accept' as 'accept' | 'reject' | 'disconnect' | 'auth401' | 'auth403', requests: [] as RecordedRequest[], webhooks: [] as RecordedRequest[] };
  const localHost = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const request = { url: req.url!, authorization: req.headers.authorization, body: JSON.parse(raw) };
      if (req.method === 'POST' && req.url === '/notice') {
        dsh.webhooks.push(request);
        res.writeHead(204); res.end();
        return;
      }
      if (req.method !== 'POST' || req.url !== '/api/session/prompt') {
        res.writeHead(404); res.end();
        return;
      }
      dsh.requests.push(request);
      if (dsh.mode === 'disconnect') { req.socket.destroy(); return; }
      if (dsh.mode === 'auth401' || dsh.mode === 'auth403') {
        res.writeHead(dsh.mode === 'auth401' ? 401 : 403, { 'Content-Type': 'text/plain' });
        res.end('synthetic secret unauthorized detail');
        return;
      }
      if (dsh.mode === 'reject') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: request.body.rpcId,
          result: { ok: false, error: { code: 'temporarily-unavailable', message: 'retry later' } } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: request.body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { res.writeHead(400); res.end(); });
  });
  const dshUrl = await listen(localHost);
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const remoteHost = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const remoteUrl = await listen(remoteHost);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl, stateDirectory: join(root, 'remote'), token: 'synthetic-remote-token', defaultAgentPreset: 'coding' });
  const config: GatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0,
    storageBackend: 'json',
    remotes: { remote: { url: remoteUrl, token: 'synthetic-remote-token' } },
    sessionHosts: {
      dsh: { kind: 'dsh', url: dshUrl, headers: { Authorization: 'Bearer synthetic-dsh-token' }, timeoutMs: 1000 },
      other: { kind: 'dsh', url: dshUrl, timeoutMs: 1000 },
    },
    notificationTargets: { legacy: { url: `${dshUrl}/notice`, token: 'synthetic-notice-token' } },
    pollIntervalMs: 50,
  };
  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => {
    for (const gateway of gateways) await gateway.close();
    await host.close();
    await Promise.all([stop(remoteHost), stop(localHost)]);
    await rm(root, { recursive: true, force: true });
  });
  return { root, backend, dsh, config, gateway: (input: GatewayConfig = config) => {
    const gateway = new RemoteAgentGateway(input);
    gateways.add(gateway);
    return gateway;
  } };
}

const originSessionId = 'synthetic-parent-a';
const binding = { originSessionId, host: 'dsh', sessionId: 'existing-dsh-session' };
const spawn = { originSessionId, remote: 'remote', cwd: '/synthetic/project', prompt: 'Produce a synthetic result', agentPreset: 'coding' };
const delivery = (gateway: RemoteAgentGateway, messageId: string, origin = originSessionId): Promise<any> =>
  gateway.invoke('session_delivery_get', { originSessionId: origin, messageId });
const hostMessageId = (messageId: string, origin = originSessionId): string =>
  `1agents-session:${createHash('sha256').update(JSON.stringify([origin, messageId])).digest('hex')}`;

async function accepted(gateway: RemoteAgentGateway, messageId: string, origin = originSessionId): Promise<any> {
  return until(async () => { await gateway.reconcile(); return delivery(gateway, messageId, origin); }, receipt => receipt.status === 'accepted');
}

test('bound A2A completion queues to the existing host session and remains in inbox until business acknowledgement', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  await gateway.invoke('session_bind', binding);
  const task = await gateway.invoke('remote_agent_spawn', { ...spawn, notificationTarget: 'legacy' }) as any;
  await until(async () => f.backend.runs.length, count => count === 1);
  const finalAnswer = 'Synthetic PPT output is ready\n[Download PPT](https://example.test/synthetic.pptx)';
  f.backend.runs[0]!.finish({ outcome: 'completed', text: finalAnswer });
  const inbox = await until(async () => {
    await gateway.reconcile();
    return gateway.invoke('remote_agent_inbox', { originSessionId }) as Promise<any>;
  }, result => result.notices.length === 1);
  const notice = inbox.notices[0], messageId = `a2a-notice:${notice.noticeId}`;
  const receipt = await accepted(gateway, messageId);
  assert.equal(receipt.attempts, 1);
  assert.equal(receipt.messageId, messageId);
  assert.equal(receipt.hostReceiptId, hostMessageId(messageId));
  assert.equal(receipt.processedAt, undefined);
  assert.equal(f.dsh.requests.length, 1);
  const request = f.dsh.requests[0]!;
  assert.equal(request.authorization, 'Bearer synthetic-dsh-token');
  assert.equal(request.body.type, 'client-request');
  assert.equal(request.body.method, 'session/prompt');
  assert.equal(request.body.rpcId, hostMessageId(messageId));
  assert.equal(request.body.payload.args.request.requestId, hostMessageId(messageId));
  assert.equal(request.body.payload.args.request.sessionId, binding.sessionId);
  assert.equal(request.body.payload.args.request.mode, 'queue');
  assert.ok(request.body.payload.args.request.content[0].text.includes(notice.noticeId));
  assert.ok(request.body.payload.args.request.content[0].text.includes(task.taskId));
  assert.match(request.body.payload.args.request.content[0].text, /remote_agent_get|remote_agent_inbox/);
  const deliveredText = request.body.payload.args.request.content[0].text;
  const expectedBrief = 'Synthetic PPT output is ready [Download PPT](https://example.test/synthetic.pptx)';
  assert.equal(notice.resultBrief, expectedBrief);
  assert.ok(deliveredText.includes(expectedBrief));
  assert.ok(deliveredText.indexOf(expectedBrief) < deliveredText.indexOf(notice.noticeId));
  const locator = JSON.parse(deliveredText.split('\n').at(-1));
  assert.equal(locator.taskId, task.taskId);
  assert.equal(locator.resultBrief, expectedBrief);
  assert.equal(notice.taskId, task.taskId);
  assert.equal(notice.result, finalAnswer);
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), inbox);
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId: 'synthetic-parent-b' }), { notices: [] });
  await gateway.reconcile();
  assert.equal(f.dsh.webhooks.length, 0, 'A bound origin uses session delivery without also posting its legacy webhook');
  await assert.rejects(gateway.invoke('remote_agent_ack', { originSessionId: 'synthetic-parent-b', noticeId: notice.noticeId }));
  assert.equal((await delivery(gateway, messageId)).processedAt, undefined);
  await gateway.invoke('remote_agent_ack', { originSessionId, noticeId: notice.noticeId });
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), { notices: [] });
  assert.ok((await delivery(gateway, messageId)).processedAt);
});

test('bindings and receipts enforce origin scope, immutable destinations, and message content idempotency', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  await assert.rejects(gateway.invoke('session_bind', { ...binding, host: 'missing' }));
  await gateway.invoke('session_bind', binding);
  await gateway.invoke('session_bind', binding);
  await assert.rejects(gateway.invoke('session_bind', { ...binding, host: 'other' }));
  await assert.rejects(gateway.invoke('session_bind', { ...binding, sessionId: 'another-session' }));
  const message = { originSessionId, messageId: 'synthetic-message-id', text: 'Synthetic content A' };
  await assert.rejects(gateway.invoke('session_send', { ...message, originSessionId: 'synthetic-parent-b' }));
  const initial = await gateway.invoke('session_send', message) as any;
  assert.equal(initial.status, 'pending');
  await accepted(gateway, message.messageId);
  await assert.rejects(delivery(gateway, message.messageId, 'synthetic-parent-b'));
  const repeated = await gateway.invoke('session_send', message) as any;
  assert.equal(repeated.status, 'accepted');
  await assert.rejects(gateway.invoke('session_send', { ...message, text: 'Conflicting synthetic content' }));
  await assert.rejects(gateway.invoke('session_delivery_resolve', {
    originSessionId, messageId: message.messageId, accepted: false, note: 'An accepted delivery cannot be reset',
  }));
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, 1);
});

test('two origins sharing one host session can use the same business message ID without host deduplication collisions', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  const otherOrigin = 'synthetic-parent-b';
  await gateway.invoke('session_bind', binding);
  await gateway.invoke('session_bind', { ...binding, originSessionId: otherOrigin });
  const messageId = 'synthetic-shared-business-id';
  const messages = [
    { originSessionId, messageId, text: 'Synthetic origin A result' },
    { originSessionId: otherOrigin, messageId, text: 'Synthetic origin B result' },
  ];
  for (const message of messages) await gateway.invoke('session_send', message);
  const receipts = await Promise.all(messages.map(message => accepted(gateway, messageId, message.originSessionId)));
  assert.equal(f.dsh.requests.length, 2);
  assert.equal(new Set(f.dsh.requests.map(request => request.body.rpcId)).size, 2);
  for (const [index, message] of messages.entries()) {
    const expected = hostMessageId(messageId, message.originSessionId);
    const request = f.dsh.requests.find(item => item.body.rpcId === expected);
    assert.ok(request, 'Each origin must have a distinct stable host request identity');
    assert.equal(request.body.payload.args.request.requestId, expected);
    assert.equal(request.body.payload.args.request.sessionId, binding.sessionId);
    assert.equal(request.body.payload.args.request.content[0].text, message.text);
    assert.equal(receipts[index].messageId, messageId);
    assert.equal(receipts[index].hostReceiptId, expected);
    assert.equal(receipts[index].status, 'accepted');
    assert.equal(receipts[index].attempts, 1);
  }
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, 2);
});

test('accepted automatic deliveries survive gateway restart without requeueing or acknowledging the notice', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let gateway = f.gateway();
  await gateway.invoke('session_bind', binding);
  await gateway.invoke('remote_agent_spawn', spawn);
  await until(async () => f.backend.runs.length, count => count === 1);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'Synthetic durable completion' });
  const inbox = await until(async () => {
    await gateway.reconcile();
    return gateway.invoke('remote_agent_inbox', { originSessionId }) as Promise<any>;
  }, result => result.notices.length === 1);
  const messageId = `a2a-notice:${inbox.notices[0].noticeId}`;
  await accepted(gateway, messageId);
  await gateway.close();
  gateway = f.gateway();
  await gateway.reconcile();
  const restored = await delivery(gateway, messageId);
  assert.equal(restored.status, 'accepted');
  assert.equal(restored.attempts, 1);
  assert.equal(restored.processedAt, undefined);
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), JSON.parse(JSON.stringify(inbox)));
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, 1);
});

test('upgrading notification format preserves already queued legacy text and keeps the original acknowledgement flow', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let gateway = f.gateway();
  await gateway.invoke('session_bind', binding);
  await gateway.invoke('remote_agent_spawn', spawn);
  await until(async () => f.backend.runs.length, count => count === 1);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'Synthetic completion before upgrade' });
  const inbox = await until(async () => {
    await gateway.reconcile();
    return gateway.invoke('remote_agent_inbox', { originSessionId }) as Promise<any>;
  }, result => result.notices.length === 1);
  const noticeId = inbox.notices[0].noticeId, messageId = `a2a-notice:${noticeId}`;
  await accepted(gateway, messageId);
  await gateway.close();
  const file = join(f.root, 'gateway', 'session-delivery.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.deliveries[0].text = '[A2A任务通知]\nSynthetic legacy locator-only message';
  await writeFile(file, JSON.stringify(saved));
  gateway = f.gateway();
  await gateway.reconcile();
  assert.equal((await delivery(gateway, messageId)).status, 'accepted');
  assert.equal(f.dsh.requests.length, 1, 'A format upgrade must not resend an admitted notice');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).deliveries[0].text, saved.deliveries[0].text);
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), JSON.parse(JSON.stringify(inbox)));
  await gateway.invoke('remote_agent_ack', { originSessionId, noticeId });
  assert.ok((await delivery(gateway, messageId)).processedAt);
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), { notices: [] });
});

test('explicit host HTTP rejection retries with one stable queue request identity', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  f.dsh.mode = 'reject';
  await gateway.invoke('session_bind', binding);
  const message = { originSessionId, messageId: 'synthetic-retry-id', text: 'Synthetic retryable message' };
  await gateway.invoke('session_send', message);
  const rejected = await until(async () => { await gateway.reconcile(); return delivery(gateway, message.messageId); }, receipt => receipt.status === 'retrying');
  assert.ok(rejected.attempts >= 1);
  f.dsh.mode = 'accept';
  const receipt = await accepted(gateway, message.messageId);
  assert.ok(receipt.attempts >= 2);
  assert.ok(f.dsh.requests.length >= 2);
  assert.equal(receipt.messageId, message.messageId);
  assert.equal(receipt.hostReceiptId, hostMessageId(message.messageId));
  for (const request of f.dsh.requests) {
    assert.equal(request.body.rpcId, hostMessageId(message.messageId));
    assert.equal(request.body.payload.args.request.requestId, hostMessageId(message.messageId));
    assert.equal(request.body.payload.args.request.sessionId, binding.sessionId);
  }
  const count = f.dsh.requests.length;
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, count);
});

test('a disconnected DSH receipt stays unknown across restart until explicitly resolved', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.dsh.mode = 'disconnect';
  let gateway = f.gateway();
  await gateway.invoke('session_bind', binding);
  const message = { originSessionId, messageId: 'synthetic-disconnected-id', text: 'Synthetic uncertain delivery' };
  await gateway.invoke('session_send', message);
  await until(async () => { await gateway.reconcile(); return delivery(gateway, message.messageId); }, receipt => receipt.status === 'unknown');
  assert.equal(f.dsh.requests.length, 1);
  await gateway.close();
  gateway = f.gateway();
  f.dsh.mode = 'accept';
  await gateway.reconcile();
  assert.equal((await delivery(gateway, message.messageId)).status, 'unknown');
  assert.equal(f.dsh.requests.length, 1);
  await assert.rejects(gateway.invoke('session_delivery_resolve', {
    originSessionId: 'synthetic-parent-b', messageId: message.messageId, accepted: true, note: 'Synthetic wrong-origin resolution',
  }));
  await gateway.invoke('session_delivery_resolve', {
    originSessionId, messageId: message.messageId, accepted: true, note: 'Synthetic independent acceptance confirmation', hostReceiptId: 'synthetic-confirmed-receipt',
  });
  const receipt = await delivery(gateway, message.messageId);
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.hostReceiptId, 'synthetic-confirmed-receipt');
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, 1);
});

test('unbound completions retain legacy notification routing when their origin is bound later', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  await gateway.invoke('remote_agent_spawn', { ...spawn, notificationTarget: 'legacy' });
  await until(async () => f.backend.runs.length, count => count === 1);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'Synthetic legacy completion' });
  await until(async () => { await gateway.reconcile(); return f.dsh.webhooks.length; }, count => count === 1);
  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId }) as any;
  assert.equal(inbox.notices.length, 1);
  assert.equal(f.dsh.webhooks[0]!.authorization, 'Bearer synthetic-notice-token');
  await gateway.invoke('session_bind', binding);
  await gateway.reconcile();
  assert.equal(f.dsh.requests.length, 0);
  await assert.rejects(delivery(gateway, `a2a-notice:${inbox.notices[0].noticeId}`));
  assert.deepEqual(await gateway.invoke('remote_agent_inbox', { originSessionId }), inbox);
});

test('an uncertain synthetic Codex queue result is never retried automatically and explicit rejection permits one retry', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const executable = join(f.root, 'synthetic-codex.mjs');
  const callsFile = join(f.root, 'synthetic-codex-calls.jsonl');
  const readyFile = join(f.root, 'synthetic-codex-ready');
  const hostSession = '11111111-1111-4111-8111-111111111111';
  const hostReceipt = '22222222-2222-4222-8222-222222222222';
  await writeFile(executable, `#!${process.execPath}\nimport { appendFileSync, existsSync } from 'node:fs';\nappendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nif (existsSync(${JSON.stringify(readyFile)})) console.log('Queued message ${hostReceipt} for thread ${hostSession}.');\nelse console.log('Synthetic host output with no acceptance receipt');\n`, { mode: 0o700 });
  const config: GatewayConfig = { ...f.config, sessionHosts: { desk: { kind: 'codex', executable, timeoutMs: 2000 } } };
  let gateway = f.gateway(config);
  await gateway.invoke('session_bind', { originSessionId, host: 'desk', sessionId: hostSession });
  const message = { originSessionId, messageId: 'synthetic-codex-id', text: 'Synthetic Codex handoff' };
  await gateway.invoke('session_send', message);
  await until(async () => { await gateway.reconcile(); return delivery(gateway, message.messageId); }, receipt => receipt.status === 'unknown');
  const calls = async (): Promise<string[][]> => (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(await calls(), [['queue', `--thread=${hostSession}`, `--message=${message.text}`]]);
  await gateway.close();
  gateway = f.gateway(config);
  await gateway.reconcile();
  await gateway.invoke('session_send', message);
  await gateway.reconcile();
  assert.equal((await delivery(gateway, message.messageId)).status, 'unknown');
  assert.equal((await calls()).length, 1);
  await writeFile(readyFile, 'Synthetic acceptance receipt is now available');
  await gateway.invoke('session_delivery_resolve', {
    originSessionId, messageId: message.messageId, accepted: false, note: 'Synthetic test confirmed the first queue request was not accepted',
  });
  const receipt = await accepted(gateway, message.messageId);
  assert.equal(receipt.hostReceiptId, hostReceipt);
  assert.equal(receipt.attempts, 2);
  assert.equal((await calls()).length, 2);
  await gateway.reconcile();
  assert.equal((await calls()).length, 2);
});

test('DSH 401/403 AUTH_FAILED rejected message is not discarded and can be retried after auth is fixed', { timeout: 10000 }, async t => {
  for (const [mode, status] of [['auth401', 401], ['auth403', 403]] as const) {
    await t.test(mode, async t => {
      const f = await fixture(t), gateway = f.gateway();
      await gateway.invoke('session_bind', binding);
      f.dsh.mode = mode;
      const messageId = `synthetic-auth-failed-${status}`;
      await assert.rejects(
        gateway.invoke('session_message_send', { fromSessionId: 'synthetic-sender', toSessionId: binding.sessionId, toHost: 'dsh', messageId, text: 'synthetic auth guarded message' }),
        /Authentication failed/,
      );
      const receipt = await delivery(gateway, messageId);
      assert.equal(receipt.status, 'rejected');
      assert.equal(receipt.errorCode, 'AUTH_FAILED');
      assert.equal(receipt.httpStatus, status);
      assert.match(receipt.error, /Authentication failed/);
      assert.equal(JSON.stringify(receipt).includes('synthetic secret unauthorized detail'), false);
      assert.equal(gateway.sessions.getBindingStatus(originSessionId).blocked, true, 'the rejected AUTH_FAILED row still blocks its queue');
      f.dsh.mode = 'accept';
      await gateway.invoke('session_delivery_resolve', { originSessionId, messageId, accepted: false, note: 'synthetic auth fixed' });
      const final = await accepted(gateway, messageId);
      assert.equal(final.status, 'accepted');
      assert.equal(final.attempts, 2);
      assert.equal(final.errorCode, undefined);
      assert.equal(final.httpStatus, undefined);
      assert.equal(f.dsh.requests.length, 2);
    });
  }
});

test('session_message_reply AUTH_FAILED rejected reply is not discarded and resolve can retry it', { timeout: 10000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  await gateway.invoke('session_bind', binding);
  await gateway.invoke('session_bind', { originSessionId: 'synthetic-parent-b', host: 'dsh', sessionId: 'synthetic-parent-a' });
  const root = await gateway.invoke('session_message_send', {
    fromSessionId: 'synthetic-parent-a', fromHost: 'dsh', toSessionId: binding.sessionId, toHost: 'dsh',
    messageId: 'synthetic-reply-root', text: 'synthetic reply root',
  }) as any;
  assert.equal(root.status, 'accepted');
  f.dsh.mode = 'auth403';
  await assert.rejects(
    gateway.invoke('session_message_reply', {
      fromSessionId: binding.sessionId, fromHost: 'dsh', replyToMessageId: 'synthetic-reply-root',
      messageId: 'synthetic-reply-auth', text: 'synthetic auth guarded reply',
    }),
    /Authentication failed/,
  );
  const reply = gateway.sessions.get({ originSessionId: 'synthetic-parent-b', messageId: 'synthetic-reply-auth' });
  assert.equal(reply.status, 'rejected');
  assert.equal(reply.errorCode, 'AUTH_FAILED');
  assert.equal(reply.httpStatus, 403);
  f.dsh.mode = 'accept';
  await gateway.invoke('session_delivery_resolve', {
    originSessionId: 'synthetic-parent-b', messageId: 'synthetic-reply-auth', accepted: false, note: 'synthetic auth fixed reply',
  });
  const final = await accepted(gateway, 'synthetic-reply-auth', 'synthetic-parent-b');
  assert.equal(final.status, 'accepted');
});

test('session_host_migrate is a private /invoke RPC that re-pumps the released queue after a host endpoint move', { timeout: 10000 }, async t => {
  assert.equal('session_host_migrate' in REMOTE_AGENT_METHODS, false, 'never published in REMOTE_AGENT_METHODS / /manifest');
  const f = await fixture(t);
  const first = f.gateway();
  await first.invoke('session_bind', binding);
  await first.close();

  const prompts: any[] = [];
  const movedHost = createServer((req, res) => {
    void (async () => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      prompts.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { res.writeHead(400); res.end(); });
  });
  const movedUrl = await listen(movedHost);
  t.after(() => stop(movedHost));
  const gateway = f.gateway({
    ...f.config,
    sessionHosts: { ...f.config.sessionHosts, dsh: { ...(f.config.sessionHosts as any).dsh, url: movedUrl } },
  });
  await gateway.invoke('session_send', { originSessionId, messageId: 'synthetic-migrate-blocked', text: 'synthetic migrated text' });
  const blocked = await until(async () => { await gateway.reconcile(); return delivery(gateway, 'synthetic-migrate-blocked'); },
    receipt => receipt.status === 'unknown');
  assert.match(blocked.error, /^Saved host configuration is missing or its destination changed; run session_host_migrate/);
  assert.equal(blocked.attempts, 0);
  await assert.rejects(gateway.invoke('session_host_migrate', { host: 'missing', confirm: true, note: 'no such host' }), /Unknown session host/);
  await assert.rejects(gateway.invoke('session_host_migrate', { host: 'dsh', confirm: false, note: 'must confirm' }));
  const result = await gateway.invoke('session_host_migrate', { host: 'dsh', confirm: true, note: 'synthetic host endpoint moved' }) as any;
  assert.equal(result.releasedDeliveries, 1);
  assert.equal(result.updatedBindings, 1);
  assert.equal(result.updatedDeliveries, 1);
  assert.equal(JSON.stringify(result).includes('hostFingerprint'), false);
  const done = await accepted(gateway, 'synthetic-migrate-blocked');
  assert.equal(done.status, 'accepted');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].payload.args.request.sessionId, binding.sessionId);
});

test('DSH bare UUID session ids normalize across session_bind, session_message_send and session_message_reply', { timeout: 15000 }, async t => {
  const f = await fixture(t), gateway = f.gateway();
  const a = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const b = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const c = 'f0e1d2c3-b4a5-4968-8776-655443322110';
  const canonicalA = `session-${a}`;
  const canonicalB = `session-${b}`;
  const boundA = await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-a', host: 'dsh', sessionId: a }) as any;
  assert.equal(boundA.sessionId, canonicalA);
  assert.equal((await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-a', host: 'dsh', sessionId: canonicalA }) as any).sessionId, canonicalA);
  assert.equal((await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-a', host: 'dsh', sessionId: a }) as any).sessionId, canonicalA);
  await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-b', host: 'dsh', sessionId: b });
  await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-plain', host: 'dsh', sessionId: 'plain-session' });

  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: a, fromHost: 'dsh', toSessionId: b, messageId: 'bare-1', text: 'hello dsh', expectsReply: true,
  }) as any;
  assert.equal(sent.toSessionId, canonicalB, 'a bare toSessionId is returned as the canonical DSH id');
  assert.equal(sent.fromSessionId, canonicalA);
  assert.equal(sent.toHost, 'dsh');
  assert.equal(sent.status, 'accepted');
  assert.equal(f.dsh.requests.length, 1);
  assert.equal(f.dsh.requests[0]!.body.payload.args.request.sessionId, canonicalB);

  const reply = await gateway.invoke('session_message_reply', {
    fromSessionId: b, fromHost: 'dsh', replyToMessageId: 'bare-1', messageId: 'bare-reply-1', text: 'answer from dsh',
  }) as any;
  assert.equal(reply.fromSessionId, canonicalB);
  assert.equal(reply.toSessionId, canonicalA, 'a reply to a bare UUID sender is normalized to the canonical DSH id');
  assert.equal(reply.toHost, 'dsh');
  assert.equal(reply.status, 'accepted');
  assert.equal(f.dsh.requests.length, 2);
  assert.equal(f.dsh.requests[1]!.body.payload.args.request.sessionId, canonicalA);

  const sentUnbound = await gateway.invoke('session_message_send', {
    fromSessionId: a, fromHost: 'dsh', toSessionId: c, toHost: 'dsh', messageId: 'bare-unbound-1', text: 'hello unbound target',
  }) as any;
  assert.equal(sentUnbound.queuedOn, 'target');
  assert.equal(sentUnbound.toSessionId, `session-${c}`);
  assert.equal(sentUnbound.status, 'accepted');
  assert.equal(f.dsh.requests.length, 3);
  assert.equal(f.dsh.requests[2]!.body.payload.args.request.sessionId, `session-${c}`);

  const sentPlain = await gateway.invoke('session_message_send', {
    fromSessionId: a, fromHost: 'dsh', toSessionId: 'plain-session', toHost: 'dsh', messageId: 'plain-send-1', text: 'plain id stays',
  }) as any;
  assert.equal(sentPlain.toSessionId, 'plain-session');
  assert.equal(sentPlain.status, 'accepted');
});

test('Codex bare UUID ids stay bare while cross-host DSH delivery and reply route correctly', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const codexUuid = '11111111-1111-4111-8111-111111111111';
  const dshBare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const callsFile = join(f.root, 'synthetic-codex-calls.jsonl');
  const executable = join(f.root, 'synthetic-codex-bare.mjs');
  await writeFile(executable, `#!${process.execPath}\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nconsole.log('Queued message 22222222-2222-4222-8222-222222222222 for thread ${codexUuid}.');\n`, { mode: 0o700 });
  const config: GatewayConfig = { ...f.config, sessionHosts: { ...(f.config.sessionHosts as any), codex: { kind: 'codex', executable, timeoutMs: 2000 } } };
  const gateway = f.gateway(config);

  await gateway.invoke('session_bind', { originSessionId: 'synthetic-codex-origin', host: 'codex', sessionId: codexUuid });
  assert.equal(gateway.sessions.getBindingStatus('synthetic-codex-origin').binding?.sessionId, codexUuid, 'codex binds the bare UUID as-is');
  await gateway.invoke('session_bind', { originSessionId: 'synthetic-dsh-origin', host: 'dsh', sessionId: dshBare });
  assert.equal(gateway.sessions.getBindingStatus('synthetic-dsh-origin').binding?.sessionId, `session-${dshBare}`);

  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: codexUuid, fromHost: 'codex', toSessionId: dshBare, toHost: 'dsh', messageId: 'codex-to-dsh-1', text: 'cross host message',
  }) as any;
  assert.equal(sent.fromSessionId, codexUuid, 'a Codex fromSessionId must never get the session- prefix');
  assert.equal(sent.toSessionId, `session-${dshBare}`);
  assert.equal(sent.status, 'accepted');
  assert.equal(f.dsh.requests.length, 1);
  assert.equal(f.dsh.requests[0]!.body.payload.args.request.sessionId, `session-${dshBare}`);

  const reply = await gateway.invoke('session_message_reply', {
    fromSessionId: dshBare, fromHost: 'dsh', replyToMessageId: 'codex-to-dsh-1', messageId: 'dsh-to-codex-1', text: 'reply to codex',
  }) as any;
  assert.equal(reply.toHost, 'codex');
  assert.equal(reply.toSessionId, codexUuid, 'the reply routes back to the Codex bare UUID thread');
  assert.equal(reply.fromSessionId, `session-${dshBare}`);
  assert.equal(reply.status, 'accepted');
  const callsAfterReply = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  assert.equal(callsAfterReply.length, 1);
  assert.ok(callsAfterReply[0]!.includes(`--thread=${codexUuid}`));
  assert.equal(callsAfterReply[0]!.some(arg => arg.includes(`session-${codexUuid}`)), false);

  const toCodex = await gateway.invoke('session_message_send', {
    fromSessionId: dshBare, fromHost: 'dsh', toSessionId: codexUuid, toHost: 'codex', messageId: 'dsh-to-codex-2', text: 'send to codex bare uuid',
  }) as any;
  assert.equal(toCodex.toSessionId, codexUuid);
  assert.equal(toCodex.toHost, 'codex');
  assert.equal(toCodex.status, 'accepted');
  const callsAfterSend = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  assert.equal(callsAfterSend.length, 2);
  assert.ok(callsAfterSend[1]!.includes(`--thread=${codexUuid}`));
});

test('a room wake to a bare UUID DSH member shares the canonical targetKey and owner FIFO with session_message_send', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const gateway = new RemoteAgentGateway(f.config, { roomDebounceMs: 0 });
  t.after(() => gateway.close());
  const bareBound = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const bareUnbound = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  const canonicalBound = `session-${bareBound}`;
  const canonicalUnbound = `session-${bareUnbound}`;
  await gateway.invoke('session_bind', { originSessionId: 'room-owner-origin', host: 'dsh', sessionId: bareBound });
  const room = await gateway.invoke('room_create', {
    sessionId: 'room-sender', host: 'dsh',
    members: [{ sessionId: bareBound, host: 'dsh' }, { sessionId: bareUnbound, host: 'dsh' }],
  }) as any;
  await gateway.invoke('room_post', {
    sessionId: 'room-sender', host: 'dsh', roomId: room.roomId,
    text: `@${bareBound} @${bareUnbound} please review`,
  });
  const summary = gateway.sessions.summary();
  assert.equal(summary.deliveries.total, 1, 'the bound bare UUID member joins its owner FIFO');
  assert.equal(summary.subscriberDeliveries.total, 1, 'the unbound bare UUID member gets one canonical target delivery');
  const ownerDeliveries = (gateway.sessions as any).store.listDeliveriesByOrigin('room-owner-origin');
  assert.equal(ownerDeliveries.length, 1);
  assert.match(ownerDeliveries[0].messageId, /^room-wake:/);
  assert.equal(ownerDeliveries[0].sessionId, canonicalBound);
  const targets = (gateway.sessions as any).store.listActiveTargetDeliveries();
  const wakeTarget = targets.find((item: any) => String(item.messageId).startsWith('room-wake:'));
  assert.ok(wakeTarget, 'one room-wake target delivery exists');
  assert.equal(wakeTarget.targetKey, `session-msg:dsh:${canonicalUnbound}`);
  assert.equal(wakeTarget.sessionId, canonicalUnbound);
  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: 'synthetic-sender', toSessionId: bareUnbound, toHost: 'dsh',
    messageId: 's1-shared-target-1', text: 'same canonical FIFO',
  }) as any;
  assert.equal(sent.queuedOn, 'target');
  assert.equal(sent.toSessionId, canonicalUnbound);
  const sameTarget = (gateway.sessions as any).store.listActiveTargetDeliveries()
    .filter((item: any) => item.targetKey === `session-msg:dsh:${canonicalUnbound}`);
  assert.equal(sameTarget.length, 2, 'the room wake and direct send share one targetKey FIFO');
  assert.ok(sameTarget.some((item: any) => item.messageId === 's1-shared-target-1'));
  assert.equal([...new Set(sameTarget.map((item: any) => item.targetKey))].length, 1);
});

test('a legacy bare-UUID DSH binding after restart keeps the owner FIFO and is recognized as the fanout owner', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const bare = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  const canonical = `session-${bare}`;
  const first = f.gateway();
  await first.invoke('session_bind', { originSessionId: 'legacy-owner', host: 'dsh', sessionId: bare });
  await first.close();
  const stateFile = join(f.root, 'gateway', 'session-delivery.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  const legacyBinding = state.bindings.find((item: any) => item.originSessionId === 'legacy-owner');
  assert.equal(legacyBinding.sessionId, canonical);
  legacyBinding.sessionId = bare; // historical pre-normalization shape
  await writeFile(stateFile, JSON.stringify(state));

  const gateway = f.gateway();
  assert.equal(gateway.sessions.originForTarget('dsh', canonical), 'legacy-owner');
  const sent = await gateway.invoke('session_message_send', {
    fromSessionId: 'synthetic-sender', toSessionId: bare, toHost: 'dsh',
    messageId: 'legacy-owner-fifo', text: 'legacy owner fifo',
  }) as any;
  assert.equal(sent.queuedOn, 'owner');
  assert.equal(sent.toSessionId, canonical);
  assert.equal(gateway.sessions.hasDelivery('legacy-owner', 'legacy-owner-fifo'), true);

  const baseSubscription = {
    originSessionId: 'legacy-owner', scope: 'job', jobId: 'legacy-job',
    target: { host: 'dsh', sessionId: canonical }, events: ['terminal'], mode: 'queue', createdAt: new Date().toISOString(),
  };
  (gateway as any).state.subscriptions = [{ ...baseSubscription, subscriptionId: 'legacy-owner-default-sub', role: 'observer' }];
  (gateway as any).fanoutSubscribers({
    originSessionId: 'legacy-owner', jobId: 'legacy-job', event: 'terminal', eventKey: 'legacy-terminal-1', status: 'completed',
  });
  await gateway.reconcile();
  assert.equal(gateway.sessions.summary().subscriberDeliveries.total, 0, 'the normalized owner is recognized and its default self-notice is skipped');

  (gateway as any).state.subscriptions = [
    { ...baseSubscription, subscriptionId: 'legacy-owner-default-sub2', role: 'observer' },
    { ...baseSubscription, subscriptionId: 'legacy-owner-include-sub', role: 'coordinator', includeOwner: true },
  ];
  (gateway as any).fanoutSubscribers({
    originSessionId: 'legacy-owner', jobId: 'legacy-job', event: 'terminal', eventKey: 'legacy-terminal-2', status: 'completed',
  });
  await gateway.reconcile();
  assert.equal(gateway.sessions.summary().subscriberDeliveries.total, 1, 'the includeOwner subscription is not swallowed by a sibling default subscription');
  const fanoutTarget = (gateway.sessions as any).store.listActiveTargetDeliveries().find((item: any) => item.messageId.includes('legacy-terminal-2'));
  assert.ok(fanoutTarget, 'the includeOwner subscriber received one delivery');
  assert.match(String(fanoutTarget.notice?.summary), /总协调人 coordinator/);
});

test('session_message_send fails closed when fromSessionId is bound to both codex and dsh, but explicit fromHost succeeds', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const config: GatewayConfig = { ...f.config, sessionHosts: { ...(f.config.sessionHosts as any), codex: { kind: 'codex', executable: 'codex', timeoutMs: 200 } } };
  const gateway = f.gateway(config);
  const shared = 'd119f4da-0b86-4cc7-8b75-082ec4b3ebf3';
  await gateway.invoke('session_bind', { originSessionId: 'shared-codex-origin', host: 'codex', sessionId: shared });
  await gateway.invoke('session_bind', { originSessionId: 'shared-dsh-origin', host: 'dsh', sessionId: shared });
  assert.deepEqual([...new Set(gateway.sessions.hostsForSession(shared))].sort(), ['codex', 'dsh']);
  const total = () => { const s = gateway.sessions.summary(); return s.deliveries.total + s.subscriberDeliveries.total; };
  const before = total();
  await assert.rejects(
    gateway.invoke('session_message_send', { fromSessionId: shared, toSessionId: 's5-sink-session', toHost: 'dsh', messageId: 's5-ambiguous-1', text: 'ambiguous sender' }),
    /fromSessionId is bound to multiple session hosts; pass fromHost explicitly/,
  );
  assert.equal(total(), before, 'the ambiguous sender rejection leaves zero dirty records');
  const explicitDsh = await gateway.invoke('session_message_send', {
    fromSessionId: shared, fromHost: 'dsh', toSessionId: 's5-sink-session', toHost: 'dsh', messageId: 's5-explicit-dsh-1', text: 'explicit dsh sender',
  }) as any;
  assert.equal(explicitDsh.fromSessionId, `session-${shared}`);
  assert.equal(explicitDsh.status, 'accepted');
  const explicitCodex = await gateway.invoke('session_message_send', {
    fromSessionId: shared, fromHost: 'codex', toSessionId: 's5-sink-session', toHost: 'dsh', messageId: 's5-explicit-codex-1', text: 'explicit codex sender',
  }) as any;
  assert.equal(explicitCodex.fromSessionId, shared);
  assert.equal(explicitCodex.status, 'accepted');
});
