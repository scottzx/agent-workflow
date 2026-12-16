import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createHostWorkbench, isSameOriginHostWrite, hasValidHostCsrfWrite, csrfTokenMatches, WORKBENCH_UI_PATH } from '../src/host-workbench.js';

async function listen(t, handler) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(error => { res.writeHead(500); res.end(String(error)); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * Send a request with full header control (including a forged `Host`), which `fetch` forbids.
 * The socket always dials the real loopback server; `Host` is presented separately so a
 * non-loopback LAN/Tailscale client and an Electron `dsh-app://` origin can both be simulated.
 */
function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** A gateway bearer API that records what reached it. */
async function gateway(t) {
  const seen = [];
  const origin = await listen(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, relay: req.headers['x-workbench-page-relay'], body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tasks: [] }));
  });
  return { origin, seen };
}

test('host workbench serves a frameable page and its assets from the host origin', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } });
  const origin = await listen(t, handler);

  const page = await fetch(`${origin}${WORKBENCH_UI_PATH}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  // The sidebar embeds the page in an iframe, so the host must allow itself as a frame ancestor.
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);

  assert.equal((await fetch(`${origin}${WORKBENCH_UI_PATH}/app.js`)).status, 200);
  assert.equal((await fetch(`${origin}${WORKBENCH_UI_PATH}/app.css`)).status, 200);
});

test('host workbench answers the page session as the host login and never asks for a second token', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } });
  const origin = await listen(t, handler);

  const session = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { authenticated: true, loginRequired: false });
});

test('host workbench rejects agent and cross-site page writes', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const api = `${origin}${WORKBENCH_UI_PATH}/api`;

  // Tools reach the workbench through the bearer API, never the person's browser session.
  const agent = await fetch(`${api}/tasks/abc/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-1agents-agent': '1' }, body: '{}',
  });
  assert.equal(agent.status, 403);
  assert.equal((await agent.json()).error, 'browser_action_required');

  const crossSite = await fetch(`${api}/tasks/abc/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: '{}',
  });
  assert.equal(crossSite.status, 403);

  assert.equal(seen.length, 0, 'a rejected browser action must never reach the gateway');
});

test('host workbench relays page calls with the gateway credentials and hides them from the browser', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'gateway-private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const api = `${origin}${WORKBENCH_UI_PATH}/api`;

  const list = await fetch(`${api}/tasks`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { tasks: [] });

  const answer = await fetch(`${api}/tasks/abc/answer`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ answer: 'yes' }),
  });
  assert.equal(answer.status, 200);

  assert.deepEqual(seen.map(call => `${call.method} ${call.url}`), [
    'GET /workbench/tasks',
    'POST /workbench/tasks/abc/answer',
  ]);
  // The browser holds neither the bearer token nor the relay secret.
  for (const call of seen) {
    assert.equal(call.authorization, 'Bearer gateway-private');
    assert.equal(call.relay, 'relay-private');
  }
  assert.equal(answer.headers.get('authorization'), null);
});

test('host workbench reports headless tasks as not openable instead of offering a takeover', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } });
  const origin = await listen(t, handler);

  const task = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/tasks/task-1`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(task.status, 200);
  assert.deepEqual(await task.json(), { available: false, reason: 'headless_runtime' });
});

test('host workbench resolves in-process A2A sessions when hostControls is active', async t => {
  const controls = {
    taskSession: id => (id === 'task-live' ? 'session-live-1' : undefined),
    sessionTask: sid => (sid === 'session-live-1'
      ? { taskId: 'task-live', contextId: 'ctx-1', jobId: 'job-1', state: 'TASK_STATE_COMPLETED', running: false, resubmittable: true }
      : undefined),
  };
  const handler = createHostWorkbench({
    workbench: { url: 'http://127.0.0.1:1' },
    hostControls: () => controls,
  });
  const origin = await listen(t, handler);

  const live = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/tasks/task-live`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), {
    available: true,
    sessionId: 'session-live-1',
    task: { taskId: 'task-live', jobId: 'job-1', state: 'TASK_STATE_COMPLETED', running: false, resubmittable: true },
  });

  const foreign = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/tasks/task-elsewhere`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(foreign.status, 200);
  assert.deepEqual(await foreign.json(), { available: false, reason: 'not_on_this_host' });
});

