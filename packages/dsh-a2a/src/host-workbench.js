/**
 * The workbench page inside a hosting DSH Web GUI.
 *
 * `dsh-a2a` owns the workbench: the page, its assets, its login session and the
 * gateway relay. A host mounts it at the same origin as the GUI so the sidebar
 * panel can embed it with a relative `/workbench/ui/` iframe.
 *
 * Unlike the standalone listener, this handler answers to the host's own browser
 * session: DSH login stands in for the workbench login, and the page is framed by
 * the host (`frameAncestors: 'self'`). Gateway credentials stay on this side.
 */
import { serveWorkbenchPage, isAgentRequest, WORKBENCH_UI_PATH } from '@1agents/acp-service/a2a-standalone';

const API = `${WORKBENCH_UI_PATH}/api`;
const BODY_LIMIT = 1024 * 1024;
/** Response headers worth passing through from the gateway; the rest are ours. */
const PASSED_HEADERS = ['content-type', 'content-disposition', 'content-security-policy', 'x-content-type-options', 'cache-control'];

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
};

async function bounded(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > BODY_LIMIT) throw new Error('Request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * A Host header carrying whitespace, credentials, or an authority delimiter is malformed and never
 * trusted. `?` and `#` matter in particular: `new URL()` silently truncates them into the query/hash,
 * which would otherwise launder `Host: 127.0.0.1:57020?evil` into a valid `127.0.0.1:57020` host.
 */
const INVALID_HOST = /[\s/@\\?#]/;

/**
 * Parse a raw Host header as a URL authority under `protocol`, or `undefined` when it is malformed.
 * Rejects credentials, path, query and hash in the parsed result so a truncated or grafted Host can
 * never be normalized into a trusted one.
 */
function parseHostAuthority(hostHeader, protocol) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return undefined;
  if (INVALID_HOST.test(hostHeader)) return undefined;
  let parsed;
  try {
    parsed = new URL(`${protocol}//${hostHeader}`);
  } catch {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') return undefined;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined;
  return parsed;
}

/** Normalize a Host header into a URL `host` under `protocol`, or `undefined` when malformed. */
function normalizedHost(hostHeader, protocol) {
  return parseHostAuthority(hostHeader, protocol)?.host.toLowerCase();
}

/** An `http(s)` Origin whose authority is exactly this Host, with no credentials, path, query or hash. */
function originMatchesHost(originHeader, hostHeader) {
  if (typeof originHeader !== 'string' || originHeader === '') return false;
  let origin;
  try { origin = new URL(originHeader); } catch { return false; }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false;
  if (origin.username || origin.password) return false;
  if ((origin.pathname !== '' && origin.pathname !== '/') || origin.search || origin.hash) return false;
  const host = normalizedHost(hostHeader, origin.protocol);
  return host !== undefined && origin.host.toLowerCase() === host;
}

/** A well-formed `dsh-app://<host>` Origin. External web pages can never forge this Origin. */
function isDshAppOrigin(originHeader) {
  if (typeof originHeader !== 'string' || originHeader === '') return false;
  let origin;
  try { origin = new URL(originHeader); } catch { return false; }
  if (origin.protocol !== 'dsh-app:') return false;
  if (!origin.hostname) return false;
  if (origin.username || origin.password) return false;
  if ((origin.pathname !== '' && origin.pathname !== '/') || origin.search || origin.hash) return false;
  return true;
}

/**
 * A loopback Host header (127.0.0.1 / localhost / [::1], plus the rare bare unbracketed `::1`).
 * Anything else — including an illegal port or non-numeric port that `new URL()` rejects — is not
 * loopback; there is deliberately no regex fallback that could revive a malformed authority.
 */
function isLoopbackHost(hostHeader) {
  // A bare, unbracketed IPv6 loopback is rejected by URL parsing, so honour it explicitly.
  if (hostHeader === '::1') return true;
  const hostname = parseHostAuthority(hostHeader, 'http:')?.hostname.toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** A non-CORS "simple" write: DELETE/PUT/PATCH, or a JSON body that forces a preflight. */
function isNonSimpleWriteRequest(req) {
  const method = String(req?.method ?? '').toUpperCase();
  if (method === 'DELETE' || method === 'PUT' || method === 'PATCH') return true;
  const contentType = req?.headers?.['content-type'];
  if (typeof contentType !== 'string') return false;
  return contentType.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/** A Referer that stays on this Host (http/https) or, when allowed, on a dsh-app origin. */
function refererMatchesHostOrDshApp(refererHeader, hostHeader, allowDshApp) {
  if (refererHeader === undefined || refererHeader === null || refererHeader === '') return true;
  if (typeof refererHeader !== 'string') return false;
  let referer;
  try { referer = new URL(refererHeader); } catch { return false; }
  if (referer.protocol === 'http:' || referer.protocol === 'https:') {
    const host = normalizedHost(hostHeader, referer.protocol);
    return host !== undefined && referer.host.toLowerCase() === host;
  }
  if (allowDshApp && referer.protocol === 'dsh-app:') {
    return Boolean(referer.hostname) && !referer.username && !referer.password;
  }
  return false;
}

/**
 * Whether a page write truly comes from the workbench document on the host origin.
 *
 * The page runs in three shapes, and each reaches a different rule:
 *  - Classic same-origin HTTP frame (loopback or LAN/Tailscale): the browser sends a matching Origin
 *    plus `Sec-Fetch-Site: same-origin` (Rule C), or no Fetch Metadata at all — a non-trustworthy
 *    non-loopback HTTP origin, or a client that does not send Fetch Metadata — where the request is
 *    admitted only when the Origin authority strictly matches this Host (Rule D, the same relaxation
 *    the standalone `sameOriginBrowser` uses).
 *  - DSH Desktop embedded iframe: its ancestor chain makes Chromium report the otherwise same-origin
 *    loopback write as `Sec-Fetch-Site: cross-site`, so Rule E is the primary admission path there
 *    (loopback + non-simple write + a Host/dsh-app Referer).
 *  - Non-CORS / custom-protocol renderer (`dsh-app://`): Chromium sends no `Sec-Fetch-Site:
 *    same-origin` and no matching http(s) Origin for that scheme, so Rule A is the fallback that
 *    admits it (loopback + non-simple write + a Host/dsh-app Referer); external web pages can never
 *    forge a `dsh-app://` Origin.
 * A present but non-matching http(s) Origin is always treated as forged (Rule B), and bare script
 * writes with no Origin, `Origin: null`, and every agent/proxy path stay rejected.
 *
 * Host matching normalizes default ports through the URL parser, so `Host: example.com:80` matches
 * `Origin: http://example.com` (and `Host: example.com:443` matches `Origin: https://example.com`).
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isSameOriginHostWrite(req) {
  const headers = req?.headers ?? {};
  // Duplicate (array) security headers are ambiguous; never trust them.
  for (const name of ['sec-fetch-site', 'origin', 'host', 'referer']) {
    if (Array.isArray(headers[name])) return false;
  }
  const fetchSite = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  const hasOrigin = headers.origin !== undefined;
  const originOk = hasOrigin && originMatchesHost(headers.origin, headers.host);
  const dshAppOrigin = hasOrigin && isDshAppOrigin(headers.origin);

  // Rule A: DSH Desktop dsh-app:// channel — only a loopback host and a non-simple write,
  // with a referer that stays on the host or dsh-app origin.
  if (dshAppOrigin) {
    return isLoopbackHost(headers.host)
      && isNonSimpleWriteRequest(req)
      && ['', 'none', 'same-origin', 'same-site', 'cross-site'].includes(fetchSite)
      && refererMatchesHostOrDshApp(headers.referer, headers.host, true);
  }

  // Rule B: a present but non-matching Origin is forged; reject it even when the request
  // claims Sec-Fetch-Site: same-origin.
  if (hasOrigin && !originOk) return false;

  // Rule C: the classic same-origin browser write (kept without requiring Origin for the
  // existing non-Origin regression case).
  if (fetchSite === 'same-origin') return true;

  // Rule D: metadata omitted (LAN/Tailscale HTTP, Electron/WebView) or `none`/`same-site` —
  // only when the Origin authority strictly matches this Host.
  if (fetchSite === '' || fetchSite === 'none' || fetchSite === 'same-site') return originOk === true;

  // Rule E: an Electron/WebView iframe ancestor chain reports a loopback write as cross-site.
  if (fetchSite === 'cross-site') {
    return originOk === true
      && isLoopbackHost(headers.host)
      && isNonSimpleWriteRequest(req)
      && refererMatchesHostOrDshApp(headers.referer, headers.host, true);
  }

  return false;
}

/**
 * @param options.workbench Gateway origin plus the bearer token and page relay secret.
 * @param options.admit     Host browser admission; returns `{ rejection }` when the request is not the owner's.
 * @param options.hostControls Returns in-process A2A host controls (`taskSession`, `sessionTask`) when `oneagents-acp` mounts A2A on this host.
 */
export function createHostWorkbench(options = {}) {
  const workbench = options.workbench;
  const gateway = workbench?.url ? new URL(workbench.url).origin : undefined;

  return async function handleHostWorkbench(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    if (pathname !== API && !pathname.startsWith(`${API}/`)) {
      return serveWorkbenchPage(req, res, pathname, { frameAncestors: "'self'" });
    }

    // The host's browser login is the workbench login: no separate token in the page.
    if (options.admit) {
      const admission = options.admit(req);
      if (admission && 'rejection' in admission) {
        return json(res, admission.rejection, { error: admission.rejection === 401 ? 'login_required' : 'forbidden' });
      }
      const principal = admission?.peer?.principal;
      if (principal && principal.kind !== 'owner') return json(res, 403, { error: 'forbidden' });
    }
    const route = pathname.slice(API.length);
    // Agents and tools use the bearer API, never the person's browser session.
    if (isAgentRequest(req)) {
      return json(res, 403, { error: 'browser_action_required', message: '代理和工具请使用带令牌的工作台接口，不要通过页面会话提交。' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginHostWrite(req)) {
      // Sanitized diagnostics only: a whitelist label for Sec-Fetch-Site, booleans, the method and a
      // length-capped route. Never log cookie/token/authorization values, any raw header value, or the body.
      const headers = req.headers ?? {};
      const rawFetchSite = headers['sec-fetch-site'];
      const normalizedFetchSite = String(rawFetchSite ?? '').trim().toLowerCase();
      const fetchSite = Array.isArray(rawFetchSite)
        ? 'duplicate'
        : (['same-origin', 'same-site', 'cross-site', 'none'].includes(normalizedFetchSite)
          ? normalizedFetchSite
          : (normalizedFetchSite === '' ? 'missing' : 'other'));
      const loggedRoute = route.length > 64 ? `${route.slice(0, 64)}…` : route;
      console.warn('[dsh-a2a] host workbench rejected write request:', JSON.stringify({
        method: req.method,
        route: loggedRoute,
        fetchSite,
        hasOrigin: headers.origin !== undefined,
        originMatchesHost: headers.origin !== undefined && originMatchesHost(headers.origin, headers.host),
        dshAppOrigin: headers.origin !== undefined && isDshAppOrigin(headers.origin),
        loopbackHost: isLoopbackHost(headers.host),
        nonSimpleWrite: isNonSimpleWriteRequest(req),
      }));
      return json(res, 403, { error: 'browser_action_required', message: '请在本工作台页面提交。' });
    }

    if (route === '/session') return json(res, 200, { authenticated: true, loginRequired: false });

    // When the in-process A2A host is mounted on this DSH instance, resolve the live
    // session so the workbench can offer "Take over in DSH". Headless executions have
    // no DSH GUI session on this host and report `headless_runtime`.
    const task = /^\/dsh\/tasks\/([^/]+)$/.exec(route);
    if (task) {
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
      const controls = typeof options.hostControls === 'function' ? options.hostControls() : undefined;
      if (controls) {
        const taskId = decodeURIComponent(task[1]);
        const sessionId = controls.taskSession?.(taskId);
        if (!sessionId) return json(res, 200, { available: false, reason: 'not_on_this_host' });
        const info = controls.sessionTask?.(sessionId);
        return json(res, 200, {
          available: true,
          sessionId,
          ...(info ? {
            task: {
              taskId: info.taskId,
              ...(info.jobId ? { jobId: info.jobId } : {}),
              state: info.state,
              running: info.running,
              resubmittable: info.resubmittable,
            },
          } : {}),
        });
      }
      return json(res, 200, { available: false, reason: 'headless_runtime' });
    }

    if (!gateway) {
      return json(res, 503, { error: 'workbench_not_configured', message: '未配置 workbench.url，无法连接任务网关。' });
    }
    // As on the gateway page, only the execution host opens process requests.
    if (req.method === 'POST' && /^\/tasks\/[^/]+\/process-requests$/.test(route)) {
      return json(res, 403, { error: 'browser_action_required', message: '仅执行宿主可发起过程审批请求。' });
    }

    let body;
    try {
      body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await bounded(req);
    } catch {
      return json(res, 413, { error: 'Request body too large' });
    }

    // The page relay secret identifies the person on this page to the gateway.
    const headers = {
      ...(workbench.token?.trim() ? { Authorization: `Bearer ${workbench.token}` } : {}),
      ...(workbench.pageRelaySecret ? { 'X-Workbench-Page-Relay': workbench.pageRelaySecret } : {}),
      ...(body ? { 'Content-Type': String(req.headers['content-type'] ?? 'application/json') } : {}),
    };

    let upstream;
    try {
      upstream = await fetch(new URL(`/workbench${route}${url.search}`, gateway), {
        method: req.method, headers, redirect: 'error', signal: AbortSignal.timeout(60_000),
        ...(body ? { body: new Uint8Array(body) } : {}),
      });
    } catch {
      return json(res, 502, { error: 'gateway_unreachable', message: '任务网关不可达。' });
    }

    const passed = {};
    for (const name of PASSED_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) passed[name] = value;
    }
    res.writeHead(upstream.status, passed);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  };
}

export { WORKBENCH_UI_PATH };
