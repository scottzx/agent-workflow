/**
 * The host relay's event stream.
 *
 * The relay used to answer every page call the same way: one `fetch`, then `arrayBuffer()` and
 * `res.end(...)`. That is fine for a JSON page and fatal for an SSE stream: the body is only
 * complete when the stream ends, and the 60s request budget turned a healthy stream into a 502
 * after one minute. These tests pin the streaming contract:
 *
 * 1. frames are relayed one by one, while the gateway is still streaming;
 * 2. the event stream uses NO total request timeout (and never a redirect error);
 * 3. `Last-Event-ID` reaches the gateway, so a reconnect resumes instead of replaying;
 * 4. a redirect may not carry the stream away from the configured gateway origin.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHostWorkbench, WORKBENCH_UI_PATH } from '../src/host-workbench.js';

async function listen(t, handler) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(error => { res.writeHead(500); res.end(String(error)); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * A gateway that opens an endless SSE stream. `push` writes one frame; the response is never
 * ended, so a relay that buffers the whole body can never deliver anything.
 */
async function streamingGateway(t) {
  const seen = [];
  let active = null;
  const pending = [];
  const origin = await listen(t, async (req, res) => {
    seen.push({ url: req.url, accept: req.headers.accept, lastEventId: req.headers['last-event-id'] });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    active = res;
    while (pending.length > 0) res.write(pending.shift());
    res.on('close', () => { if (active === res) active = null; });
  });
  return {
    origin,
    seen,
    push: frame => { if (active) active.write(frame); else pending.push(frame); },
    end: () => { active?.end(); active = null; },
  };
}

/** Read the stream one chunk at a time, so the test sees exactly what the browser would see. */
async function readFrames(url, onChunk) {
  const response = await fetch(url, { headers: { accept: 'text/event-stream' } });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const frames = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    let boundary = text.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = text.slice(0, boundary);
      text = text.slice(boundary + 2);
      frames.push(frame);
      onChunk?.(frame);
      boundary = text.indexOf('\n\n');
    }
  }
  return { status: response.status, headers: response.headers, frames };
}

test('the host relay streams event frames one by one instead of buffering the body', async t => {
  const gateway = await streamingGateway(t);
  const handler = createHostWorkbench({ workbench: { url: gateway.origin } });
  const origin = await listen(t, handler);

  const frames = [];
  const reader = readFrames(`${origin}${WORKBENCH_UI_PATH}/api/events?originSessionId=coach-a`, frame => frames.push(frame));

  // The gateway pushes the first frame, then keeps the stream open.
  await new Promise(done => setTimeout(done, 30));
  gateway.push('event: snapshot\ndata: {"cursor":1}\n\n');
  await new Promise(done => setTimeout(done, 30));
  assert.deepEqual(frames, ['event: snapshot\ndata: {"cursor":1}'],
    'the first frame arrives while the gateway stream is still open (a buffered relay would deliver nothing)');

  gateway.push('event: task_updated\ndata: {"jobId":"job-1"}\n\n');
  await new Promise(done => setTimeout(done, 30));
  assert.equal(frames.length, 2, 'the second frame is relayed as its own chunk');
  assert.match(frames[1], /task_updated/);

  gateway.end();
  const result = await reader;
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(gateway.seen.length, 1);
  assert.equal(gateway.seen[0].url, '/workbench/events?originSessionId=coach-a');
});