test('host workbench serves /dsh/sessions and /dsh/sessions/:sessionId with owner admission', async t => {
  const controls = {
    listSessions: () => ({ sessionIds: ['session-live-1', 'session-done-2'], runningSessionIds: ['session-live-1'] }),
    sessionTask: sid => (sid === 'session-live-1'
      ? { taskId: 'task-live', contextId: 'ctx-1', jobId: 'job-1', state: 'TASK_STATE_WORKING', running: true, resubmittable: false }
      : undefined),
  };
  const handler = createHostWorkbench({
    workbench: { url: 'http://127.0.0.1:1' },
    hostControls: () => controls,
  });
  const origin = await listen(t, handler);

  const list = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/sessions`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), {
    available: true,
    sessionIds: ['session-live-1', 'session-done-2'],
    runningSessionIds: ['session-live-1'],
  });

  const known = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/sessions/session-live-1`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(known.status, 200);
  assert.deepEqual(await known.json(), {
    available: true,
    sessionId: 'session-live-1',
    task: { taskId: 'task-live', jobId: 'job-1', state: 'TASK_STATE_WORKING', running: true, resubmittable: false },
  });

  const ordinary = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/sessions/ordinary-session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(ordinary.status, 200);
  assert.deepEqual(await ordinary.json(), { available: true, sessionId: 'ordinary-session', task: null });

  const badEncoding = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/sessions/%E0%A4%A`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(badEncoding.status, 400);

  const wrongMethod = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/dsh/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}',
  });
  assert.equal(wrongMethod.status, 405);

  const headlessOrigin = await listen(t, createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } }));
  const headless = await fetch(`${headlessOrigin}${WORKBENCH_UI_PATH}/api/dsh/sessions`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(headless.status, 200);
  assert.deepEqual(await headless.json(), { available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] });

  const closingOrigin = await listen(t, createHostWorkbench({
    workbench: { url: 'http://127.0.0.1:1' },
    hostControls: () => ({
      listSessions: () => { throw new Error('A2A store is closed'); },
      sessionTask: () => { throw new Error('A2A store is closed'); },
    }),
  }));
  const closingList = await fetch(`${closingOrigin}${WORKBENCH_UI_PATH}/api/dsh/sessions`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(closingList.status, 200);
  assert.deepEqual(await closingList.json(), { available: false, reason: 'headless_runtime', sessionIds: [], runningSessionIds: [] });
  const closingOne = await fetch(`${closingOrigin}${WORKBENCH_UI_PATH}/api/dsh/sessions/session-live-1`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(closingOne.status, 200);
  assert.deepEqual(await closingOne.json(), { available: false, reason: 'headless_runtime', task: null });
});

test('host workbench refuses process requests from the page and reports a missing gateway', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const configured = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private' } });
  const origin = await listen(t, configured);

  const process = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/tasks/abc/process-requests`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}',
  });
  assert.equal(process.status, 403);
  assert.equal(seen.length, 0, 'only the execution host opens process requests');

  const unconfigured = createHostWorkbench({});
  const bare = await listen(t, unconfigured);
  const relay = await fetch(`${bare}${WORKBENCH_UI_PATH}/api/tasks`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(relay.status, 503);
  assert.equal((await relay.json()).error, 'workbench_not_configured');
});

