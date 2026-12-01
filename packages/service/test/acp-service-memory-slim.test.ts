import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import type { CapacityLease, CapacityRequest } from '../src/capacity.js';
import {
  capacitySourceForOrigin,
  createCapacityLifecycle,
  resolveLaunchSource,
} from '../src/capacity-lifecycle.js';
import type { AcpProcessLaunch } from '@1agents/acp-service/runtime';

// Isolation: bridge.js reads its state/capacity directories at module load, so pin them before
// the dynamic import below. Each test file runs in its own node:test worker process.
const directory = mkdtempSync(join(tmpdir(), 'acp-memory-slim-'));
process.env.ACP_STATE_DIR = directory;
process.env.ACP_CAPACITY_DIRECTORY = join(directory, 'capacity');
process.env.ACP_CAPACITY_SOFT_LIMIT = '4';
process.env.ACP_CAPACITY_HARD_LIMIT = '8';
process.env.ACP_CAPACITY_MEMORY_RESERVE_MB = '0';
process.env.ACP_CAPACITY_INSTANCE_MEMORY_MB = '0.0009765625';
process.env.ACP_TIMING_LOG = '0';
// Keep identity resolution local/fast: the /health handler calls nodeIdentity() per request.
process.env.DREAMMATE_NODE_ID ??= 'node_memory_slim_test';
process.env.DREAMMATE_NODE_NAME ??= 'memory-slim-test';

const bridge = await import('../src/bridge.js');
const { createAcpServer } = await import('../src/server.js');
const { BoundedFifoSet, TOOLS_SEEN_LIMIT } = await import('../src/acp-connection.js');

function openSocket(): { readyState: number; send: (raw: string) => void; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  return { readyState: 1, send(raw: string) { sent.push(JSON.parse(raw) as Record<string, unknown>); }, sent };
}

const makeLaunch = (launchId: string, scope: AcpProcessLaunch['scope']): AcpProcessLaunch => ({
  launchId, scope, command: 'test-agent', args: [], cwd: process.cwd(),
});

