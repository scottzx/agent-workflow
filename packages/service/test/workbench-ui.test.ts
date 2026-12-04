import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { sameOriginBrowser } from '../src/a2a/workbench-ui.js';
import { AcpTaskApiError, acpTaskService, resetCsrfToken, session } from '../workbench-ui/src/api.js';

const uiDir = fileURLToPath(new URL('../dist/workbench-ui/', import.meta.url));

const token = 'workbench-page-test-credential';

/** Send a request with a caller-controlled `Host` header (fetch forbids it), over a real socket. */
function sendRaw(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers ?? {} }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-ui-'));
  const host = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token, reviewerId: 'local-owner' } }, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${host.port}`;
  const browser = (cookie?: string, extra: Record<string, string> = {}) => ({
    'Sec-Fetch-Site': 'same-origin', Origin: base, ...(cookie ? { Cookie: cookie } : {}), ...extra,
  });
  return { base, browser };
}

test('the gateway serves its own workbench page with a hardened document', async t => {
  const { base } = await fixture(t);
  const page = await fetch(`${base}/workbench/ui/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const csp = page.headers.get('content-security-policy') ?? '';
  assert.match(csp, /frame-ancestors 'none'/);
  // The page carries its own inline SVG icon, so the browser never asks for /favicon.ico; data: images stay allowed.
  assert.match(csp, /img-src 'self' data:/);
  const html = await page.text();
  assert.match(html, /\/workbench\/ui\/app\.js/);
  assert.match(html, /<link rel="icon"[^>]*data:image\/svg\+xml/i);
  assert.doesNotMatch(html, /favicon\.ico/);
  assert.equal((await fetch(`${base}/workbench/ui/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/workbench/ui/build.mjs`)).status, 404);
  // Only generated renderer chunks are served besides the entry files; names that merely look similar are not.
  assert.equal((await fetch(`${base}/workbench/ui/chunk-MISSING.js`)).status, 404);
  assert.equal((await fetch(`${base}/workbench/ui/chunk-..%2Fapp.js`)).status, 404);
  assert.equal((await fetch(`${base}/workbench/ui/chunk-x.css`)).status, 404);
  assert.equal((await fetch(`${base}/workbench/ui/index.html`)).status, 404);
});