test('host workbench honours the host browser admission before doing any work', async t => {
  const handler = createHostWorkbench({
    workbench: { url: 'http://127.0.0.1:1' },
    admit: () => ({ rejection: 401 }),
  });
  const origin = await listen(t, handler);

  const api = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/tasks`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(api.status, 401);
  assert.equal((await api.json()).error, 'login_required');

  // The page itself still loads so the host can render its own login prompt.
  assert.equal((await fetch(`${origin}${WORKBENCH_UI_PATH}/`)).status, 200);
});

test('client half uses only Host client APIs the declared inject provides', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../dsh-plugin/src/workbench-panel.js', import.meta.url), 'utf8');
  // `ctx.locale.preferred` does not exist on the Host client; using it threw during
  // module registration and removed the whole sidebar panel.
  assert.doesNotMatch(source, /locale\.preferred/);
  assert.match(source, /ctx\.locale\.register\(/);
  assert.match(source, /ctx\.locale\.bind\(/);
  // Optional capabilities must not break the panel when a host omits them. The panel
  // now delegates "open this session" to the A2A subagent UI's openSessionSafe(), which
  // owns the `ctx.uiWorkspace?.openSession` guard and the projection refresh fallback.
  assert.match(source, /openSessionSafe\(/);
  const openSafeSource = await readFile(new URL('../../dsh-plugin/src/a2a-subagent-ui.js', import.meta.url), 'utf8');
  assert.match(openSafeSource, /readService\(ctx,\s*'uiWorkspace'\)|ctx\.uiWorkspace\?\./);
  // Every service the module touches must be reachable through the unified bundle's dsh.client.inject.
  const manifest = JSON.parse(await readFile(new URL('../../service/package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'),
    'ctx.locale needs @deepseek-ai/dsh-client-locale in dsh.client.inject');
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'));
});

test('apply keeps the workbench page when another instance owns the A2A storage', async t => {
  const { apply } = await import('../dist/index.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { startA2AService } = await import('../dist/server.js');

  const directory = await mkdtemp(join(tmpdir(), 'a2a-shared-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // First instance owns the store.
  const owner = await startA2AService({ port: 0, token: 'shared', stateDirectory: directory, publicUrl: 'http://127.0.0.1:3080' });
  t.after(() => owner.close());

  const registered = [];
  const logged = [];
  const ctx = {
    effect: fn => { fn(); return () => {}; },
    webServer: { register: route => { registered.push(route); return () => {}; } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    logger: { info() {}, warn() {}, error: message => logged.push(String(message)) },
  };
  const originalError = console.error;
  console.error = message => logged.push(String(message));
  try {
    // Second instance: the listener must be skipped, not crash the plugin.
    await apply(ctx, { port: 0, token: 'shared', stateDirectory: directory, workbench: { url: 'http://127.0.0.1:1' } });
    // The degraded listener runs inside the effect, so its report lands after apply settles.
    for (let i = 0; i < 50 && !logged.some(line => line.includes('A2A listener skipped')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally { console.error = originalError; }

  assert.deepEqual(registered.map(r => r.path), ['/workbench/ui'],
    'the workbench route must still register when the listener is skipped');
  assert.ok(logged.some(line => line.includes('A2A listener skipped')), 'the skip must be reported with its cause');
  assert.ok(logged.some(line => line.includes('stateDirectory')), 'the message must name the fix');
});

test('apply keeps the workbench page and activates when no bearer token is configured', async () => {
  const { apply } = await import('../dist/index.js');
  const tokenEnv = 'DSH_A2A_TEST_MISSING_TOKEN_ENV';
  delete process.env[tokenEnv];

  const registered = [];
  const logged = [];
  const ctx = {
    effect: fn => fn(),
    webServer: { register: route => { registered.push(route); return () => {}; } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  };
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await apply(ctx, {
      host: '127.0.0.1',
      port: 3080,
      publicUrl: 'http://127.0.0.1:3080',
      tokenEnv,
    });
  } finally { console.error = originalError; }

  assert.deepEqual(registered.map(r => r.path), ['/workbench/ui'],
    'enabling the plugin without a bearer token must still mount /workbench/ui');
  assert.ok(logged.some(line => line.includes('A2A listener skipped') && line.includes('no bearer token')),
    'the skip reason must be logged');
  assert.ok(logged.some(line => line.includes(tokenEnv) && line.includes('tokenFile') && line.includes('port: false')),
    'the diagnostic must name the env var, tokenFile, and workbench-only port: false');
});

test('apply still rejects when hostWorkbench is false and no bearer token is configured', async () => {
  const { apply } = await import('../dist/index.js');
  const tokenEnv = 'DSH_A2A_TEST_MISSING_TOKEN_ENV';
  delete process.env[tokenEnv];

  const ctx = {
    effect: fn => fn(),
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  };
  await assert.rejects(
    apply(ctx, { hostWorkbench: false, port: 0, tokenEnv }),
    /A2A requires a bearer token/,
  );
});

test('apply still rejects when an explicitly configured tokenFile has unsafe permissions', async t => {
  const { apply } = await import('../dist/index.js');
  const { chmod, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tokenEnv = 'DSH_A2A_TEST_MISSING_TOKEN_ENV';
  delete process.env[tokenEnv];

  const dir = await mkdtemp(join(tmpdir(), 'a2a-bad-token-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'a2a.token');
  await writeFile(tokenFile, 'secret-token\n', { mode: 0o644 });
  await chmod(tokenFile, 0o644);

  const ctx = {
    effect: fn => fn(),
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  };
  await assert.rejects(
    apply(ctx, { hostWorkbench: true, port: 0, tokenEnv, tokenFile }),
    /must not be accessible/,
  );
});

// --- DSH Desktop / embedded workbench write admission -------------------------------

test('host workbench admits DSH Desktop loopback iframe writes with a host Origin and non-simple body', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests/req-1/answers`;

  for (const fetchSite of ['cross-site', 'none', 'same-site', undefined]) {
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    if (fetchSite !== undefined) headers['Sec-Fetch-Site'] = fetchSite;
    const res = await rawRequest(port, answers, { method: 'POST', headers, body: JSON.stringify({ answer: 'yes' }) });
    assert.equal(res.status, 200, `fetchSite=${fetchSite ?? '(omitted)'} must be admitted on loopback`);
  }

  assert.equal(seen.length, 4);
  for (const call of seen) {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/workbench/tasks/job-1/process-requests/req-1/answers');
    assert.equal(call.authorization, 'Bearer private');
    assert.equal(call.relay, 'relay-private', 'the page relay secret must reach the gateway');
  }
});

