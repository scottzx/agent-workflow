/**
 * A2A automatic session close: convergence instead of a close retry storm.
 *
 * A stuck context used to print one SESSION_BUSY line and add one close failure every reconcile
 * round (3s in production), forever: the reconcile scheduled one close per terminal job, the close
 * was judged against the WHOLE context, and a single live job (INPUT_REQUIRED) made every attempt
 * fail. The close is a CONTEXT-wide decision, so the gate, the retry and the warning all became
 * context-wide too.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { testCapacity } from './capacity-fixture.js';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import * as sessionLifecycle from '../src/a2a/session-lifecycle.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

class CloseBackend implements A2ABackend {
  readonly runs: Array<{ target: A2ATarget; prompt: string; signal: AbortSignal; finish: (result: A2ARunResult) => void }> = [];
  readonly closes: A2ATarget[] = [];
  /** When set, every host close fails, so the gateway sees a real close failure. */
  failClose = false;
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `session-${Math.random()}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, signal: options.signal, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
  async close(target: A2ATarget) {
    this.closes.push(target);
    if (this.failClose) throw new Error('the host refused the close');
    return { processReleased: true as const, acp: false };
  }
  async status(): Promise<{ attached: boolean; activeTurn: boolean }> {
    return { attached: true, activeTurn: false };
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections(); await done;
}
async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const result = await operation(); if (predicate(result)) return result;
    if (Date.now() > deadline) throw new Error('Test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function fixture<T extends A2ABackend = CloseBackend>(t: TestContext, backend: T = new CloseBackend() as unknown as T) {
  const root = await mkdtemp(join(tmpdir(), 'a2a-close-convergence-'));
  const capacity = testCapacity(root);
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(server);
  host = await createA2AServer({ backend, capacity, publicUrl: url, stateDirectory: join(root, 'host'), token: 'host-token', defaultAgentPreset: 'coding' });
  const config = { stateDirectory: join(root, 'client'), port: 0, remotes: { wsl: { url, token: 'host-token' } }, pollIntervalMs: 50, capacityDirectory: capacity.directory };
  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => {
    for (const gateway of gateways) await gateway.close();
    await host.close(); await stop(server); await rm(root, { recursive: true, force: true });
  });
  return { root, backend, config, server, gateway: (input: ConstructorParameters<typeof RemoteAgentGateway>[0] = config) => {
    const gateway = new RemoteAgentGateway(input); gateways.add(gateway); return gateway;
  } };
}
const spawn = { remote: 'wsl', originSessionId: 'parent-a', cwd: '/home/scott/project', prompt: 'read pwd', agentPreset: 'coding' };

test('a one-shot close waits for every job of the context to be terminal', () => {
  const oneShot = sessionLifecycle.normalizeLifecycle({ mode: 'one-shot' });
  assert.equal(sessionLifecycle.contextAllowsClose(['TASK_STATE_COMPLETED']), true);
  assert.equal(sessionLifecycle.contextAllowsClose(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED']), true);
  assert.equal(sessionLifecycle.contextAllowsClose(['TASK_STATE_COMPLETED', 'TASK_STATE_REJECTED']), true);
  // One live job keeps the whole context open.
  assert.equal(sessionLifecycle.contextAllowsClose(['TASK_STATE_COMPLETED', 'TASK_STATE_INPUT_REQUIRED']), false);
  assert.equal(sessionLifecycle.contextAllowsClose(['TASK_STATE_WORKING']), false);
  assert.equal(sessionLifecycle.contextAllowsClose([]), false);
  assert.equal(sessionLifecycle.oneShotShouldClose(oneShot, 'TASK_STATE_COMPLETED', true, ['TASK_STATE_COMPLETED']), true);
  assert.equal(sessionLifecycle.oneShotShouldClose(oneShot, 'TASK_STATE_COMPLETED', true, ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED']), true);
  assert.equal(sessionLifecycle.oneShotShouldClose(oneShot, 'TASK_STATE_COMPLETED', true, ['TASK_STATE_COMPLETED', 'TASK_STATE_INPUT_REQUIRED']), false);
});

test('a context with one live job never closes, never counts a close failure and never repeats the busy warning', { timeout: 40_000 }, async t => {
  const backend = new CloseBackend();
  const f = await fixture(t, backend);
  const gateway = f.gateway();
  t.after(() => gateway.close());
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  const locate = { remote: 'wsl', originSessionId: 'parent-stuck-context' };
  const read = (taskId: string) => gateway.invoke('remote_agent_get', { ...locate, taskId }) as Promise<Record<string, unknown>>;

  const first = await gateway.invoke('remote_agent_spawn', { ...spawn, ...locate, agentPreset: 'oneagents-acp-codex', lifecycle: { mode: 'one-shot' } }) as Record<string, unknown>;
  await until(async () => backend.runs.length, value => value === 1);
  // A follow-up lands in the SAME context: it still needs the session while it waits for the user.
  const follow = await gateway.invoke('remote_agent_message', { ...locate, taskId: first.taskId, prompt: 'again' }) as Record<string, unknown>;
  await until(async () => backend.runs.length, value => value === 2);
  assert.equal(follow.contextId, first.contextId);
  backend.runs[1]!.finish({ outcome: 'input-required', text: 'need a path' });
  await until(() => read(String(follow.taskId)), value => value.state === 'TASK_STATE_INPUT_REQUIRED');
  backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => read(String(first.taskId)), value => value.state === 'TASK_STATE_COMPLETED');

  // Many reconcile rounds with a live job in the context: no close, no failure, no repeated warning.
  await pause(800);
  assert.equal(backend.closes.length, 0);
  assert.equal(gateway.lifecycleReport().closeFailures, 0);
  assert.equal(warnings.filter(line => line.includes('SESSION_BUSY')).length, 0);

  // The live job ends: every job of the context is terminal now, so the context closes exactly once.
  await gateway.invoke('remote_agent_cancel', { ...locate, taskId: follow.taskId });
  await until(() => read(String(follow.taskId)), value => value.state === 'TASK_STATE_CANCELED');
  await until(async () => backend.closes.length, value => value === 1);
  await pause(400);
  assert.equal(backend.closes.length, 1);
  assert.equal(gateway.lifecycleReport().closeFailures, 0);
});

test('a busy automatic close is deferred, not counted as a failure, and warns once per minute', { timeout: 40_000 }, async t => {
  const backend = new CloseBackend();
  const f = await fixture(t, backend);
  const gateway = f.gateway();
  t.after(() => gateway.close());
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  const locate = { remote: 'wsl', originSessionId: 'parent-busy-defer' };
  const read = (taskId: string) => gateway.invoke('remote_agent_get', { ...locate, taskId }) as Promise<Record<string, unknown>>;

  const first = await gateway.invoke('remote_agent_spawn', { ...spawn, ...locate, agentPreset: 'oneagents-acp-codex', lifecycle: { mode: 'one-shot' } }) as Record<string, unknown>;
  await until(async () => backend.runs.length, value => value === 1);
  const follow = await gateway.invoke('remote_agent_message', { ...locate, taskId: first.taskId, prompt: 'again' }) as Record<string, unknown>;
  await until(async () => backend.runs.length, value => value === 2);
  backend.runs[1]!.finish({ outcome: 'input-required', text: 'need a path' });
  await until(() => read(String(follow.taskId)), value => value.state === 'TASK_STATE_INPUT_REQUIRED');
  backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => read(String(first.taskId)), value => value.state === 'TASK_STATE_COMPLETED');

  // The automatic close of a context that still has a live job: two rounds, one warning.
  const internals = gateway as unknown as {
    job(params: { remote: string; originSessionId: string; taskId: string }): { originSessionId: string; remote: string; contextId: string; taskId: string; sessionId?: string };
    finishClose(job: { originSessionId: string; remote: string; contextId: string; taskId: string; sessionId?: string }): Promise<void>;
    contextCloseDue(job: { originSessionId: string; remote: string; contextId: string; taskId: string; sessionId?: string }, reason: string): boolean;
  };
  const job = internals.job({ remote: 'wsl', originSessionId: locate.originSessionId, taskId: String(first.taskId) });
  await internals.finishClose(job);
  await internals.finishClose(job);

  assert.equal(gateway.lifecycleReport().closeFailures, 0);
  assert.equal(gateway.lifecycleReport().busyCloseDefers, 2);
  // One line for the context, not one per attempt.
  assert.equal(warnings.filter(line => line.includes('SESSION_BUSY')).length, 1);
  // The backoff holds the next attempt instead of retrying on the next reconcile round.
  assert.equal(internals.contextCloseDue(job, 'one-shot'), false);
  assert.equal(backend.closes.length, 0);
});

test('a failing close backs off instead of retrying and counting on every reconcile round', { timeout: 40_000 }, async t => {
  const backend = new CloseBackend();
  backend.failClose = true;
  const f = await fixture(t, backend);
  const gateway = f.gateway();
  t.after(() => gateway.close());
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
  const locate = { remote: 'wsl', originSessionId: 'parent-failing-close' };

  const first = await gateway.invoke('remote_agent_spawn', { ...spawn, ...locate, agentPreset: 'oneagents-acp-codex', lifecycle: { mode: 'one-shot' } }) as Record<string, unknown>;
  await until(async () => backend.runs.length, value => value === 1);
  backend.runs[0]!.finish({ outcome: 'completed', text: 'done' });
  await until(async () => backend.closes.length, value => value === 1);

  // The failure is real, so it is counted once and warned once. The retry waits for its backoff.
  await pause(800);
  assert.equal(backend.closes.length, 1);
  assert.equal(gateway.lifecycleReport().closeFailures, 1);
  assert.equal(warnings.filter(line => line.includes('REMOTE_UNAVAILABLE')).length, 1);
});