test('page login uses an HttpOnly cookie, and page writes need a same-origin browser', async t => {
  const { base, browser } = await fixture(t);
  assert.equal((await fetch(`${base}/workbench/ui/api/tasks`)).status, 401);
  const wrong = await fetch(`${base}/workbench/ui/api/session`, { method: 'POST', headers: browser(), body: JSON.stringify({ token: 'nope' }) });
  assert.equal(wrong.status, 401);
  const crossSite = await fetch(`${base}/workbench/ui/api/session`, { method: 'POST',
    headers: { ...browser(), 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ token }) });
  assert.equal(crossSite.status, 403);
  const login = await fetch(`${base}/workbench/ui/api/session`, { method: 'POST', headers: browser(), body: JSON.stringify({ token }) });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\/workbench\/ui/);
  assert.ok(!setCookie.includes(token), 'the cookie is a session id, not the workbench token');
  const cookie = setCookie.split(';')[0]!;

  const list = await fetch(`${base}/workbench/ui/api/tasks?filter=all`, { headers: { Cookie: cookie } });
  assert.equal(list.status, 200);
  const bearer = await fetch(`${base}/workbench/tasks?filter=all`, { headers: { Authorization: `Bearer ${token}` } });
  assert.deepEqual(await list.json(), await bearer.json());

  const draft = { name: 'Excel 求和', acpAgent: 'grok-build', targetId: 'legacy:iso', modeId: 'acceptEdits', options: [] };
  const forged = await fetch(`${base}/workbench/ui/api/agents`, { method: 'POST', headers: { Cookie: cookie }, body: JSON.stringify(draft) });
  assert.equal(forged.status, 403);
  const agentTool = await fetch(`${base}/workbench/ui/api/agents`, { method: 'POST',
    headers: browser(cookie, { 'X-OneAgents-Origin': 'mcp' }), body: JSON.stringify(draft) });
  assert.equal(agentTool.status, 403);
  const created = await fetch(`${base}/workbench/ui/api/agents`, { method: 'POST', headers: browser(cookie), body: JSON.stringify(draft) });
  assert.equal(created.status, 200);
  const catalog = await created.json() as { draft: { agentId: string }; developing: unknown[] };
  assert.equal(catalog.developing.length, 1);

  const opened = await fetch(`${base}/workbench/ui/api/tasks/job-1/process-requests`, { method: 'POST', headers: browser(cookie), body: '{}' });
  assert.equal(opened.status, 403);

  const logout = await fetch(`${base}/workbench/ui/api/session`, { method: 'DELETE', headers: browser(cookie) });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${base}/workbench/ui/api/tasks`, { headers: { Cookie: cookie } })).status, 401);
});

test('the workbench entry is code-split and only hashed chunks are immutable', async t => {
  const { base } = await fixture(t);
  const names = await readdir(uiDir);
  const chunks = names.filter(name => /^chunk-[A-Za-z0-9_-]+\.js$/.test(name));
  assert.ok(chunks.length >= 2, `expected module chunks, got ${names.join(', ')}`);
  const entry = await readFile(join(uiDir, 'app.js'), 'utf8');
  const entryStat = await stat(join(uiDir, 'app.js'));
  assert.ok(entryStat.size < 60 * 1024, `app.js is ${entryStat.size} bytes; expected a slim shell under 60KB`);
  assert.match(entry, /import\(/, 'the shell should lazy-load module chunks');
  assert.ok(chunks.some(name => entry.includes(name) || entry.includes('chunk-')), 'the shell should reference a split chunk');

  const page = await fetch(`${base}/workbench/ui/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const app = await fetch(`${base}/workbench/ui/app.js`);
  assert.equal(app.status, 200);
  assert.equal(app.headers.get('cache-control'), 'no-store');
  const css = await fetch(`${base}/workbench/ui/app.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('cache-control'), 'no-store');
  // Mobile filter chips keep their label on one line and let the bar scroll instead of stacking glyphs.
  const cssText = await readFile(join(uiDir, 'app.css'), 'utf8');
  assert.match(cssText, /\.acp-workbench-views button[^}]*flex: 0 0 auto/);
  assert.match(cssText, /\.acp-workbench-views button[^}]*white-space: nowrap/);
  assert.match(cssText, /\.acp-header-actions[^}]*flex: 0 0 auto/);
  // All five desktop split-pane tabs (approvals, cases, tasks, workflows, agents) lock to viewport height
  // with independent pane scrolling. Each module is checked in its own selector so the rule can grow.
  assert.match(cssText, /\.acp-workbench:not\(\.is-full-detail\)\s*\{[^}]*height:\s*100dvh;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/);
  for (const modulePane of ['.acp-approvals', '.acp-agent-module', '.acp-workflow-module']) {
    assert.match(cssText, new RegExp(`\\.acp-workbench:not\\(\\.is-full-detail\\)\\s*>\\s*\\${modulePane}[^{]*\\{[^}]*flex:\\s*1;[^}]*min-height:\\s*0;[^}]*display:\\s*flex;[^}]*flex-direction:\\s*column;`));
  }
  for (const layout of ['.acp-workbench-body', '.acp-approvals-split', '.acp-agent-layout', '.acp-workflow-layout']) {
    assert.match(cssText, new RegExp(`\\.acp-workbench:not\\(\\.is-full-detail\\)\\s+\\${layout}[^{]*\\{[^}]*flex:\\s*1;[^}]*min-height:\\s*0;[^}]*grid-template-rows:\\s*minmax\\(0,\\s*1fr\\);`));
  }
  // Cascade regression (PR #101 CR M1): the workflow module's desktop two-column rule must be
  // declared BEFORE the `@media (max-width: 768px)` single-column override. Equal specificity means
  // source order decides, so a later base rule would silently keep two columns on a phone.
  const workflowColumnRules = [...cssText.matchAll(/\.acp-workflow-layout[^{}]*\{[^}]*\}/g)]
    .filter(match => (match[0] ?? '').includes('grid-template-columns'));
  assert.equal(workflowColumnRules.length, 2, 'only the desktop rule and the mobile override set columns');
  assert.match(workflowColumnRules[0]![0], /grid-template-columns:\s*minmax\(240px,\s*330px\)\s*minmax\(0,\s*1fr\)/);
  assert.match(workflowColumnRules[1]![0], /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  const firstMobileBreakpoint = cssText.indexOf('@media (max-width: 768px)');
  assert.ok(firstMobileBreakpoint > 0, 'the mobile breakpoint must exist');
  assert.ok(workflowColumnRules[0]!.index! < firstMobileBreakpoint, 'the desktop rule must precede the mobile breakpoint');
  assert.ok(workflowColumnRules[1]!.index! > firstMobileBreakpoint, 'the single-column override must sit inside a mobile breakpoint');
  for (const pane of ['.acp-workbench-table', '.acp-detail', '.acp-approval-queue', '.acp-approval-detail', '.acp-agent-list', '.acp-agent-detail', '.acp-workflow-list', '.acp-workflow-detail']) {
    assert.match(cssText, new RegExp(`\\.acp-workbench:not\\(\\.is-full-detail\\)\\s+\\${pane}[^{]*\\{[^}]*min-height:\\s*0;[^}]*overflow-y:\\s*auto;[^}]*overscroll-behavior:\\s*contain;`));
  }
  // Keeping the detail pane pinned to column 2 prevents empty-list hiding from squeezing it into the
  // narrow list track on desktop, while mobile resets it to auto.
  for (const detail of ['.acp-agent-detail', '.acp-workflow-detail']) {
    assert.match(cssText, new RegExp(`\\.acp-workbench:not\\(\\.is-full-detail\\)\\s+\\${detail}[^{]*\\{[^}]*grid-column:\\s*2;`));
  }
  assert.match(cssText, /\.acp-case-panel\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
  assert.match(cssText, /@media \(max-width: 768px\)\s*\{[\s\S]*\.acp-workbench:not\(\.is-full-detail\)\s*\{[^}]*height:\s*auto;[^}]*display:\s*block;[^}]*overflow:\s*visible;/);
  for (const detail of ['.acp-agent-detail', '.acp-workflow-detail']) {
    assert.match(cssText, new RegExp(`@media \\(max-width: 768px\\)\\s*\\{[\\s\\S]*\\.acp-workbench:not\\(\\.is-full-detail\\)\\s+\\${detail}[^{]*\\{[^}]*grid-column:\\s*auto;`));
  }
  // The workflow module keeps its master-detail switch on a phone: list and detail never share the screen.
  assert.match(cssText, /\.acp-workflow-layout:not\(\.is-showing-detail\)\s+\.acp-workflow-detail\s*\{\s*display:\s*none;/);
  assert.match(cssText, /\.acp-workflow-layout\.is-showing-detail\s+\.acp-workflow-list\s*\{\s*display:\s*none;/);
  const session = await fetch(`${base}/workbench/ui/api/session`);
  assert.equal(session.headers.get('cache-control'), 'no-store');

  const chunk = await fetch(`${base}/workbench/ui/${chunks[0]}`);
  assert.equal(chunk.status, 200);
  assert.equal(chunk.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await fetch(`${base}/workbench/ui/chunk-MISSING.js`)).status, 404);
  assert.equal((await fetch(`${base}/workbench/ui/chunk-..%2Fapp.js`)).status, 404);
  assert.equal((await fetch(`${base}/workbench/ui/chunk-x.css`)).status, 404);
});

test('the bearer workbench API still refuses browser origins', async t => {
  const { base } = await fixture(t);
  const response = await fetch(`${base}/workbench/tasks`, { headers: { Authorization: `Bearer ${token}`, Origin: base } });
  assert.equal(response.status, 403);
});

test('without a workbench token the page and API need no login, and page writes still need a same-origin browser', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-ui-open-'));
  const host = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { reviewerId: 'local-owner' } }, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${host.port}`;
  assert.deepEqual(await (await fetch(`${base}/workbench/ui/api/session`)).json(), { authenticated: true, loginRequired: false });
  assert.equal((await fetch(`${base}/workbench/ui/api/tasks`)).status, 200);
  assert.equal((await fetch(`${base}/workbench/tasks?filter=all`)).status, 200);
  const draft = { name: 'Excel 求和', acpAgent: 'grok-build', targetId: 'legacy:iso', modeId: 'acceptEdits', options: [] };
  assert.equal((await fetch(`${base}/workbench/ui/api/agents`, { method: 'POST', body: JSON.stringify(draft) })).status, 403);
  const created = await fetch(`${base}/workbench/ui/api/agents`, { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin', Origin: base }, body: JSON.stringify(draft) });
  assert.equal(created.status, 200);
});

test('sameOriginBrowser trusts a matching Origin when Sec-Fetch-Site is omitted or none, and rejects everything else', () => {
  const lanHost = '192.168.1.10:57020';
  const lanOrigin = 'http://192.168.1.10:57020';
  const req = (headers: Record<string, string | string[] | undefined>) => ({ headers } as unknown as IncomingMessage);

  // Non-loopback HTTP sends no Sec-Fetch-Site; a strict Origin match must pass.
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin })), true);
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin, 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin, 'sec-fetch-site': 'none' })), true);

  // Missing Origin, mismatched Origin, or malformed Host stays rejected.
  assert.equal(sameOriginBrowser(req({ host: lanHost })), false);
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: 'https://evil.com' })), false);
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: 'https://evil.com', 'sec-fetch-site': 'same-origin' })), false);
  assert.equal(sameOriginBrowser(req({ host: `${lanHost}/evil`, origin: lanOrigin })), false);

  // Cross-site / same-site and unknown or duplicate metadata stays rejected even with a matching Origin.
  for (const fetchSite of ['cross-site', 'same-site', 'weird']) {
    assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin, 'sec-fetch-site': fetchSite })), false, fetchSite);
  }
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: [lanOrigin, lanOrigin], 'sec-fetch-site': 'same-origin' })), false);
});