test('host workbench admits DSH Desktop dsh-app origin writes to a loopback host', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests/req-1/answers`;

  for (const fetchSite of [undefined, 'none', 'cross-site']) {
    const headers = { Origin: 'dsh-app://desktop', 'Content-Type': 'application/json' };
    if (fetchSite !== undefined) headers['Sec-Fetch-Site'] = fetchSite;
    const res = await rawRequest(port, answers, { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 200, `dsh-app fetchSite=${fetchSite ?? '(omitted)'} must be admitted on loopback`);
  }

  assert.equal(seen.length, 3);
  for (const call of seen) assert.equal(call.relay, 'relay-private', 'the page relay secret must reach the gateway');
});

test('host workbench admits loopback DELETE /session with a host or dsh-app origin', async t => {
  const handler = createHostWorkbench({});
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const session = `${WORKBENCH_UI_PATH}/api/session`;

  const viaHost = await rawRequest(port, session, { method: 'DELETE', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(viaHost.status, 200);
  const viaDshApp = await rawRequest(port, session, { method: 'DELETE', headers: { Origin: 'dsh-app://desktop', 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(viaDshApp.status, 200);
});

test('isSameOriginHostWrite admits a non-loopback HTTP origin that strictly matches the Host', () => {
  const req = {
    method: 'POST',
    headers: { host: '192.168.1.10:57020', origin: 'http://192.168.1.10:57020', 'content-type': 'application/json' },
  };
  assert.equal(isSameOriginHostWrite(req), true);

  // The same request without an Origin is a bare script write and stays rejected.
  const missingOrigin = { method: 'POST', headers: { host: '192.168.1.10:57020', 'content-type': 'application/json' } };
  assert.equal(isSameOriginHostWrite(missingOrigin), false);
});

test('host workbench rejects the forged-origin / cross-site attack matrix with a Chinese message and no gateway call', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;

  const attacks = [
    { name: 'evil origin with same-origin', headers: { Origin: 'https://evil.com', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' } },
    { name: 'evil origin with cross-site', headers: { Origin: 'https://evil.com', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' } },
    { name: 'evil origin omitted fetch-site', headers: { Origin: 'https://evil.com', 'Content-Type': 'application/json' } },
    { name: 'origin null', headers: { Origin: 'null', 'Content-Type': 'application/json' } },
    { name: 'origin file scheme', headers: { Origin: 'file://', 'Content-Type': 'application/json' } },
    { name: 'origin evil-app scheme', headers: { Origin: 'evil-app://desktop', 'Content-Type': 'application/json' } },
    { name: 'cross-site without origin', headers: { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' } },
    { name: 'cross-site non-loopback host with matching origin', headers: { Host: '192.168.1.10:57020', Origin: 'http://192.168.1.10:57020', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' } },
    { name: 'cross-site loopback text/plain', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'text/plain' } },
    { name: 'cross-site loopback urlencoded', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded' } },
    { name: 'cross-site loopback with evil referer', headers: { Origin: origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json', Referer: 'https://evil.com/page' } },
    { name: 'dsh-app origin on non-loopback host', headers: { Host: '192.168.1.10:57020', Origin: 'dsh-app://desktop', 'Content-Type': 'application/json' } },
    { name: 'dsh-app origin on loopback with text/plain', headers: { Origin: 'dsh-app://desktop', 'Content-Type': 'text/plain' } },
    { name: 'bare post without origin or fetch-site', headers: { 'Content-Type': 'application/json' } },
    { name: 'proxy header with matching origin', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'x-oneagents-origin': 'mcp' } },
    { name: 'bearer token with matching origin', headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Authorization: 'Bearer leaked-token' } },
  ];

  for (const attack of attacks) {
    const res = await rawRequest(port, answers, { method: 'POST', headers: attack.headers, body: '{}' });
    assert.equal(res.status, 403, attack.name);
    const body = res.json();
    assert.equal(body.error, 'browser_action_required', attack.name);
    assert.equal(typeof body.message, 'string', `${attack.name} must carry a message`);
    assert.match(body.message, /[\u4e00-\u9fa5]/, `${attack.name} message must be Chinese`);
  }
  assert.equal(seen.length, 0, 'a rejected browser action must never reach the gateway');
});

test('host workbench rejection log stays sanitized and never leaks cookie or authorization values', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1', token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;

  // Build the cookie value at runtime so no secret-looking literal lives in the source.
  const cookieVal = ['plain', 'Marker', '7788'].join('');
  const lines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => lines.push(args.map(String).join(' '));
  try {
    // A forged Origin reaches the `!isSameOriginHostWrite` branch. Cookie is a sensitive
    // header that does not trip the agent guard, so its (non-)logging is observable here.
    const res = await rawRequest(port, answers, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.com',
        'Content-Type': 'application/json',
        Cookie: 'sid=' + cookieVal,
      },
      body: '{"secret":"do-not-log-this-body"}',
    });
    assert.equal(res.status, 403);
  } finally { console.warn = originalWarn; }

  const joined = lines.join('\n');
  assert.match(joined, /host workbench rejected write request/);
  assert.ok(!joined.includes(cookieVal), 'the cookie value must not be logged');
  assert.ok(!joined.includes('do-not-log-this-body'), 'the request body must not be logged');
  // Structurally the log only carries booleans and the route/method — no raw header values.
  // The Synchronizer CSRF diagnostics add two booleans and a whitelist origin-kind label.
  const payload = JSON.parse(joined.slice(joined.indexOf('{')));
  assert.deepEqual(Object.keys(payload).sort(),
    ['csrfValid', 'dshAppOrigin', 'fetchSite', 'hasCsrfHeader', 'hasOrigin', 'loopbackHost', 'method', 'nonSimpleWrite', 'originMatchesHost', 'originKind', 'route'].sort());
  assert.equal(payload.hasCsrfHeader, false, 'the request sent no X-Workbench-Csrf');
  assert.equal(payload.csrfValid, false);
  assert.equal(payload.originKind, 'https', 'a forged https Origin maps to the https label');
});

test('isSameOriginHostWrite rejects malformed Host authorities that URL parsing would otherwise launder', () => {
  const write = headers => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers } });

  // Illegal / non-numeric ports make `new URL()` throw: must not fall back to a regex strip (M1).
  for (const host of ['127.0.0.1:99999', '127.0.0.1:70000', '127.0.0.1:abc']) {
    assert.equal(isSameOriginHostWrite(write({ host, origin: 'dsh-app://app' })), false, `Host ${host} with dsh-app origin`);
  }

  // `?`/`#` are truncated into query/hash by `new URL()`: must be rejected, not laundered into a valid Host (M2).
  for (const host of ['127.0.0.1:57020?evil', '127.0.0.1:57020#evil']) {
    assert.equal(isSameOriginHostWrite(write({ host, origin: 'http://127.0.0.1:57020' })), false, `${host} omitted fetch-site`);
    assert.equal(isSameOriginHostWrite(write({ host, origin: 'http://127.0.0.1:57020', 'sec-fetch-site': 'cross-site' })), false, `${host} cross-site`);
  }

  // Legitimate loopback Host spellings are still recognised as loopback (Rule A path).
  assert.equal(isSameOriginHostWrite(write({ host: '::1', origin: 'dsh-app://app' })), true, 'bare ::1 loopback');
  assert.equal(isSameOriginHostWrite(write({ host: '[::1]:57020', origin: 'dsh-app://app' })), true, 'bracketed [::1]:port loopback');
});

