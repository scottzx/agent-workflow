import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteAgentGateway, serveA2AGateway } from '../src/a2a/gateway.js';
import { classifyProbeError, redactForLog } from '../src/a2a/safe-diagnostics.js';

function listen(server: Server): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP address'));
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>(done => server.close(() => done())) });
    });
  });
}

function agentCard(url: string) {
  return {
    name: 'Mock A2A Host', description: 'test', url: `${url}/a2a`, version: '1.0.0', protocolVersion: '1.0',
    capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
    supportedInterfaces: [{ url: `${url}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  };
}

test('classifyProbeError distinguishes timeout / ECONNREFUSED / HTTP / DNS and never leaks secrets', () => {
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  assert.equal(classifyProbeError(timeout).kind, 'timeout');

  const refused = new Error('fetch failed') as Error & { cause?: unknown };
  refused.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
  const refusedInfo = classifyProbeError(refused);
  assert.equal(refusedInfo.kind, 'connection_refused');
  assert.equal(refusedInfo.code, 'ECONNREFUSED');

  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND dead-host'), { code: 'ENOTFOUND' });
  assert.equal(classifyProbeError(dns).kind, 'dns');

  const http = Object.assign(new Error('Agent card request failed'), { status: 503 });
  const httpInfo = classifyProbeError(http);
  assert.equal(httpInfo.kind, 'http_status');
  assert.equal(httpInfo.httpStatus, 503);

  assert.equal(classifyProbeError(new Error('something else')).kind, 'other');

  const pw = 'pw' + 'x'.repeat(24);
  const queryToken = 'qt' + 'y'.repeat(24);
  const bearer = 'tok' + 'z'.repeat(24);
  const leaky = redactForLog(`GET https://user:${pw}@host:8443/path?token=${queryToken} Authorization: Bearer ${bearer}`);
  assert.ok(!leaky.includes(pw), leaky);
  assert.ok(!leaky.includes(queryToken), leaky);
  assert.ok(!leaky.includes(bearer), leaky);
  assert.ok(leaky.includes('<redacted>') || leaky.includes('?<redacted>'), leaky);
});

test('probeTarget reports a safe diagnostic and auto-recovers a cached failure before dispatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-probe-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hostAlive = false;
  let cardHits = 0;
  let baseUrl = '';
  const host = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/.well-known/agent-card.json' && req.method === 'GET') {
      cardHits += 1;
      if (!hostAlive) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(agentCard(baseUrl)));
      return;
    }
    res.writeHead(405); res.end();
  });
  const bound = await listen(host);
  baseUrl = bound.url;
  t.after(() => bound.close());

  const logLines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };
  t.after(() => { console.error = originalError; });

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    pollIntervalMs: 60_000,
    probeRecovery: { enabled: true, minIntervalMs: 100, maxFailureTtlMs: 600_000 },
    remotes: { local: { url: baseUrl, token: 'local-test-token' } },
  });
  t.after(() => gateway.close());

  // 1) Failed probe: HTTP 503 is preserved as a safe diagnostic, not collapsed into an opaque code.
  const failed = await gateway.invoke('execution_target_probe', { targetId: 'host:local' }) as any;
  assert.equal(failed.health.connectionStatus, 'unreachable');
  assert.equal(failed.health.reasonCode, 'read_only_probe_failed');
  assert.equal(failed.diagnostic.kind, 'http_status');
  assert.equal(failed.diagnostic.httpStatus, 503);
  assert.ok(failed.health.checkedScope.includes('probe_failure:http_status'));
  assert.ok(failed.health.checkedScope.includes('probe_http_status:503'));
  const failureLog = logLines.find(line => line.includes('probeTarget failed'));
  assert.ok(failureLog, 'a redacted probe failure log line must be emitted');
  assert.ok(failureLog!.includes('"kind":"http_status"'), failureLog);

  // 2) Host recovers; a dispatch that hits the cached unavailable health triggers ONE forced
  // re-probe and then proceeds (the 405 proves the health gate was passed, not the cache).
  hostAlive = true;
  const hitsBefore = cardHits;
  const dispatched = await gateway.invoke('execution_submit', {
    originSessionId: 'origin-probe-recovery', targetId: 'host:local', input: { prompt: 'hello', cwd: dir },
  }) as { error?: string };
  assert.match(String(dispatched.error ?? ''), /405/, 'dispatch must reach the recovered host');
  assert.ok(cardHits > hitsBefore, 'a forced re-probe must run before dispatch against cached-unavailable health');

  const recovered = await gateway.invoke('execution_target_probe', { targetId: 'host:local' }) as any;
  assert.equal(recovered.health.targetStatus, 'ready');
  assert.equal(recovered.health.failureCount, 0);
});

test('dispatch re-probe is rate limited and single-flight against a dead host', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-probe-storm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let cardHits = 0;
  let baseUrl = '';
  const host = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/.well-known/agent-card.json' && req.method === 'GET') {
      cardHits += 1; res.writeHead(503); res.end(); return;
    }
    res.writeHead(405); res.end();
  });
  const bound = await listen(host);
  baseUrl = bound.url;
  t.after(() => bound.close());

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    pollIntervalMs: 60_000,
    probeRecovery: { enabled: true, minIntervalMs: 10 * 60_000, maxFailureTtlMs: 600_000 },
    remotes: { local: { url: baseUrl, token: 'storm-test-token' } },
  });
  t.after(() => gateway.close());

  const originalError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalError; });

  await gateway.invoke('execution_target_probe', { targetId: 'host:local' }) as any;
  const hitsBefore = cardHits;

  const results = await Promise.allSettled([0, 1, 2].map(i => gateway.invoke('execution_submit', {
    originSessionId: `origin-storm-${i}`, targetId: 'host:local', input: { prompt: 'hello', cwd: dir },
  })));
  for (const result of results) {
    assert.equal(result.status, 'rejected');
    if (result.status === 'rejected') assert.match(String(result.reason?.message ?? ''), /Execution target unavailable: read_only_probe_failed/);
  }
  // One forced re-probe from the first dispatch; the other two share it (single-flight).
  assert.equal(cardHits, hitsBefore + 1, `expected a single forced re-probe, got ${cardHits - hitsBefore}`);
});

test('invoke.rejected logs a redacted summary for a generic Error', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-reject-summary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const audits: Array<{ kind: string; summary?: string }> = [];
  const host = await serveA2AGateway(
    { stateDirectory: dir, pollIntervalMs: 60_000, port: 0, remotes: {} },
    { report: false, onInvokeRejected: audit => audits.push(audit) },
  );
  t.after(() => host.close());

  // An unknown target id is echoed by `Execution target not found`, producing a generic Error.
  const secret = 'opaqueTestTarget' + '0'.repeat(24);
  const response = await fetch(`http://127.0.0.1:${host.port}/invoke`, {
    method: 'POST',
    body: JSON.stringify({ method: 'execution_target_probe', params: { targetId: secret } }),
  });
  assert.equal(response.status, 400);
  await response.json();

  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.kind, 'Error');
  assert.ok(audits[0]!.summary, 'a safe summary must be recorded');
  assert.ok(!audits[0]!.summary!.includes(secret), 'summary must redact the opaque id');
  assert.ok(audits[0]!.summary!.includes('<opaque>'), audits[0]!.summary);
});