test('sameOriginBrowser rejects a Host with query/hash or an illegal port, and any duplicate header', () => {
  const lanHost = '192.168.1.10:57020';
  const lanOrigin = 'http://192.168.1.10:57020';
  const req = (headers: Record<string, string | string[] | undefined>) => ({ headers } as unknown as IncomingMessage);

  // `?`/`#` would be truncated into query/hash by `new URL()`; must be rejected, not laundered (M2).
  assert.equal(sameOriginBrowser(req({ host: `${lanHost}?evil`, origin: lanOrigin })), false, 'query in Host');
  assert.equal(sameOriginBrowser(req({ host: `${lanHost}#evil`, origin: lanOrigin })), false, 'hash in Host');
  // An illegal port makes `new URL()` throw.
  assert.equal(sameOriginBrowser(req({ host: '192.168.1.10:99999', origin: lanOrigin })), false, 'illegal port');

  // Duplicate (array) host / sec-fetch-site headers stay rejected.
  assert.equal(sameOriginBrowser(req({ host: [lanHost], origin: lanOrigin, 'sec-fetch-site': 'same-origin' })), false, 'array host');
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin, 'sec-fetch-site': ['same-origin'] })), false, 'array sec-fetch-site');

  // Node folds repeated headers into a comma-joined string; neither a merged Origin nor a merged
  // Sec-Fetch-Site may pass.
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: `${lanOrigin}, https://evil.com`, 'sec-fetch-site': 'same-origin' })), false, 'merged origin');
  assert.equal(sameOriginBrowser(req({ host: lanHost, origin: lanOrigin, 'sec-fetch-site': 'same-origin, cross-site' })), false, 'merged sec-fetch-site');
});