test('host workbench rejects end-to-end writes with a malformed Host authority and never calls the gateway', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;

  const cases = [
    { name: 'illegal port with dsh-app origin', host: '127.0.0.1:99999', extra: { Origin: 'dsh-app://app' } },
    { name: 'out-of-range port with dsh-app origin', host: '127.0.0.1:70000', extra: { Origin: 'dsh-app://app' } },
    { name: 'non-numeric port with dsh-app origin', host: '127.0.0.1:abc', extra: { Origin: 'dsh-app://app' } },
    { name: 'query in Host with matching origin', host: '127.0.0.1:57020?evil', extra: { Origin: 'http://127.0.0.1:57020' } },
    { name: 'hash in Host with matching origin', host: '127.0.0.1:57020#evil', extra: { Origin: 'http://127.0.0.1:57020' } },
  ];
  for (const c of cases) {
    const res = await rawRequest(port, answers, {
      method: 'POST', headers: { Host: c.host, 'Content-Type': 'application/json', ...c.extra }, body: '{}',
    });
    assert.equal(res.status, 403, c.name);
    assert.equal(res.json().error, 'browser_action_required', c.name);
  }
  assert.equal(seen.length, 0, 'malformed Host writes must never reach the gateway');
});

test('isSameOriginHostWrite rejects duplicate (array) security headers on every branch', () => {
  const base = { host: '127.0.0.1:57020', origin: 'http://127.0.0.1:57020', 'sec-fetch-site': 'same-origin', referer: 'http://127.0.0.1:57020/workbench/ui/' };
  for (const name of ['sec-fetch-site', 'origin', 'host', 'referer']) {
    const headers = { ...base, 'content-type': 'application/json' };
    headers[name] = [headers[name]];
    assert.equal(isSameOriginHostWrite({ method: 'POST', headers }), false, `array ${name} must be rejected`);
  }
});

