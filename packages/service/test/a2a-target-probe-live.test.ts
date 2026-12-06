import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';

function listen(server: Server): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP address'));
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>(done => server.close(() => done())),
      });
    });
  });
}

test('execution_target_probe fetches live agent card instead of eternal in-memory client cache and recovers immediately', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-live-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hostAlive = true;
  let cardHits = 0;
  let baseUrl = '';
  const host = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/.well-known/agent-card.json' && req.method === 'GET') {
      cardHits += 1;
      if (!hostAlive) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'Mock A2A Host',
        description: 'test',
        url: `${baseUrl}/a2a`,
        version: '1.0.0',
        protocolVersion: '1.0',
        capabilities: {},
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        supportedInterfaces: [{ url: `${baseUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      }));
      return;
    }
    if (!hostAlive) {
      res.writeHead(405);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const bound = await listen(host);
  baseUrl = bound.url;
  t.after(() => bound.close());

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    pollIntervalMs: 60_000,
    remotes: {
      local: { url: baseUrl, token: 'test-token' },
    },
  });
  t.after(() => gateway.close());

  // 1) Initial probe succeeds and populates the target health as reachable/ready.
  const hitsBeforeFirst = cardHits;
  const first = await gateway.invoke('execution_target_probe', { targetId: 'legacy:local' }) as any;
  assert.equal(first.health.connectionStatus, 'reachable');
  assert.equal(first.health.targetStatus, 'ready');
  assert.ok(cardHits > hitsBeforeFirst, 'explicit execution_target_probe must hit agent-card endpoint');

  // Prime the internal @a2a-js/sdk Client cache under the exact endpoint key used by dispatch
  // (which keeps `this.agentCard` in memory forever).
  await (gateway as any).client('local', `${baseUrl}/`);
  const hitsAfterClientPrime = cardHits;

  // 2) Host plugin unloads: /.well-known/agent-card.json now returns 404 and POST /a2a returns 405.
  hostAlive = false;
  const second = await gateway.invoke('execution_target_probe', { targetId: 'legacy:local' }) as any;
  assert.equal(cardHits, hitsAfterClientPrime + 1, 'probe must issue a real HTTP agent-card request');
  assert.equal(second.health.connectionStatus, 'unreachable');
  assert.equal(second.health.targetStatus, 'unavailable');
  assert.equal(second.health.reasonCode, 'read_only_probe_failed');

  // 3) Dispatch fails closed BEFORE ledger.prepare (zero orphan attempts).
  await assert.rejects(
    () => gateway.invoke('execution_submit', {
      originSessionId: 'origin-live-probe',
      targetId: 'legacy:local',
      input: { prompt: 'hello', cwd: dir },
    }),
    /Execution target unavailable: read_only_probe_failed/,
  );
  const list = await gateway.invoke('execution_list', {
    originSessionId: 'origin-live-probe',
    limit: 20,
    offset: 0,
  }) as { jobs: unknown[] };
  assert.equal(list.jobs.length, 0, 'failed health gate must leave zero orphan jobs');

  // 4) Host recovers: explicit execution_target_probe must immediately see ready without waiting out TTL.
  hostAlive = true;
  const recovered = await gateway.invoke('execution_target_probe', { targetId: 'legacy:local' }) as any;
  assert.equal(recovered.health.connectionStatus, 'reachable');
  assert.equal(recovered.health.targetStatus, 'ready');
  assert.equal(recovered.health.failureCount, 0);
});

test('ambiguous 405 dispatch invalidates cached client and triggers live re-probe to block subsequent submits', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-405-reprobe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hostAlive = true;
  let baseUrl = '';
  const host = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/.well-known/agent-card.json' && req.method === 'GET') {
      if (!hostAlive) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'Mock A2A Host',
        description: 'test',
        url: `${baseUrl}/a2a`,
        version: '1.0.0',
        protocolVersion: '1.0',
        capabilities: {},
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
        supportedInterfaces: [{ url: `${baseUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      }));
      return;
    }
    res.writeHead(405);
    res.end();
  });
  const bound = await listen(host);
  baseUrl = bound.url;
  t.after(() => bound.close());

  const gateway = new RemoteAgentGateway({
    stateDirectory: dir,
    pollIntervalMs: 60_000,
    remotes: {
      local: { url: baseUrl, token: 'test-token' },
    },
  });
  t.after(() => gateway.close());

  // Target is initially healthy and Client is primed under the exact dispatch endpoint key.
  const first = await gateway.invoke('execution_target_probe', { targetId: 'legacy:local' }) as any;
  assert.equal(first.health.targetStatus, 'ready');
  await (gateway as any).client('local', `${baseUrl}/`);

  // Host stops serving A2A while health TTL (60s) has not yet expired.
  hostAlive = false;
  const failedDispatch = await gateway.invoke('execution_submit', {
    originSessionId: 'origin-405',
    targetId: 'legacy:local',
    input: { prompt: 'hello', cwd: dir },
  }) as { error?: string };
  assert.match(String(failedDispatch.error ?? ''), /405/);

  // Wait briefly for the background forced re-probe triggered by the ambiguous transport failure.
  let healthStatus = 'ready';
  for (let i = 0; i < 40; i += 1) {
    const view = await gateway.invoke('execution_target_get', { targetId: 'legacy:local' }) as any;
    healthStatus = view.health?.targetStatus;
    if (healthStatus === 'unavailable') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(healthStatus, 'unavailable', 'ambiguous 405 dispatch must flip target health to unavailable via live re-probe');

  // Next dispatch is blocked pre-prepare without creating another unknown job.
  await assert.rejects(
    () => gateway.invoke('execution_submit', {
      originSessionId: 'origin-405',
      targetId: 'legacy:local',
      input: { prompt: 'second', cwd: dir },
    }),
    /Execution target unavailable: read_only_probe_failed/,
  );
});