test('acp-service memory / idle regression suite', { timeout: 60_000 }, async t => {
  t.after(async () => {
    await bridge.killAllManagedAgents();
    rmSync(directory, { recursive: true, force: true });
  });

  await t.test('a running background task past its protection window stops blocking idle reclamation', async () => {
    const previousProtect = process.env.ACP_BG_TASK_MAX_PROTECT_MS;
    const previousTtl = process.env.ACP_IDLE_SESSION_TTL_MS;
    process.env.ACP_BG_TASK_MAX_PROTECT_MS = '1000';
    process.env.ACP_IDLE_SESSION_TTL_MS = '50';
    const originalClose = bridge.runtime.close;
    Reflect.set(bridge.runtime, 'close', async () => undefined);
    try {
      const stale = Date.now() - 5_000;
      const socket = openSocket();
      // A fresh running task (no updatedAt -> treated as just-started) still protects the session.
      bridge.activeSessions.set('bg-fresh', {
        handle: { sessionKey: 'bg-fresh' }, activeTurn: null, promptQueue: [], ws: socket, lastActivityAt: stale,
      });
      bridge.sessionBackgroundTasks.set('bg-fresh', [{ id: 'fresh', status: 'running' }]);
      // A running task whose updatedAt is older than ACP_BG_TASK_MAX_PROTECT_MS is stale and reclaimable.
      bridge.activeSessions.set('bg-stale', {
        handle: { sessionKey: 'bg-stale' }, activeTurn: null, promptQueue: [], ws: socket, lastActivityAt: stale,
      });
      bridge.sessionBackgroundTasks.set('bg-stale', [{ id: 'stale', status: 'running', updatedAt: Date.now() - 5_000 }]);

      const reaped = await bridge.reapIdleSessions();
      assert.deepEqual(reaped, ['bg-stale']);
      assert.equal(bridge.activeSessions.has('bg-fresh'), true, 'a fresh running task must still block reclamation');
      assert.equal(bridge.activeSessions.has('bg-stale'), false, 'a stale running task must not block reclamation');
    } finally {
      Reflect.set(bridge.runtime, 'close', originalClose);
      for (const id of ['bg-fresh', 'bg-stale']) {
        bridge.activeSessions.delete(id);
        bridge.sessionBackgroundTasks.delete(id);
      }
      if (previousProtect === undefined) delete process.env.ACP_BG_TASK_MAX_PROTECT_MS;
      else process.env.ACP_BG_TASK_MAX_PROTECT_MS = previousProtect;
      if (previousTtl === undefined) delete process.env.ACP_IDLE_SESSION_TTL_MS;
      else process.env.ACP_IDLE_SESSION_TTL_MS = previousTtl;
    }
  });

  await t.test('toolsSeen is a bounded FIFO set capped at 4096 entries', () => {
    assert.equal(TOOLS_SEEN_LIMIT, 4096);
    const seen = new BoundedFifoSet<string>();
    for (let index = 0; index < TOOLS_SEEN_LIMIT + 10; index += 1) seen.add(`key-${index}`);
    assert.equal(seen.size, TOOLS_SEEN_LIMIT);
    // The ten oldest keys were evicted; the newest survive.
    assert.equal(seen.has('key-0'), false);
    assert.equal(seen.has('key-9'), false);
    assert.equal(seen.has('key-10'), true);
    assert.equal(seen.has(`key-${TOOLS_SEEN_LIMIT + 9}`), true);
  });

  await t.test('ACP_BG_TASK_MAX_PROTECT_MS fails closed to the 15 minute default', () => {
    const defaultValue = 15 * 60 * 1000;
    // Unset, blank, whitespace, negatives, NaN, non-finite and non-numeric all fall back to default.
    for (const raw of [undefined, '', '   ', '\t', '-1', '-60000', 'NaN', 'Infinity', '-Infinity', 'not-a-number']) {
      assert.equal(bridge.bgTaskMaxProtectMs(raw), defaultValue, `raw=${JSON.stringify(raw)} must not disable protection`);
    }
    // Only the exact string '0' disables the window; a valid positive value is honoured.
    assert.equal(bridge.bgTaskMaxProtectMs('0'), 0);
    assert.equal(bridge.bgTaskMaxProtectMs('1000'), 1000);
    assert.equal(bridge.bgTaskMaxProtectMs('900000'), 900000);
  });

  await t.test('workerExecArgv caps heap with defaults, override, 0-disable and invalid fallback', async () => {
    // Dynamic import avoids a static cross-package specifier that would violate this package's rootDir
    // during tsc, while still exercising the real implementation under tsx at runtime.
    const serviceProcessUrl = new URL('../../dsh-plugin/src/service-process.ts', import.meta.url).href;
    const { workerExecArgv } = await import(serviceProcessUrl) as { workerExecArgv: (env?: NodeJS.ProcessEnv) => string[] };
    // Default: 512 MB old space, 8 MB semi space.
    assert.deepEqual(workerExecArgv({}), ['--max-old-space-size=512', '--max-semi-space-size=8']);
    // Explicit override.
    assert.deepEqual(workerExecArgv({ ACP_WORKER_MAX_OLD_SPACE_MB: '1024', ACP_WORKER_MAX_SEMI_SPACE_MB: '16' }),
      ['--max-old-space-size=1024', '--max-semi-space-size=16']);
    // '0' disables exactly that one flag.
    assert.deepEqual(workerExecArgv({ ACP_WORKER_MAX_OLD_SPACE_MB: '0' }), ['--max-semi-space-size=8']);
    assert.deepEqual(workerExecArgv({ ACP_WORKER_MAX_SEMI_SPACE_MB: '0' }), ['--max-old-space-size=512']);
    // An invalid value warns and falls back to the default instead of throwing (a typo must not
    // stop the managed service from starting).
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      assert.deepEqual(workerExecArgv({ ACP_WORKER_MAX_OLD_SPACE_MB: 'not-a-number' }),
        ['--max-old-space-size=512', '--max-semi-space-size=8']);
      assert.deepEqual(workerExecArgv({ ACP_WORKER_MAX_SEMI_SPACE_MB: '-4' }),
        ['--max-old-space-size=512', '--max-semi-space-size=8']);
      assert.ok(warnings.some(line => line.includes('max-old-space-size')), 'invalid value must warn');
    } finally {
      console.warn = originalWarn;
    }
  });

  await t.test('delete_session retires the MCP server list and settles pending interactions for the session', async () => {
    const originalDelete = bridge.runtime.deleteSession;
    Reflect.set(bridge.runtime, 'deleteSession', async () => undefined);
    const timers: NodeJS.Timeout[] = [];
    let settledPermission: unknown;
    let settledQuestion: unknown;
    let settledExitPlan: unknown;
    try {
      const socket = openSocket();
      bridge.activeSessions.set('del-sess', {
        handle: { sessionKey: 'del-sess', backendSessionId: 'be-del-sess' }, activeTurn: null, promptQueue: [], ws: socket, lastActivityAt: Date.now(),
      });
      bridge.sessionMcpServers.set('del-sess', [{ name: 'demo', command: 'demo-mcp' }]);
      const permTimer = setTimeout(() => { throw new Error('settled permission timer must be cleared'); }, 60_000);
      const askTimer = setTimeout(() => { throw new Error('settled question timer must be cleared'); }, 60_000);
      const exitTimer = setTimeout(() => { throw new Error('settled exit-plan timer must be cleared'); }, 60_000);
      timers.push(permTimer, askTimer, exitTimer);
      bridge.pendingPermissions.set('perm-del', { sessionId: 'del-sess', timer: permTimer, resolve: (value: unknown) => { settledPermission = value; } });
      bridge.pendingAskUserQuestions.set('ask-del', { sessionId: 'del-sess', timer: askTimer, resolve: (value: unknown) => { settledQuestion = value; } });
      bridge.pendingExitPlanModes.set('exit-del', { sessionId: 'del-sess', timer: exitTimer, resolve: (value: unknown) => { settledExitPlan = value; } });

      await bridge.dispatchCommand(socket, { action: 'delete_session', sessionId: 'del-sess', requestId: 'req-del' });

      assert.equal(bridge.activeSessions.has('del-sess'), false);
      assert.equal(bridge.sessionMcpServers.has('del-sess'), false, 'delete_session must clear sessionMcpServers');
      assert.equal(bridge.pendingPermissions.has('perm-del'), false, 'delete_session must clear pending interactions');
      assert.equal(bridge.pendingAskUserQuestions.has('ask-del'), false);
      assert.equal(bridge.pendingExitPlanModes.has('exit-del'), false);
      // Every pending promise is settled with the same cancel outcome its abort path uses.
      assert.deepEqual(settledPermission, { outcome: 'cancel' }, 'pending permission must be resolved, not dropped');
      assert.deepEqual(settledQuestion, { outcome: 'cancelled' }, 'pending question must be resolved, not dropped');
      assert.deepEqual(settledExitPlan, { outcome: 'abandoned' }, 'pending exit-plan must be resolved, not dropped');
      assert.ok(socket.sent.some(event => event.type === 'session_deleted' && event.sessionId === 'del-sess'));
    } finally {
      for (const timer of timers) clearTimeout(timer);
      Reflect.set(bridge.runtime, 'deleteSession', originalDelete);
      bridge.activeSessions.delete('del-sess');
      bridge.sessionMcpServers.delete('del-sess');
      bridge.pendingPermissions.delete('perm-del');
      bridge.pendingAskUserQuestions.delete('ask-del');
      bridge.pendingExitPlanModes.delete('exit-del');
    }
  });

  await t.test('user-opened launches request interactive capacity while prewarm/job stay automatic', async () => {
    const requests: CapacityRequest[] = [];
    const governor = {
      async acquire(request: CapacityRequest): Promise<CapacityLease> {
        requests.push(request);
        return { async recheck() {}, async spawned() {}, async release() {} };
      },
    };
    // resolveLaunchSource is the per-launch classifier; the capacityId path derives the same
    // interactive-vs-automatic decision from a session origin via capacitySourceForOrigin.
    const lifecycle = createCapacityLifecycle(governor, resolveLaunchSource);
    await lifecycle.onBeforeSpawn!(makeLaunch('user', { kind: 'runtime-session', sessionKey: 'session-user-1' }));
    await lifecycle.onBeforeSpawn!(makeLaunch('prewarm', { kind: 'runtime-session', sessionKey: 'prewarm_grok_1' }));
    await lifecycle.onBeforeSpawn!(makeLaunch('probe', { kind: 'runtime-probe', agent: 'codex' }));
    assert.equal(requests[0].source, 'interactive', 'a user-opened session must use the interactive reservation');
    assert.equal(requests[1].source, 'automatic', 'a prewarm must stay automatic');
    assert.equal(requests[2].source, 'automatic', 'a probe has no interactive reservation');
    // The bridge tryAdmit path maps session origin with the same helper.
    assert.equal(capacitySourceForOrigin('user-opened'), 'interactive');
    assert.equal(capacitySourceForOrigin('job'), 'automatic');
    assert.equal(capacitySourceForOrigin('prewarm'), 'automatic');
  });

  await t.test('GET /health reports de-identified busy_sessions and busyReasons counts', async () => {
    bridge.activeSessions.clear();
    bridge.sessionBackgroundTasks.clear();
    bridge.pendingAskUserQuestions.clear();
    bridge.pendingPermissions.clear();
    bridge.pendingExitPlanModes.clear();

    const socket = openSocket();
    bridge.activeSessions.set('h-turn', { handle: { sessionKey: 'h-turn' }, activeTurn: { hostTurnId: 't' }, promptQueue: [], ws: socket, lastActivityAt: Date.now() });
    bridge.activeSessions.set('h-queue', { handle: { sessionKey: 'h-queue' }, activeTurn: null, promptQueue: [{ id: 'q' }], ws: socket, lastActivityAt: Date.now() });
    bridge.activeSessions.set('h-interaction', { handle: { sessionKey: 'h-interaction' }, activeTurn: null, promptQueue: [], ws: socket, lastActivityAt: Date.now() });
    bridge.pendingAskUserQuestions.set('ask-1', { sessionId: 'h-interaction' });
    bridge.activeSessions.set('h-bg', { handle: { sessionKey: 'h-bg' }, activeTurn: null, promptQueue: [], ws: socket, lastActivityAt: Date.now() });
    bridge.sessionBackgroundTasks.set('h-bg', [{ id: 'bg', status: 'running' }]);

    const { server, bridge: serverBridge } = createAcpServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      assert.equal(response.status, 200);
      const body = await response.json() as { busy_sessions: number; busyReasons: Record<string, number> };
      assert.equal(body.busy_sessions, 4);
      assert.equal(body.busyReasons.activeTurn, 1);
      assert.equal(body.busyReasons.promptQueue, 1);
      assert.equal(body.busyReasons.pendingInteraction, 1);
      assert.equal(body.busyReasons.runningBackgroundTask, 1);
      // `initializing` is part of the same accounting so busy_sessions matches isSessionBusy().
      assert.equal(body.busyReasons.initializing, 0);
      // De-identified: no session id leaks through the payload.
      assert.equal(JSON.stringify(body).includes('h-turn'), false);
    } finally {
      serverBridge.wss?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      for (const id of ['h-turn', 'h-queue', 'h-interaction', 'h-bg']) {
        bridge.activeSessions.delete(id);
        bridge.sessionBackgroundTasks.delete(id);
      }
      bridge.pendingAskUserQuestions.delete('ask-1');
    }
  });
});
