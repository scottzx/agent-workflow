import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAgentRegistry, createRuntimeStore } from '@1agents/acp-service/runtime';
import { CapacityGovernor } from '../src/capacity.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function deadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Pending bridge initialization did not cancel')), 5000);
  })]); } finally { clearTimeout(timer); }
}

test('bridge cancels pending session launches, including profile keys and late successful handles', { timeout: 40_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-capacity-'));
  const capacityDirectory = join(directory, 'capacity');
  const settings = { ACP_STATE_DIR: directory, ACP_CAPACITY_DIRECTORY: capacityDirectory,
    ACP_CAPACITY_SOFT_LIMIT: '1', ACP_CAPACITY_HARD_LIMIT: '2', ACP_CAPACITY_MEMORY_RESERVE_MB: '0',
    ACP_CAPACITY_INSTANCE_MEMORY_MB: '0.0009765625' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const bridge = await import('../src/bridge.js');
  const options = Reflect.get(bridge.runtime, 'options');
  options.sessionStore = createRuntimeStore({ stateDir: directory });
  options.agentRegistry = createAgentRegistry({ overrides: { codex: [process.execPath,
    fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))] } });
  const governor = new CapacityGovernor({ directory: capacityDirectory, softLimit: 1, hardLimit: 2,
    memoryReserveBytes: 0, estimatedInstanceBytes: 1024,
    memoryProvider: () => ({ totalBytes: 1024 ** 3, availableBytes: 1024 ** 3 }) });
  t.after(async () => {
    await bridge.killAllManagedAgents();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const queueEntries = () => existsSync(join(capacityDirectory, 'queue'))
    ? readdirSync(join(capacityDirectory, 'queue')).filter(name => name.startsWith('entry-')) : [];
  const waitForPending = async () => {
    await deadline((async () => { while (!queueEntries().length) await delay(10); })());
  };
  const peer = () => {
    const events: Array<Record<string, unknown>> = [];
    return { events, readyState: 1, send(raw: string) { events.push(JSON.parse(raw)); } };
  };

  for (const action of ['close_session', 'cancel_turn', 'close_all_sessions']) {
    await t.test(`${action} aborts the actual process FIFO and prevents a later launch`, async () => {
      const occupied = await governor.acquire({ kind: 'process', source: 'automatic', id: `occupied-${action}` });
      const ws = peer();
      const sessionId = `pending-${action}`;
      const ensure = bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId, workspacePath: directory,
        agentType: 'codex', responsePolicy: 'summary', launch: { profileId: 'separate-profile', profileRevision: 2 } });
      try {
        await waitForPending();
        await deadline(bridge.dispatchCommand(ws, { action, sessionId }));
        await deadline(ensure);
        assert.equal(queueEntries().length, 0);
        assert.equal(bridge.activeSessions.has(sessionId), false);
        assert.equal(ws.events.some(event => event.code === 'SESSION_NOT_FOUND'), false);
        await occupied.release();
        await delay(800);
        assert.equal((await governor.snapshot('process')).used, 0);
        assert.equal(ws.events.some(event => event.event === 'session_ready'), false);
      } finally { await occupied.release(); }
    });
  }

  await t.test('an interactive open refuses at once at the hard limit instead of joining the FIFO', async () => {
    // Interactive sessions draw on the reserved hard - soft headroom, so one automatic occupant is
    // not enough to refuse a person: exhaust BOTH slots before the refusal is expected.
    const occupiedAutomatic = await governor.acquire({ kind: 'process', source: 'automatic', id: 'occupied-interactive-auto' });
    const occupiedInteractive = await governor.acquire({ kind: 'process', source: 'interactive', id: 'occupied-interactive-user' });
    const ws = peer();
    try {
      await deadline(bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId: 'interactive-refused',
        workspacePath: directory, agentType: 'codex', responsePolicy: 'summary', capacityId: 'interactive-refused' }));
      const refusal = ws.events.find(event => typeof event.code === 'string' && event.code.startsWith('ACP_CAPACITY_'));
      assert.ok(refusal, 'a person opening a session must get an explicit capacity reason');
      assert.equal(refusal.terminal, true);
      assert.equal(refusal.code, 'ACP_CAPACITY_HARD_LIMIT');
      assert.match(String(refusal.message), /ACP capacity is full: 2 of 2 interactive process slots are in use\./);
      assert.match(String(refusal.message), /Archive or close an ACP session, then retry\./);
      assert.equal((refusal.data as { used?: number }).used, 2);
      assert.equal(queueEntries().length, 0, 'an interactive open must not create a queue entry');
      assert.equal(ws.events.some(event => event.event === 'session_ready'), false);
      assert.equal(bridge.activeSessions.has('interactive-refused'), false);
    } finally { await occupiedAutomatic.release(); await occupiedInteractive.release(); }
  });

  await t.test('the reserved interactive slot admits a user-opened session while automatic work waits', async () => {
    // soft = 1, hard = 2: one automatic lease fills the soft limit but leaves the reserved slot.
    const occupied = await governor.acquire({ kind: 'process', source: 'automatic', id: 'occupied-reserved-slot' });
    try {
      // Automatic (background job) work is refused the slot and waits in the FIFO instead.
      const autoWs = peer();
      await deadline(bridge.dispatchCommand(autoWs, { action: 'ensure_session', sessionId: 'auto-waits',
        workspacePath: directory, agentType: 'codex', responsePolicy: 'summary', capacityId: 'a2a-auto-waits' }));
      assert.ok(autoWs.events.some(event => event.code === 'CAPACITY_PENDING'),
        'automatic work must wait once the soft slot is taken, never tapping the reserved headroom');
      assert.equal(autoWs.events.some(event => event.event === 'session_ready'), false);
      await deadline(bridge.dispatchCommand(autoWs, { action: 'capacity_cancel', sessionId: 'auto-waits', capacityId: 'a2a-auto-waits' }));
      assert.equal(queueEntries().length, 0);

      // A person opening a session clears the interactive preflight and actually starts.
      const userWs = peer();
      await deadline(bridge.dispatchCommand(userWs, { action: 'ensure_session', sessionId: 'user-admitted',
        workspacePath: directory, agentType: 'codex', responsePolicy: 'summary', capacityId: 'user-admitted' }));
      assert.ok(userWs.events.some(event => event.event === 'session_ready'), JSON.stringify(userWs.events));
      assert.equal(userWs.events.some(event => typeof event.code === 'string' && event.code.startsWith('ACP_CAPACITY_')), false);
      assert.equal((await governor.snapshot('process')).used, 2, 'the interactive session consumes the reserved hard slot');
      await deadline(bridge.dispatchCommand(userWs, { action: 'close_session', sessionId: 'user-admitted' }));
      await delay(300);
      assert.equal((await governor.snapshot('process')).used, 1, 'closing the interactive session frees its reserved slot');
    } finally {
      bridge.activeSessions.delete('user-admitted');
      await occupied.release();
    }
  });

  await t.test('a late ensure result is closed before cancellation returns', async () => {
    const originalEnsure = bridge.runtime.ensureSession;
    const originalClose = bridge.runtime.close;
    const late = deferred<object>();
    const started = deferred<void>();
    const closed: object[] = [];
    let ensures = 0;
    Reflect.set(bridge.runtime, 'ensureSession', async () => { ensures++; started.resolve(); return late.promise; });
    Reflect.set(bridge.runtime, 'close', async ({ handle }: { handle: object }) => { closed.push(handle); });
    const ws = peer();
    const sessionId = 'late-profile-result';
    const handle = { sessionKey: `${sessionId}@updated-r2`, agent: 'codex', mode: 'persistent', cwd: directory };
    try {
      const ensure = bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId, workspacePath: directory,
        agentType: 'codex', responsePolicy: 'summary', resumeSessionId: 'old-agent',
        launch: { profileId: 'updated', profileRevision: 2, previousProfileId: 'old', previousProfileRevision: 1 } });
      await started.promise;
      const canceled = bridge.dispatchCommand(ws, { action: 'close_session', sessionId });
      late.resolve(handle);
      await deadline(Promise.all([ensure, canceled]));
      assert.deepEqual(closed, [handle]);
      assert.equal(ensures, 1);
      assert.equal(bridge.activeSessions.has(sessionId), false);
      assert.equal(ws.events.some(event => event.event === 'session_ready'), false);
    } finally {
      Reflect.set(bridge.runtime, 'ensureSession', originalEnsure);
      Reflect.set(bridge.runtime, 'close', originalClose);
    }
  });

  await t.test('cancellation of a failed profile resume cannot launch its fallback', async () => {
    const originalEnsure = bridge.runtime.ensureSession;
    const late = deferred<never>();
    const started = deferred<void>();
    let ensures = 0;
    Reflect.set(bridge.runtime, 'ensureSession', async () => { ensures++; started.resolve(); return late.promise; });
    const ws = peer();
    const sessionId = 'failed-profile-resume';
    try {
      const ensure = bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId, workspacePath: directory,
        agentType: 'codex', responsePolicy: 'summary', resumeSessionId: 'old-agent',
        launch: { profileId: 'updated', profileRevision: 2, previousProfileId: 'old', previousProfileRevision: 1 } });
      await started.promise;
      const canceled = bridge.dispatchCommand(ws, { action: 'cancel_turn', sessionId });
      late.reject(new Error('profile resume failed'));
      await deadline(Promise.all([ensure, canceled]));
      assert.equal(ensures, 1);
      assert.equal(ws.events.some(event => event.event === 'session_ready'), false);
      assert.equal(ws.events.some(event => event.code === 'SESSION_NOT_FOUND'), false);
    } finally { Reflect.set(bridge.runtime, 'ensureSession', originalEnsure); }
  });

  await t.test('a full process slot returns CAPACITY_PENDING before the handshake budget', async () => {
    const occupied = await governor.acquire({ kind: 'process', source: 'automatic', id: 'occupied-probe' });
    const ws = peer();
    const started = Date.now();
    try {
      await deadline(bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId: 'pending-capacity-id', workspacePath: directory,
        agentType: 'codex', responsePolicy: 'summary', capacityId: 'a2a-probe-1' }));
      assert.ok(Date.now() - started < 5000);
      const pending = ws.events.find(event => event.code === 'CAPACITY_PENDING');
      assert.ok(pending);
      const data = pending.data as { position?: unknown; waitedMs?: unknown };
      assert.equal(typeof data.position, 'number');
      assert.ok((data.position as number) >= 1);
      assert.equal(typeof data.waitedMs, 'number');
      assert.equal(ws.events.some(event => event.event === 'session_ready'), false);
      assert.equal(bridge.activeSessions.has('pending-capacity-id'), false);
      const names = queueEntries();
      assert.equal(names.length, 1);
      const file = join(capacityDirectory, 'queue', names[0]!);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      record.enqueuedAt = Date.now() - 61_000;
      writeFileSync(file, JSON.stringify(record));
      const again = peer();
      await deadline(bridge.dispatchCommand(again, { action: 'ensure_session', sessionId: 'pending-capacity-id-2', workspacePath: directory,
        agentType: 'codex', responsePolicy: 'summary', capacityId: 'a2a-probe-1' }));
      const waited = again.events.find(event => event.code === 'CAPACITY_PENDING');
      assert.ok(waited);
      assert.ok((waited.data as { waitedMs: number }).waitedMs >= 60_000);
      assert.equal(queueEntries().length, 1);
      await deadline(bridge.dispatchCommand(again, { action: 'capacity_cancel', sessionId: 'pending-capacity-id-2', capacityId: 'a2a-probe-1' }));
      assert.equal(queueEntries().length, 0);
      assert.equal((await governor.snapshot('process')).used, 1);
      assert.equal(bridge.activeSessions.has('pending-capacity-id'), false);
      assert.equal(bridge.activeSessions.has('pending-capacity-id-2'), false);
    } finally { await occupied.release(); }
  });

  await t.test('adopting the pre-warmed process drops the queue entry left by an earlier pending attempt', async () => {
    const originalEnsure = bridge.runtime.ensureSession;
    const originalAdopt = bridge.runtime.adoptSession;
    const occupied = await governor.acquire({ kind: 'process', source: 'automatic', id: 'occupied-for-adoption' });
    const sessionId = 'adopts-prewarm';
    const request = { action: 'ensure_session', sessionId, workspacePath: directory, agentType: 'grok-build',
      responsePolicy: 'summary', capacityId: 'a2a-adopts-prewarm' };
    try {
      const first = peer();
      await deadline(bridge.dispatchCommand(first, request));
      assert.ok(first.events.some(event => event.code === 'CAPACITY_PENDING'));
      assert.equal(queueEntries().length, 1);
      // The spare comes up without going through this test's FIFO, as a launch admitted earlier would.
      const spare = { sessionKey: 'prewarm_grok_test', agent: 'grok-build', mode: 'persistent', cwd: realpathSync(directory) };
      Reflect.set(bridge.runtime, 'ensureSession', async (input: Parameters<typeof originalEnsure>[0]) => input.agent === 'grok-build' ? spare : originalEnsure.call(bridge.runtime, input));
      Reflect.set(bridge.runtime, 'adoptSession', async () => ({ ...spare, sessionKey: sessionId }));
      await bridge.prewarmGrokSession(realpathSync(directory));
      const retry = peer();
      await deadline(bridge.dispatchCommand(retry, request));
      assert.ok(retry.events.some(event => event.event === 'session_ready'), JSON.stringify(retry.events));
      assert.equal(queueEntries().length, 0);
      await delay(700);
    } finally {
      bridge.activeSessions.delete(sessionId);
      Reflect.set(bridge.runtime, 'ensureSession', originalEnsure);
      Reflect.set(bridge.runtime, 'adoptSession', originalAdopt);
      await occupied.release();
    }
  });

  await t.test('two concurrent starts cannot adopt the same pre-warmed process', async () => {
    const originalEnsure = bridge.runtime.ensureSession;
    const originalAdopt = bridge.runtime.adoptSession;
    const spare = { sessionKey: 'prewarm_grok_race', agent: 'grok-build', mode: 'persistent', cwd: realpathSync(directory) };
    let adoptions = 0;
    Reflect.set(bridge.runtime, 'ensureSession', async (input: Parameters<typeof originalEnsure>[0]) =>
      input.agent === 'grok-build' ? { ...spare, sessionKey: input.sessionKey } : originalEnsure.call(bridge.runtime, input));
    Reflect.set(bridge.runtime, 'adoptSession', async ({ sessionKey }: { sessionKey: string }) => {
      adoptions++;
      await delay(50);
      return { ...spare, sessionKey };
    });
    const ids = ['race-a', 'race-b'];
    try {
      await bridge.prewarmGrokSession(realpathSync(directory));
      const peers = ids.map(() => peer());
      await deadline(Promise.all(ids.map((sessionId, index) => bridge.dispatchCommand(peers[index], {
        action: 'ensure_session', sessionId, workspacePath: directory, agentType: 'grok-build', responsePolicy: 'summary' }))));
      assert.equal(adoptions, 1);
      for (const events of peers.map(item => item.events)) assert.ok(events.some(event => event.event === 'session_ready'));
      await delay(700);
    } finally {
      for (const sessionId of ids) bridge.activeSessions.delete(sessionId);
      Reflect.set(bridge.runtime, 'ensureSession', originalEnsure);
      Reflect.set(bridge.runtime, 'adoptSession', originalAdopt);
    }
  });

  await t.test('grok-build starts schedule no pre-warm, so each session launches with its own env', async () => {
    const originalEnsure = bridge.runtime.ensureSession;
    const originalAdopt = bridge.runtime.adoptSession;
    const launches: Array<[string, string | undefined]> = [];
    let adoptions = 0;
    Reflect.set(bridge.runtime, 'ensureSession', async (input: Parameters<typeof originalEnsure>[0]) => {
      if (input.agent !== 'grok-build') return originalEnsure.call(bridge.runtime, input);
      launches.push([input.sessionKey, input.sessionOptions?.env?.GROK_HOME]);
      return { sessionKey: input.sessionKey, agent: 'grok-build', mode: 'persistent', cwd: realpathSync(directory) };
    });
    Reflect.set(bridge.runtime, 'adoptSession', async ({ sessionKey }: { sessionKey: string }) => {
      adoptions++;
      return { sessionKey, agent: 'grok-build', mode: 'persistent', cwd: realpathSync(directory) };
    });
    const ids = ['env-a', 'env-b'];
    try {
      for (const sessionId of ids) {
        const ws = peer();
        await deadline(bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId, workspacePath: directory,
          agentType: 'grok-build', responsePolicy: 'summary', env: { GROK_HOME: `/isolated/${sessionId}` } }));
        assert.ok(ws.events.some(event => event.event === 'session_ready'), JSON.stringify(ws.events));
        await delay(700);
      }
      assert.deepEqual(launches, ids.map(id => [id, `/isolated/${id}`]));
      assert.equal(adoptions, 0);
    } finally {
      for (const sessionId of ids) bridge.activeSessions.delete(sessionId);
      Reflect.set(bridge.runtime, 'ensureSession', originalEnsure);
      Reflect.set(bridge.runtime, 'adoptSession', originalAdopt);
    }
  });

  await t.test('close confirms the release once the agent exited and its lease is gone', async () => {
    const ws = peer();
    const sessionId = 'release-confirmation';
    await deadline(bridge.dispatchCommand(ws, { action: 'ensure_session', sessionId, workspacePath: directory,
      agentType: 'codex', responsePolicy: 'summary' }));
    assert.ok(ws.events.some(event => event.event === 'session_ready'));
    const pid = (await options.sessionStore.load(bridge.activeSessions.get(sessionId).handle.acpxRecordId))?.pid;
    assert.equal(typeof pid, 'number');
    assert.equal((await governor.snapshot('process')).used, 1);
    await deadline(bridge.dispatchCommand(ws, { action: 'close_session', sessionId }));
    assert.deepEqual(ws.events.filter(event => event.event === 'session_released'),
      [{ event: 'session_released', sessionId, processReleased: true }]);
    assert.throws(() => process.kill(pid, 0));
    assert.equal((await governor.snapshot('process')).used, 0);
  });
});
