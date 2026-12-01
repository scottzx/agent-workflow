import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// bridge.js reads its state/capacity directories at module load, so pin them before the dynamic
// import below. Each test file runs in its own node:test worker process.
const directory = mkdtempSync(join(tmpdir(), 'acp-rca-observability-'));
process.env.ACP_STATE_DIR = directory;
process.env.ACP_CAPACITY_DIRECTORY = join(directory, 'capacity');
process.env.ACP_TIMING_LOG = '0';
// Keep identity resolution local/fast: the /health handler calls nodeIdentity() per request.
process.env.DREAMMATE_NODE_ID ??= 'node_rca_obs_test';
process.env.DREAMMATE_NODE_NAME ??= 'rca-obs-test';

const bridge = await import('../src/bridge.js');
const { createAcpServer } = await import('../src/server.js');

type Socket = { readyState: number; send: (raw: string) => void; sent: Array<Record<string, unknown>> };
function openSocket(): Socket {
  const sent: Array<Record<string, unknown>> = [];
  return {
    readyState: 1,
    send(raw: string) {
      sent.push(JSON.parse(raw) as Record<string, unknown>);
    },
    sent,
  };
}

const isIsoTimestamp = (value: unknown): boolean =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value));

test('rca lifecycle observability (/health + idle-reap → resume)', { timeout: 60_000 }, async t => {
  t.after(async () => {
    await bridge.killAllManagedAgents();
    rmSync(directory, { recursive: true, force: true });
  });

  await t.test('getLifecycleMetrics returns de-identified aggregates with a finite idleTtlMs and a shallow copy', () => {
    bridge.resetLifecycleMetricsForTest();
    const snapshot = bridge.getLifecycleMetrics();
    assert.equal(snapshot.idleReapCount, 0);
    assert.equal(snapshot.capacityEvictCount, 0);
    assert.equal(snapshot.resumeAfterReapCount, 0);
    assert.equal(snapshot.lastIdleReapAt, null);
    assert.equal(snapshot.lastResumeAfterReapAt, null);
    assert.equal(typeof snapshot.idleTtlMs, 'number');
    assert.ok(Number.isFinite(snapshot.idleTtlMs));
    // Shallow copy: mutating the snapshot must not change the daemon's internal state.
    snapshot.idleReapCount = 123;
    assert.equal(bridge.getLifecycleMetrics().idleReapCount, 0);
    // No session identity or sensitive keys leak through the aggregate payload.
    assert.equal(JSON.stringify(bridge.getLifecycleMetrics()).toLowerCase().includes('sessionid'), false);
  });

  await t.test('idle_timeout reclaim sends controlled/source metadata, bumps idleReapCount, then resume increments resumeAfterReapCount', async () => {
    bridge.resetLifecycleMetricsForTest();
    const previousTtl = process.env.ACP_IDLE_SESSION_TTL_MS;
    process.env.ACP_IDLE_SESSION_TTL_MS = '50';
    const originalClose = bridge.runtime.close;
    Reflect.set(bridge.runtime, 'close', async () => undefined);
    const socket = openSocket();
    try {
      bridge.activeSessions.set('rca-idle-1', {
        handle: { sessionKey: 'rca-idle-1' },
        activeTurn: null,
        promptQueue: [],
        ws: socket,
        origin: 'user-opened',
        lastActivityAt: Date.now() - 10_000,
      });

      const reaped = await bridge.reapIdleSessions();
      assert.deepEqual(reaped, ['rca-idle-1']);
      assert.equal(bridge.activeSessions.has('rca-idle-1'), false);

      // The client was told this was a *controlled* idle reclaim, distinguishable from a crash.
      const closed = socket.sent.find(event => event.event === 'session_closed');
      assert.deepEqual(closed, {
        event: 'session_closed',
        sessionId: 'rca-idle-1',
        reason: 'idle_timeout',
        controlled: true,
        source: 'idle_reap',
      });

      const afterReap = bridge.getLifecycleMetrics();
      assert.equal(afterReap.idleReapCount, 1);
      assert.equal(afterReap.capacityEvictCount, 0);
      assert.equal(afterReap.resumeAfterReapCount, 0);
      assert.ok(isIsoTimestamp(afterReap.lastIdleReapAt));

      // Resume after the controlled reclaim: the marker is consumed and the counter increments.
      const priorReason = bridge.recordResumeAfterReap('rca-idle-1');
      assert.equal(priorReason, 'idle_timeout');
      const afterResume = bridge.getLifecycleMetrics();
      assert.equal(afterResume.resumeAfterReapCount, 1);
      assert.ok(isIsoTimestamp(afterResume.lastResumeAfterReapAt));
      // Consuming the marker twice must not double-count.
      assert.equal(bridge.recordResumeAfterReap('rca-idle-1'), null);
      assert.equal(bridge.getLifecycleMetrics().resumeAfterReapCount, 1);
    } finally {
      Reflect.set(bridge.runtime, 'close', originalClose);
      bridge.activeSessions.delete('rca-idle-1');
      if (previousTtl === undefined) delete process.env.ACP_IDLE_SESSION_TTL_MS;
      else process.env.ACP_IDLE_SESSION_TTL_MS = previousTtl;
    }
  });

  await t.test('GET /health preserves existing fields and adds a de-identified lifecycle aggregate', async () => {
    bridge.resetLifecycleMetricsForTest();
    // Seed one real idle reclaim so at least one counter and a timestamp are non-trivial.
    const previousTtl = process.env.ACP_IDLE_SESSION_TTL_MS;
    process.env.ACP_IDLE_SESSION_TTL_MS = '50';
    const originalClose = bridge.runtime.close;
    Reflect.set(bridge.runtime, 'close', async () => undefined);
    const socket = openSocket();
    try {
      bridge.activeSessions.set('rca-health-1', {
        handle: { sessionKey: 'rca-health-1' },
        activeTurn: null,
        promptQueue: [],
        ws: socket,
        origin: 'user-opened',
        lastActivityAt: Date.now() - 10_000,
      });
      await bridge.reapIdleSessions();
    } finally {
      Reflect.set(bridge.runtime, 'close', originalClose);
      bridge.activeSessions.delete('rca-health-1');
      if (previousTtl === undefined) delete process.env.ACP_IDLE_SESSION_TTL_MS;
      else process.env.ACP_IDLE_SESSION_TTL_MS = previousTtl;
    }

    const { server, bridge: serverBridge } = createAcpServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, any>;

      // Existing fields remain backward compatible.
      assert.equal(body.status, 'ok');
      assert.equal(body.service, 'acp-service');
      assert.equal(typeof body.uptime, 'number');
      assert.equal(typeof body.busy_sessions, 'number');

      // New aggregate is present, numeric/timestamp-only, and never leaks a session id.
      assert.ok(body.lifecycle && typeof body.lifecycle === 'object');
      assert.equal(typeof body.lifecycle.idleReapCount, 'number');
      assert.ok(body.lifecycle.idleReapCount >= 1);
      assert.equal(typeof body.lifecycle.capacityEvictCount, 'number');
      assert.equal(typeof body.lifecycle.resumeAfterReapCount, 'number');
      assert.equal(typeof body.lifecycle.idleTtlMs, 'number');
      const serialized = JSON.stringify(body.lifecycle).toLowerCase();
      assert.equal(serialized.includes('sessionid'), false);
      assert.equal(JSON.stringify(body.lifecycle).includes('rca-health-1'), false);
    } finally {
      serverBridge.wss?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