test('isSameOriginHostWrite rejects Node-merged duplicate headers folded into one string', () => {
  const write = headers => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers } });
  // Node folds repeated headers into a comma-joined string; a merged Origin can no longer match.
  assert.equal(isSameOriginHostWrite(write({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:1, https://evil.com' })), false);
  // A merged Sec-Fetch-Site is not a recognised value and stays rejected.
  assert.equal(isSameOriginHostWrite(write({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin, cross-site' })), false);
});

test('host workbench Rule A (dsh-app) enforces the Referer branch end to end', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;

  // A dsh-app Origin with an off-host Referer must be rejected before any gateway call.
  const evil = await rawRequest(port, answers, {
    method: 'POST', headers: { Origin: 'dsh-app://desktop', Referer: 'https://evil.com/page', 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(evil.status, 403, 'evil Referer must be rejected');
  assert.equal(seen.length, 0, 'zero requests may reach the gateway for an evil Referer');

  // A dsh-app Referer stays on the custom origin and is admitted.
  const dshAppReferer = await rawRequest(port, answers, {
    method: 'POST', headers: { Origin: 'dsh-app://desktop', Referer: 'dsh-app://desktop/workbench', 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(dshAppReferer.status, 200, 'a dsh-app Referer must be admitted');

  // A loopback http Referer on this host is admitted.
  const httpReferer = await rawRequest(port, answers, {
    method: 'POST', headers: { Origin: 'dsh-app://desktop', Referer: `${origin}/workbench/ui/`, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(httpReferer.status, 200, 'a same-host http Referer must be admitted');

  assert.equal(seen.length, 2, 'only the two admitted writes reach the gateway');
});

test('host workbench rejection log maps Sec-Fetch-Site to a whitelist label and truncates the route', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1', token: 'private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const longSegment = 'a'.repeat(300);
  const longPath = `${WORKBENCH_UI_PATH}/api/tasks/${longSegment}/answer`;
  const attackerFetchSite = 'x'.repeat(400);

  const lines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => lines.push(args.map(String).join(' '));
  try {
    const res = await rawRequest(port, longPath, {
      method: 'POST',
      headers: { Origin: 'https://evil.com', 'Sec-Fetch-Site': attackerFetchSite, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
  } finally { console.warn = originalWarn; }

  const joined = lines.join('\n');
  const payload = JSON.parse(joined.slice(joined.indexOf('{')));
  assert.equal(payload.fetchSite, 'other', 'an unknown Sec-Fetch-Site must log the synthetic label, not the raw value');
  assert.ok(!joined.includes(attackerFetchSite), 'the raw attacker Sec-Fetch-Site must never be logged');
  assert.ok(payload.route.length <= 65, `route must be truncated to <= 65 chars, got ${payload.route.length}`);
  assert.match(payload.route, /…$/, 'an over-long route must end with the ellipsis marker');
});

// --- Synchronizer CSRF token (X-Workbench-Csrf) -----------------------------------------

/** Read the per-instance Synchronizer token from an owner-admitted /session response. */
async function csrfTokenFrom(api) {
  const res = await fetch(`${api}/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(res.status, 200, 'the owner /session must be admitted');
  const token = res.headers.get('x-workbench-csrf');
  assert.ok(token && token.length >= 32, `session must issue a >= 32 char CSRF token, got ${token}`);
  return token;
}

test('host workbench session issues a Synchronizer CSRF token with no CORS headers', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } });
  const origin = await listen(t, handler);

  const res = await fetch(`${origin}${WORKBENCH_UI_PATH}/api/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(res.status, 200);
  const token = res.headers.get('x-workbench-csrf');
  assert.equal(typeof token, 'string', 'the session response must carry X-Workbench-Csrf');
  assert.ok(token.length >= 32, `the token must be at least 32 characters, got ${token.length}`);
  // The JSON body is byte-for-byte unchanged for backward compatibility.
  assert.deepEqual(await res.json(), { authenticated: true, loginRequired: false });
  // No CORS response header may ever be added: the token must not be readable cross-origin.
  for (const [name] of res.headers) {
    assert.ok(!name.toLowerCase().startsWith('access-control-'), `no Access-Control-* header allowed, saw ${name}`);
  }
  // HEAD carries the token too.
  const head = await rawRequest(new URL(origin).port, `${WORKBENCH_UI_PATH}/api/session`, { method: 'HEAD', headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(head.status, 200);
  assert.ok((head.headers['x-workbench-csrf'] ?? '').length >= 32, 'HEAD must also carry the token');
});

test('host workbench admits an Electron dsh-app:// write with a valid token and no Origin/Sec-Fetch-Site', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const token = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests/req-1/answers`;

  // The real Electron failure: the dsh-app:// proxy strips Origin and Sec-Fetch-Site entirely.
  const res = await rawRequest(port, answers, {
    method: 'POST', headers: { 'X-Workbench-Csrf': token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/workbench/tasks/job-1/process-requests/req-1/answers');
  assert.equal(seen[0].relay, 'relay-private', 'the page relay secret must reach the gateway');
});

test('host workbench admits an Origin: null CSRF write with and without cross-site metadata', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const token = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests/req-1/answers`;

  for (const extra of [{}, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const res = await rawRequest(port, answers, {
      method: 'POST', headers: { Origin: 'null', 'X-Workbench-Csrf': token, 'Content-Type': 'application/json', ...extra }, body: '{}',
    });
    assert.equal(res.status, 200, `Origin null ${JSON.stringify(extra)} must be admitted on loopback`);
  }
  assert.equal(seen.length, 2);
  for (const call of seen) assert.equal(call.relay, 'relay-private');
});

test('host workbench admits a dsh-app Origin + cross-site CSRF write to loopback', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const token = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests/req-1/answers`;

  const res = await rawRequest(port, answers, {
    method: 'POST', headers: { Origin: 'dsh-app://desktop', 'Sec-Fetch-Site': 'cross-site', 'X-Workbench-Csrf': token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].relay, 'relay-private');
});

test('host workbench admits a DELETE /session CSRF write with no Origin/Sec-Fetch-Site/Content-Type', async t => {
  const handler = createHostWorkbench({});
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const token = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);

  const res = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/session`, {
    method: 'DELETE', headers: { 'X-Workbench-Csrf': token },
  });
  assert.equal(res.status, 200);
});

test('host workbench fails closed on a wrong CSRF token even with a matching same-origin request', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;

  const res = await rawRequest(port, answers, {
    method: 'POST',
    headers: { 'X-Workbench-Csrf': 'definitely-not-the-token', Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 403, 'a present-but-wrong token must never fall back to the Origin heuristic');
  assert.equal(res.json().error, 'browser_action_required');
  assert.equal(seen.length, 0, 'a rejected CSRF write must never reach the gateway');
});

test('host workbench rejects a legal CSRF token paired with a forged Origin / Host / Referer / agent channel', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const handler = createHostWorkbench({ workbench: { url: gatewayOrigin, token: 'private', pageRelaySecret: 'relay-private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const token = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);
  const answers = `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`;
  const valid = { 'X-Workbench-Csrf': token, 'Content-Type': 'application/json' };

  const attacks = [
    { name: 'evil https origin', headers: { ...valid, Origin: 'https://evil.com' } },
    { name: 'file origin', headers: { ...valid, Origin: 'file://' } },
    { name: 'evil-app origin', headers: { ...valid, Origin: 'evil-app://desktop' } },
    { name: 'malformed host with query', headers: { ...valid, Host: '127.0.0.1:57020?evil', Origin: 'http://127.0.0.1:57020' } },
    { name: 'illegal host port', headers: { ...valid, Host: '127.0.0.1:99999', Origin: 'dsh-app://desktop' } },
    { name: 'evil referer', headers: { ...valid, Referer: 'https://evil.com/page' } },
    { name: 'merged comma referer', headers: { ...valid, Referer: `http://127.0.0.1:${port}/a,https://evil.com` } },
    { name: 'proxy header', headers: { ...valid, 'x-oneagents-origin': 'mcp' } },
    { name: 'bearer token', headers: { ...valid, Authorization: 'Bearer leaked-token' } },
  ];
  for (const attack of attacks) {
    const res = await rawRequest(port, answers, { method: 'POST', headers: attack.headers, body: '{}' });
    assert.equal(res.status, 403, attack.name);
    assert.equal(res.json().error, 'browser_action_required', attack.name);
  }

  // The process-requests gate still refuses even with a valid token.
  const process = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/tasks/job-1/process-requests`, {
    method: 'POST', headers: { ...valid }, body: '{}',
  });
  assert.equal(process.status, 403, 'process-requests must stay refused even with a valid CSRF token');

  assert.equal(seen.length, 0, 'no forged CSRF write may reach the gateway');
});

test('hasValidHostCsrfWrite rejects duplicate (array) guarded headers and wrong tokens', () => {
  const token = 'the-real-expected-token';
  const base = { host: '127.0.0.1:57020', origin: 'http://127.0.0.1:57020', 'x-workbench-csrf': token };
  const req = headers => ({ method: 'POST', headers });
  assert.equal(hasValidHostCsrfWrite(req({ ...base }), token), true, 'a clean matching write is admitted');
  for (const name of ['x-workbench-csrf', 'origin', 'host', 'sec-fetch-site', 'referer']) {
    const headers = { ...base, [name]: [base[name] ?? 'same-origin'] };
    assert.equal(hasValidHostCsrfWrite(req(headers), token), false, `array ${name} must be rejected`);
  }
  assert.equal(hasValidHostCsrfWrite(req({ ...base, 'x-workbench-csrf': 'wrong' }), token), false);
  assert.equal(csrfTokenMatches('', token), false, 'empty header never matches');
  assert.equal(csrfTokenMatches(token, ''), false, 'empty expected token never matches');
});

test('host workbench never issues a CSRF token to a rejected or agent GET /session', async t => {
  const denied = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' }, admit: () => ({ rejection: 401 }) });
  const deniedOrigin = await listen(t, denied);
  const r401 = await fetch(`${deniedOrigin}${WORKBENCH_UI_PATH}/api/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(r401.status, 401);
  assert.equal(r401.headers.get('x-workbench-csrf'), null, 'a 401 must not leak the token');

  const nonOwner = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' }, admit: () => ({ peer: { principal: { kind: 'agent' } } }) });
  const nonOwnerOrigin = await listen(t, nonOwner);
  const r403 = await fetch(`${nonOwnerOrigin}${WORKBENCH_UI_PATH}/api/session`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(r403.status, 403);
  assert.equal(r403.headers.get('x-workbench-csrf'), null, 'a non-owner must not receive the token');

  const open = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1' } });
  const openOrigin = await listen(t, open);
  const rAgent = await fetch(`${openOrigin}${WORKBENCH_UI_PATH}/api/session`, { headers: { 'sec-fetch-site': 'same-origin', 'x-oneagents-origin': 'mcp' } });
  assert.equal(rAgent.status, 403);
  assert.equal(rAgent.headers.get('x-workbench-csrf'), null, 'an agent request must not receive the token');
});

test('host workbench 403 log reports csrf booleans/originKind and never leaks the token value', async t => {
  const handler = createHostWorkbench({ workbench: { url: 'http://127.0.0.1:1', token: 'private' } });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;
  const realToken = await csrfTokenFrom(`${origin}${WORKBENCH_UI_PATH}/api`);
  const forged = 'forged-csrf-value-that-must-not-be-logged';

  const lines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => lines.push(args.map(String).join(' '));
  try {
    const res = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`, {
      method: 'POST', headers: { 'X-Workbench-Csrf': forged, Origin: 'https://evil.com', 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(res.status, 403);
  } finally { console.warn = originalWarn; }

  const joined = lines.join('\n');
  const payload = JSON.parse(joined.slice(joined.indexOf('{')));
  assert.equal(payload.hasCsrfHeader, true);
  assert.equal(payload.csrfValid, false, 'a forged token must be logged as invalid');
  assert.equal(payload.originKind, 'https');
  assert.ok(!joined.includes(forged), 'the forged CSRF value must never be logged');
  assert.ok(!joined.includes(realToken), 'the real CSRF token must never be logged');
});

test('host workbench admits loopback DSH Desktop owner requests carrying host Authorization without requiring a workbench token', async t => {
  const { origin: gatewayOrigin, seen } = await gateway(t);
  const desktopSecret = 'Bearer desktop-host-session-token';
  const handler = createHostWorkbench({
    workbench: { url: gatewayOrigin, token: 'gateway-private', pageRelaySecret: 'relay-private' },
    admit: async req => req.headers.authorization === desktopSecret
      ? { peer: { principal: { kind: 'owner' } } }
      : { rejection: 401 },
  });
  const origin = await listen(t, handler);
  const port = new URL(origin).port;

  // 1. Electron desktop loopback request carrying DSH's own Authorization header gets a
  //    token-free session and a CSRF token without tripping the standalone agent guard.
  const sessionRes = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/session`, {
    headers: { Authorization: desktopSecret },
  });
  assert.equal(sessionRes.status, 200);
  assert.deepEqual(sessionRes.json(), { authenticated: true, loginRequired: false });
  const csrf = sessionRes.headers['x-workbench-csrf'];
  assert.ok(typeof csrf === 'string' && csrf.length >= 32, 'must issue CSRF token for admitted desktop owner');

  // 2. Subsequent CSRF-protected write from the embedded workbench succeeds and relays gateway creds.
  const writeRes = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/tasks/job-1/answer`, {
    method: 'POST',
    headers: { Authorization: desktopSecret, 'X-Workbench-Csrf': csrf, 'Content-Type': 'application/json' },
    body: JSON.stringify({ answer: 'approved' }),
  });
  assert.equal(writeRes.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, 'Bearer gateway-private');
  assert.equal(seen[0].relay, 'relay-private');

  // 3. Wrong/leaked bearer token is still rejected by host admission (401).
  const wrongToken = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/session`, {
    headers: { Authorization: 'Bearer leaked-gateway-token' },
  });
  assert.equal(wrongToken.status, 401);
  assert.equal(wrongToken.headers['x-workbench-csrf'], undefined);

  // 4. Explicit agent/CLI headers are still rejected even with a valid desktop host Authorization.
  for (const agentHeaders of [
    { Authorization: desktopSecret, 'x-oneagents-origin': 'mcp' },
    { Authorization: desktopSecret, 'x-oneagents-session-id': 'sess-1' },
  ]) {
    const blocked = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/session`, { headers: agentHeaders });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json().error, 'browser_action_required');
  }

  // 5. Non-loopback host carrying Authorization stays rejected even if admit succeeds.
  const nonLoopback = await rawRequest(port, `${WORKBENCH_UI_PATH}/api/session`, {
    headers: { Host: '192.168.1.10:3080', Authorization: desktopSecret },
  });
  assert.equal(nonLoopback.status, 403);
  assert.equal(nonLoopback.json().error, 'browser_action_required');
});