test('non-loopback HTTP page session POST passes over the wire while missing/mismatched/cross-site origins stay rejected', async t => {
  const { base } = await fixture(t);
  const port = Number(new URL(base).port);
  const lanHost = '192.168.1.10:57020';
  const lanOrigin = 'http://192.168.1.10:57020';

  // A LAN/Tailscale browser sends no Sec-Fetch-Site; a strict Origin match must be enough.
  const ok = await sendRaw(port, '/workbench/ui/api/session', {
    method: 'POST',
    headers: { Host: lanHost, Origin: lanOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(ok.status, 200, 'a matching non-loopback Origin must be admitted');

  const noOrigin = await sendRaw(port, '/workbench/ui/api/session', {
    method: 'POST', headers: { Host: lanHost, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal(noOrigin.status, 403, 'a write without an Origin must stay rejected');

  const evil = await sendRaw(port, '/workbench/ui/api/session', {
    method: 'POST', headers: { Host: lanHost, Origin: 'https://evil.com', 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal(evil.status, 403, 'a mismatched Origin must stay rejected');

  for (const fetchSite of ['cross-site', 'same-site']) {
    const res = await sendRaw(port, '/workbench/ui/api/session', {
      method: 'POST', headers: { Host: lanHost, Origin: lanOrigin, 'Sec-Fetch-Site': fetchSite, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 403, `Sec-Fetch-Site: ${fetchSite} must stay rejected`);
  }
});

// --- Client-side Synchronizer CSRF token handling (workbench-ui/src/api.ts) -----------------

/** A fake fetch response with a JSON body and optional headers, matching the browser Fetch API surface the client uses. */
function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

test('api captures the CSRF token from session.status and echoes it on writes and logout', async () => {
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; csrf: string | null }> = [];
  const token = 'csrf-token-from-session';
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      calls.push({ url, method, csrf: headers.get('x-workbench-csrf') });
      if (url.endsWith('/session') && method === 'GET') {
        return jsonResponse({ authenticated: true, loginRequired: false }, 200, { 'x-workbench-csrf': token });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    resetCsrfToken();

    await session.status();
    await acpTaskService.answerProcessRequest('job-1', 'req-1', { answer: 'yes' } as never);
    await session.logout();

    const answer = calls.find(c => c.method === 'POST' && c.url.includes('/process-requests/'));
    const logout = calls.find(c => c.method === 'DELETE');
    assert.equal(answer?.csrf, token, 'answerProcessRequest must echo the captured token');
    assert.equal(logout?.csrf, token, 'logout must echo the captured token');

    // After logout the local token is cleared, so the next write bootstraps a fresh one.
    const before = calls.length;
    await acpTaskService.answerProcessRequest('job-2', 'req-2', { answer: 'no' } as never);
    assert.equal(calls[before]?.method, 'GET', 'a write after logout must first GET /session to re-bootstrap');
    assert.ok(calls.slice(before).some(c => c.method === 'POST' && c.csrf === token), 'the re-bootstrapped token is sent');
  } finally {
    globalThis.fetch = realFetch;
    resetCsrfToken();
  }
});

test('api bootstraps a token via GET /session before the first write when none was captured', async () => {
  const realFetch = globalThis.fetch;
  const order: string[] = [];
  const writeTokens: Array<string | null> = [];
  const token = 'bootstrapped-token';
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      order.push(`${method} ${url}`);
      if (url.endsWith('/session') && method === 'GET') {
        return jsonResponse({ authenticated: true }, 200, { 'x-workbench-csrf': token });
      }
      if (method !== 'GET' && method !== 'HEAD') writeTokens.push(headers.get('x-workbench-csrf'));
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    resetCsrfToken();

    await acpTaskService.answerProcessRequest('job-1', 'req-1', { answer: 'yes' } as never);

    assert.equal(order[0], 'GET /workbench/ui/api/session', 'the very first request must be the token bootstrap');
    assert.deepEqual(writeTokens, [token], 'the write must carry the freshly bootstrapped token');
  } finally {
    globalThis.fetch = realFetch;
    resetCsrfToken();
  }
});

test('api refreshes the token and retries once when a write returns 403 browser_action_required', async () => {
  const realFetch = globalThis.fetch;
  let sessionGets = 0;
  let writes = 0;
  const sentTokens: Array<string | null> = [];
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      if (url.endsWith('/session') && method === 'GET') {
        sessionGets += 1;
        return jsonResponse({ authenticated: true }, 200, { 'x-workbench-csrf': sessionGets === 1 ? 'old-token' : 'new-token' });
      }
      if (method !== 'GET' && method !== 'HEAD') {
        writes += 1;
        sentTokens.push(headers.get('x-workbench-csrf'));
        return writes === 1
          ? jsonResponse({ error: 'browser_action_required' }, 403)
          : jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    resetCsrfToken();

    await session.status(); // seeds 'old-token'
    const result = await acpTaskService.answerProcessRequest('job-1', 'req-1', { answer: 'yes' } as never);

    assert.ok(result, 'the retried write must resolve');
    assert.equal(writes, 2, 'exactly one retry');
    assert.deepEqual(sentTokens, ['old-token', 'new-token'], 'the retry carries the refreshed token');
    assert.equal(sessionGets, 2, 'one seed GET plus one refresh GET');
  } finally {
    globalThis.fetch = realFetch;
    resetCsrfToken();
  }
});

test('api does not retry (and throws) when the refreshed token is unchanged', async () => {
  const realFetch = globalThis.fetch;
  let sessionGets = 0;
  let writes = 0;
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      if (url.endsWith('/session') && method === 'GET') {
        sessionGets += 1;
        return jsonResponse({ authenticated: true }, 200, { 'x-workbench-csrf': 'same-token' });
      }
      writes += 1;
      return jsonResponse({ error: 'browser_action_required' }, 403);
    }) as typeof fetch;
    resetCsrfToken();
    await session.status(); // seeds 'same-token'

    await assert.rejects(
      () => acpTaskService.answerProcessRequest('job-1', 'req-1', { answer: 'yes' } as never),
      (error: unknown) => {
        assert.ok(error instanceof AcpTaskApiError, 'a failed write must surface as AcpTaskApiError');
        assert.equal(error.status, 403);
        assert.equal(error.code, 'browser_action_required');
        return true;
      },
    );
    assert.equal(writes, 1, 'no retry when the token did not change');
    assert.equal(sessionGets, 2, 'the seed GET plus one refresh attempt, but no retried write');
  } finally {
    globalThis.fetch = realFetch;
    resetCsrfToken();
  }
});

test('api sends a write without a CSRF header when the gateway issues no token (standalone :36814)', async () => {
  const realFetch = globalThis.fetch;
  let sessionGets = 0;
  const writeTokens: Array<string | null> = [];
  try {
    globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      if (url.endsWith('/session') && method === 'GET') {
        sessionGets += 1;
        return jsonResponse({ authenticated: true }, 200); // no x-workbench-csrf header
      }
      if (method !== 'GET' && method !== 'HEAD') writeTokens.push(headers.get('x-workbench-csrf'));
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    resetCsrfToken();

    await acpTaskService.answerProcessRequest('job-1', 'req-1', { answer: 'yes' } as never);

    assert.equal(sessionGets, 1, 'it must try exactly one bootstrap and silently get no token');
    assert.deepEqual(writeTokens, [null], 'no empty X-Workbench-Csrf header may be attached');
  } finally {
    globalThis.fetch = realFetch;
    resetCsrfToken();
  }
});