test('the event stream runs without a total request timeout and without a redirect error', async t => {
  const gateway = await streamingGateway(t);
  const handler = createHostWorkbench({ workbench: { url: gateway.origin } });
  const origin = await listen(t, handler);

  // `AbortSignal.timeout` is the total request budget the old relay used for every call. Making it
  // throw proves which path uses it: a normal page call must still fail, the event stream must not.
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => { throw new Error('total request timeout used'); };
  try {
    const page = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/tasks`);
    assert.equal(page.status, 502, 'an ordinary page call still uses the total request budget');
    await page.text();

    const frames = [];
    const reader = readFrames(`${origin}${WORKBENCH_UI_PATH}/api/events`, frame => frames.push(frame));
    await new Promise(done => setTimeout(done, 30));
    gateway.push('event: snapshot\ndata: {"cursor":7}\n\n');
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual(frames, ['event: snapshot\ndata: {"cursor":7}'], 'the event stream never uses the total request budget');
    gateway.end();
    await reader;
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test('the relay forwards Last-Event-ID so a reconnect resumes at its cursor', async t => {
  const gateway = await streamingGateway(t);
  const handler = createHostWorkbench({ workbench: { url: gateway.origin } });
  const origin = await listen(t, handler);

  // The browser replays its position with `Last-Event-ID`; the relay must pass it on.
  const response = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/events`, {
    headers: { accept: 'text/event-stream', 'last-event-id': '4242' },
  });
  assert.equal(response.status, 200);
  await response.body?.cancel();
  await new Promise(done => setTimeout(done, 30));
  gateway.end();

  assert.equal(gateway.seen.length, 1);
  assert.equal(gateway.seen[0].lastEventId, '4242', 'the gateway sees the client cursor');
  assert.equal(gateway.seen[0].accept, 'text/event-stream');
});

test('the event stream refuses a redirect that leaves the configured gateway origin', async t => {
  const elsewhereSeen = [];
  const elsewhere = await listen(t, async (req, res) => {
    elsewhereSeen.push({ url: req.url, relay: req.headers['x-workbench-page-relay'], authorization: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('event: snapshot\ndata: {"cursor":99}\n\n');
    res.end();
  });
  const redirecting = await listen(t, async (_req, res) => {
    res.writeHead(302, { Location: `${elsewhere}/workbench/events` });
    res.end();
  });
  const handler = createHostWorkbench({ workbench: { url: redirecting } });
  const origin = await listen(t, handler);

  const response = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/events`);
  assert.equal(response.status, 502, 'a stream that left the gateway origin is refused');
  const body = await response.json();
  assert.equal(body.error, 'gateway_unreachable');
  // The credentials must never leave the configured gateway origin: the redirect is refused
  // BEFORE the next request is sent, so the foreign origin is never contacted at all.
  assert.deepEqual(elsewhereSeen, [], 'the foreign origin is never asked for anything');
});

test('the event stream follows a redirect that stays inside the configured gateway origin', async t => {
  const redirecting = await listen(t, async (req, res) => {
    if (req.url === '/workbench/events') {
      res.writeHead(302, { Location: '/workbench/events?hop=1' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('event: snapshot\ndata: {"cursor":5}\n\n');
    res.end();
  });
  const handler = createHostWorkbench({ workbench: { url: redirecting } });
  const origin = await listen(t, handler);

  const frames = [];
  const reader = readFrames(`${origin}${WORKBENCH_UI_PATH}/api/events`, frame => frames.push(frame));
  const result = await reader;
  assert.equal(result.status, 200, 'a redirect inside the gateway origin is followed');
  assert.deepEqual(frames, ['event: snapshot\ndata: {"cursor":5}']);
});

test('the relay cancels the upstream request when the browser leaves before the gateway answered', async t => {
  let upstreamClosed = false;
  const silent = await listen(t, async (req, res) => {
    req.on('close', () => { upstreamClosed = true; });
    // Never answer: the browser gives up before the gateway replies.
    void res;
  });
  const handler = createHostWorkbench({ workbench: { url: silent } });
  const origin = await listen(t, handler);

  const controller = new AbortController();
  const pending = fetch(`${origin}${WORKBENCH_UI_PATH}/api/events`, { signal: controller.signal }).catch(() => null);
  await new Promise(done => setTimeout(done, 50));
  controller.abort();
  await pending;
  await new Promise(done => setTimeout(done, 200));

  assert.equal(upstreamClosed, true, 'the gateway request is cancelled instead of hanging forever');
});
