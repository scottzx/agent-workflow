/**
 * a2a-gateway reconcile resilience: the 1.1.29 outage was a background main loop that silently stood still.
 *
 * One unsettled `reconcile()` phase pinned `this.reconciling`, so single-step completion notices — which were
 * only ever enqueued by `reconcile()` — stayed stranded in `state.notices` forever, while `/health` kept saying
 * `status: "ok"`. These cases drive the real gateway over real HTTP and assert the three defences added here:
 *
 *   1. `update()` enqueues a terminal notice for a bound owner immediately, not via the main loop;
 *   2. every reconcile phase is isolated, timed out and logged, so a throw or a never-settling Promise cannot
 *      abort the round or pin `this.reconciling`, and the notification/delivery phases still run;
 *   3. `/health` exposes a compact reconcile watchdog and degrades instead of lying.
 *
 * S10 extends the same defence one level down. A single job's remote pull could hang forever while the phase that
 * awaited it was abandoned every round: the cached promise in `this.refreshing` (and a `createFromUrl` that never
 * resolved) survived, so every later round re-awaited the same zombie, and `/health` still said `ok` because each
 * round "completed". The cases below drive that over real HTTP through a fault-injecting proxy, and require:
 *
 *   4. a hung pull is aborted at `refreshTimeoutMs`, releasing both `this.refreshing` and `this.clients`;
 *   5. one hung pull cannot starve a sibling job of the same round;
 *   6. three consecutive phase timeouts degrade `/health` (200 + `status: "degraded"`) and then reset.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createA2AServer } from '../src/a2a/server.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import {
  buildGatewayServiceManifest, RemoteAgentGateway, serveA2AGateway, type A2AGatewayConfig,
} from '../src/a2a/gateway.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

async function until<T>(operation: () => Promise<T> | T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('Test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Completes real work only when the test calls {@link finish}, so a task can enter a terminal state on demand. */
class DeferredBackend implements A2ABackend {
  readonly started: Promise<void>;
  private resolveStarted!: () => void;
  private finishRun?: (result: A2ARunResult) => void;

  constructor() {
    this.started = new Promise<void>(resolve => { this.resolveStarted = resolve; });
  }

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? 'backend-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }

  run(_target: A2ATarget, _prompt: string): Promise<A2ARunResult> {
    this.resolveStarted();
    return new Promise<A2ARunResult>(resolve => { this.finishRun = resolve; });
  }

  finish(result: A2ARunResult): void {
    assert.ok(this.finishRun, 'the backend run must have started before it can finish');
    this.finishRun!(result);
  }

  async close() { return { processReleased: true as const, acp: false }; }
  async status() { return { attached: true, activeTurn: false }; }
}

/**
 * Several tasks may be in flight at once, and each one is finished on demand by the prompt that started it.
 * This is what lets one round's `refreshJobs` hold a hung pull while its sibling has already completed remotely.
 */
class MultiRunBackend extends DeferredBackend {
  private readonly runs = new Map<string, (result: A2ARunResult) => void>();

  override run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    return new Promise<A2ARunResult>(resolve => { this.runs.set(prompt, resolve); });
  }

  /** Prompts whose `run()` has started and not been finished yet. */
  get prompts(): string[] { return [...this.runs.keys()]; }

  finishPrompt(match: string, result: A2ARunResult): void {
    for (const [prompt, finish] of this.runs) {
      if (!prompt.includes(match)) continue;
      this.runs.delete(prompt);
      finish(result);
      return;
    }
    assert.fail(`no backend run has started for a prompt matching "${match}"`);
  }
}

/**
 * A real HTTP proxy in front of the execution host, with just enough faults to reproduce the production zombie:
 *
 *   - `hangTaskIds`: hold that task's `tasks/get` response open forever (the hung remote pull);
 *   - `hangCards`:    hold the next N agent-card fetches (a `createFromUrl` that never resolves).
 *
 * Everything else — including the card the gateway resolves to build its client — is forwarded untouched, so the
 * gateway really speaks HTTP end to end and the advertised JSONRPC endpoint also points back at this proxy.
 */
async function faultyProxy(target: () => string) {
  const faults = { hangTaskIds: new Set<string>(), hangCards: 0 };
  const held: ServerResponse[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? '/';
    if (path.startsWith('/.well-known/agent-card.json') && faults.hangCards > 0) { faults.hangCards -= 1; held.push(res); return; }
    if (req.method === 'POST' && body.length) {
      const call = JSON.parse(body.toString('utf8')) as { method?: string; params?: { id?: string } };
      // v1.0 spells it `GetTask`; the v0.3 compat layer spells it `tasks/get`. Both are the same task read.
      const taskRead = call.method === 'GetTask' || call.method === 'tasks/get';
      if (taskRead && call.params?.id && faults.hangTaskIds.has(call.params.id)) { held.push(res); return; }
    }
    // Forward the request headers verbatim (minus the hop-by-hop ones): the A2A transport negotiates its
    // protocol version through them, and a proxy that dropped one would silently look like a v0.3 caller.
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value !== 'string') continue;
      if (['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade'].includes(name)) continue;
      headers[name] = value;
    }
    const init: RequestInit = { method: req.method ?? 'GET', headers };
    if (body.length) init.body = body;
    try {
      const upstream = await fetch(`${target()}${path}`, init);
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  });
  const url = `http://127.0.0.1:${await listen(server)}`;
  return { url, faults, server, held };
}

/**
 * A real A2A execution host plus a real DSH session-host sink. The sink records every admitted delivery by its
 * stable `rpcId` (the notice message id), which is what proves a completion actually reached the bound session.
 *
 * With `faults: true` the gateway reaches the execution host through {@link faultyProxy}, whose card advertises the
 * proxied origin, so both the transport handshake and every JSONRPC call really cross it.
 */
async function fixture(t: TestContext, options: { backend?: DeferredBackend; faults?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-reconcile-'));
  const received: Array<{ rpcId: string; text: string; summary?: string }> = [];
  const sink = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw) as { rpcId?: string; payload?: { args?: { request?: { text?: string; summary?: string } } } };
    received.push({ rpcId: String(request.rpcId ?? ''), text: request.payload?.args?.request?.text ?? '',
      ...(request.payload?.args?.request?.summary !== undefined ? { summary: request.payload.args.request.summary } : {}) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: { accepted: true } } }));
  });
  const sinkPort = await listen(sink);

  const backend = options.backend ?? new DeferredBackend();
  const capacity = testCapacity(root);
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  let executionUrl = '';
  const proxy = options.faults ? await faultyProxy(() => executionUrl) : undefined;
  const execution = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  executionUrl = `http://127.0.0.1:${await listen(execution)}`;
  host = await createA2AServer({ backend, capacity, publicUrl: proxy?.url ?? executionUrl, stateDirectory: join(root, 'host'), token: 'execution-secret', defaultAgentPreset: 'coding' });
  const remoteUrl = proxy?.url ?? executionUrl;

  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json',
    remotes: { wsl: { url: remoteUrl, token: 'execution-secret' } },
    sessionHosts: { 'dsh-local': sessionHostSchema.parse({ kind: 'dsh', url: `http://127.0.0.1:${sinkPort}`,
      headers: { Authorization: 'Bearer session-host-secret' } }) },
    pollIntervalMs: 60_000,
    capacityDirectory: capacity.directory,
  };
  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => {
    for (const gateway of gateways) await gateway.close();
    await host.close();
    if (proxy) await stop(proxy.server);
    await stop(execution);
    await stop(sink);
    await rm(root, { recursive: true, force: true });
  });
  return { root, backend, received, config, gateways, proxy, remoteUrl };
}

function seedExecutionNotice(gateway: RemoteAgentGateway, originSessionId: string, messageId: string): void {
  (gateway as any).state.executionNotices.push({
    noticeId: `notice-${messageId}`, messageId, originSessionId, jobId: `job-${messageId}`, attemptId: `attempt-${messageId}`,
    executionStatus: 'completed', resultSummary: 'delivered while the main loop was broken',
    artifactLinks: [], createdAt: new Date().toISOString(), text: `execution notice body for ${messageId}`,
  });
}

test('1: update() enqueues a terminal single-step notice for the bound owner even while reconcile() is suspended', async t => {
  const f = await fixture(t);
  const gateway = new RemoteAgentGateway(f.config);
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-1', host: 'dsh-local', sessionId: 'session-owner-1' });

  // Suspend the background main loop outright. Anything delivered below therefore came from `update()` itself.
  (gateway as any).reconcile = () => new Promise(() => {});

  const task = await gateway.invoke('remote_agent_spawn', {
    remote: 'wsl', originSessionId: 'owner-1', cwd: '/home/scott/project', prompt: 'do the work', agentPreset: 'coding',
  }) as any;
  assert.ok(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'].includes(task.state));
  await f.backend.started;
  f.backend.finish({ outcome: 'completed', text: 'all work done' });

  const view = await until(
    () => gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'owner-1', taskId: task.taskId }) as Promise<any>,
    value => value.state === 'TASK_STATE_COMPLETED',
  );
  assert.equal(view.result, 'all work done');

  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId: 'owner-1' }) as any;
  assert.equal(inbox.notices.length, 1, 'the single-step terminal notice was recorded');
  const messageId = `a2a-notice:${inbox.notices[0].noticeId}`;
  assert.ok(gateway.sessions.hasDelivery('owner-1', messageId),
    'the terminal notice was admitted to the owner queue without the background loop');
  const delivered = await until(() => f.received, list => list.some(item => item.text.includes('all work done')));
  assert.match(delivered.find(item => item.text.includes('all work done'))!.text, /A2A任务通知/);

  // Repeated polls must not enqueue (or deliver) the same notice a second time.
  await gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'owner-1', taskId: task.taskId });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.received.filter(item => item.text.includes('all work done')).length, 1, 'no duplicate delivery');
  assert.equal(gateway.sessions.summary().deliveries.total, 1, 'no duplicate queue entry');
});

test('2: a never-settling phase times out, cannot pin reconciling, and the later notification phases still run', async t => {
  const f = await fixture(t);
  const gateway = new RemoteAgentGateway({ ...f.config, reconcilePhaseTimeoutMs: 50 });
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-2', host: 'dsh-local', sessionId: 'session-owner-2' });

  // A non-terminal wrapper job makes the refresh phase pick up work; then that phase is made unkillable.
  (gateway as any).state.jobs.push({
    remote: 'wsl', originSessionId: 'owner-2', taskId: 'task-stuck', contextId: 'ctx-stuck', cwd: '/w',
    task: { id: 'task-stuck', contextId: 'ctx-stuck', status: { state: 'TASK_STATE_WORKING' } }, checkedAt: new Date().toISOString(),
  });
  seedExecutionNotice(gateway, 'owner-2', 'execution-notice:timeout-backfill');
  const realRefresh = (gateway as any).refreshWithBackoff.bind(gateway);
  (gateway as any).refreshWithBackoff = () => new Promise(() => {});

  const startedAt = Date.now();
  await gateway.reconcile();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 45 && elapsed < 5_000, `the stuck phase must be abandoned promptly, took ${elapsed}ms`);
  assert.equal((gateway as any).reconciling, undefined, 'this.reconciling was released despite the stuck phase');
  const stalledHealth = gateway.reconcileHealth();
  assert.ok(stalledHealth.timeouts >= 1, 'the timeout is counted');
  assert.equal(stalledHealth.lastError?.phase, 'refreshJobs', 'the exact phase is recorded');
  assert.match(stalledHealth.lastError?.message ?? '', /did not settle within 50ms/);
  assert.ok(gateway.sessions.hasDelivery('owner-2', 'execution-notice:timeout-backfill'),
    'the later enqueueNotices phase still ran after the timeout');
  await until(() => f.received, list => list.some(item => item.text.includes('execution-notice:timeout-backfill')));

  // The next round is admitted normally once the phase is healthy again.
  (gateway as any).refreshWithBackoff = realRefresh;
  await gateway.reconcile();
  assert.equal((gateway as any).reconciling, undefined);
  assert.ok(gateway.reconcileHealth().lastCompletedAt, 'the second round completed');
  assert.equal(gateway.reconcileHealth().timeouts, 1, 'a healthy round adds no timeout');
});

test('3: a throwing phase is isolated, counted, logged and never blocks notice delivery', async t => {
  const f = await fixture(t);
  const gateway = new RemoteAgentGateway(f.config);
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-3', host: 'dsh-local', sessionId: 'session-owner-3' });
  seedExecutionNotice(gateway, 'owner-3', 'execution-notice:throw-backfill');

  (gateway as any).convergeZombieUnknownAttempts = () => { throw new Error('converge exploded'); };

  await gateway.reconcile();
  const health = gateway.reconcileHealth();
  assert.ok(health.failures >= 1, 'the failure is counted, not silently swallowed');
  assert.equal(health.lastError?.phase, 'convergeZombieUnknown', 'the failing phase is recorded');
  assert.equal(health.lastError?.message, 'converge exploded');
  assert.equal(health.timeouts, 0);
  assert.ok(health.lastCompletedAt, 'the round completed despite the throw');
  assert.ok(gateway.sessions.hasDelivery('owner-3', 'execution-notice:throw-backfill'));
  await until(() => f.received, list => list.some(item => item.text.includes('execution-notice:throw-backfill')));
});

test('4: /health exposes the reconcile watchdog and degrades on a stall without failing liveness', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gateway-reconcile-health-'));
  let clock = Date.now();
  const host = await serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0, storageBackend: 'json', remotes: {},
    pollIntervalMs: 60_000, reconcileStallThresholdMs: 5_000,
  }, { report: false, now: () => clock });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const health = async () => (await fetch(`http://127.0.0.1:${host.port}/health`)).json() as Promise<any>;

  const healthy = await until(health, body => body.reconcile?.lastCompletedAt != null);
  assert.equal(healthy.status, 'ok');
  assert.equal(healthy.reconcile.status, 'ok');
  assert.equal(healthy.reconcile.stalled, false);
  assert.equal(healthy.reconcile.inFlightMs, 0);
  assert.equal(healthy.reconcile.lastError, null);
  assert.equal(healthy.reconcile.timeouts, 0);
  assert.equal(healthy.reconcile.failures, 0);
  assert.equal(typeof healthy.reconcile.lastCompletedAt, 'string');

  // An in-flight round that has overrun the threshold is a stall, not a liveness failure.
  (host.gateway as any).reconcileStartedAt = clock - 6_000;
  const response = await fetch(`http://127.0.0.1:${host.port}/health`);
  assert.equal(response.status, 200, 'a stalled reconcile degrades the body; only storage/session loss is a 503');
  const stalled = await response.json() as any;
  assert.equal(stalled.status, 'degraded');
  assert.equal(stalled.reconcile.status, 'degraded');
  assert.equal(stalled.reconcile.stalled, true);
  assert.ok(stalled.reconcile.inFlightMs >= 5_000);
  assert.ok(stalled.reconcile.lastCompletedAt);
});

test('4b: a freshly started gateway is not misreported as stalled before its first round completes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gateway-reconcile-startup-'));
  let clock = 1_000_000;
  const gateway = new RemoteAgentGateway({
    stateDirectory: join(root, 'state'), storageBackend: 'json', remotes: {},
    pollIntervalMs: 60_000, reconcileStallThresholdMs: 5_000,
  }, { now: () => clock });
  t.after(async () => { await gateway.close(); await rm(root, { recursive: true, force: true }); });
  // Read before the first round's microtasks settle: no completion yet, but also no elapsed stall window.
  const startup = gateway.reconcileHealth();
  assert.equal(startup.lastCompletedAt, null);
  assert.equal(startup.inFlightMs, 0);
  assert.equal(startup.stalled, false, 'the first seconds of a fresh gateway are not a stall');
  assert.equal(startup.status, 'ok');
  await (gateway as any).reconciling;
  assert.equal(gateway.reconcileHealth().stalled, false);
});

/**
 * S10-1: the production zombie. A single job's `tasks/get` never settles, so before S10 the cached promise in
 * `this.refreshing` was handed to every later round forever and `/health` still said `ok`. Here one real HTTP
 * remote accepts the pull and never answers it; the pull must be cut on its own budget, below the phase budget.
 */
test('S10-1: a hung tasks/get is cut at refreshTimeoutMs, releases refreshing, and the recovered task converges', async t => {
  const backend = new MultiRunBackend();
  const f = await fixture(t, { backend, faults: true });
  const proxy = f.proxy!;
  // The phase budget stays far above the per-pull budget on purpose: only the pull may time out in this round.
  const gateway = new RemoteAgentGateway({ ...f.config, refreshTimeoutMs: 120, reconcilePhaseTimeoutMs: 5_000 });
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-s10-1', host: 'dsh-local', sessionId: 'session-owner-s10-1' });
  const task = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'owner-s10-1',
    cwd: '/home/scott/project', prompt: 'hung pull', agentPreset: 'coding' }) as any;
  await until(() => backend.prompts, prompts => prompts.some(prompt => prompt.includes('hung pull')));
  // The remote finishes the work but never answers the pull: the exact production zombie promise.
  proxy.faults.hangTaskIds.add(task.taskId);
  backend.finishPrompt('hung pull', { outcome: 'completed', text: 'late result' });

  const startedAt = Date.now();
  await gateway.reconcile();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `the hung pull must be cut on its own budget; the round took ${elapsed}ms`);
  assert.equal(gateway.reconcileHealth().timeouts, 0, 'a per-pull timeout never escalates into a phase timeout');
  assert.equal((gateway as any).refreshing.size, 0, 'the zombie promise left this.refreshing');
  const hung = (gateway as any).state.jobs.find((job: { taskId: string }) => job.taskId === task.taskId);
  assert.equal(hung.stale, true, 'the job is marked stale, never silently reported as fresh');
  assert.equal(gateway.reconcileHealth().lastError?.phase, 'refreshJobs', 'the timeout is logged against the phase');
  assert.match(gateway.reconcileHealth().lastError?.message ?? '', /did not settle within 120ms/);

  // The remote recovers. One explicit read converges the SAME task, because no zombie is left to reuse.
  proxy.faults.hangTaskIds.clear();
  const view = await gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'owner-s10-1', taskId: task.taskId }) as any;
  assert.equal(view.state, 'TASK_STATE_COMPLETED');
  assert.equal(view.result, 'late result');
  assert.equal((gateway as any).refreshing.size, 0);
  await until(() => f.received, list => list.some(item => item.text.includes('late result')));
});

/**
 * S10-2a: refresh isolation is PER JOB. A hung sibling must not hold the whole `refreshJobs` phase (and so the
 * sibling that already finished remotely) for `reconcilePhaseTimeoutMs`, the way a single Promise.all would.
 */
test('S10-2a: one hung sibling pull cannot starve another job of the same round', async t => {
  const backend = new MultiRunBackend();
  const f = await fixture(t, { backend, faults: true });
  const proxy = f.proxy!;
  const gateway = new RemoteAgentGateway({ ...f.config, refreshTimeoutMs: 120, reconcilePhaseTimeoutMs: 5_000 });
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-s10-2a', host: 'dsh-local', sessionId: 'session-owner-s10-2a' });
  const spawn = (prompt: string) => gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'owner-s10-2a',
    cwd: '/home/scott/project', prompt, agentPreset: 'coding' }) as Promise<any>;
  const slow = await spawn('sibling hangs');
  const quick = await spawn('sibling finishes');
  await until(() => backend.prompts, prompts => prompts.some(prompt => prompt.includes('sibling hangs'))
    && prompts.some(prompt => prompt.includes('sibling finishes')));
  proxy.faults.hangTaskIds.add(slow.taskId);
  backend.finishPrompt('sibling hangs', { outcome: 'completed', text: 'slow result' });
  backend.finishPrompt('sibling finishes', { outcome: 'completed', text: 'quick result' });

  const startedAt = Date.now();
  await gateway.reconcile();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `the round must not wait for the 5,000ms phase budget; it took ${elapsed}ms`);
  assert.equal(gateway.reconcileHealth().timeouts, 0, 'the phase itself never times out: each pull is cut alone');
  const jobs = (gateway as any).state.jobs as Array<{ taskId: string; stale?: boolean; task: { status?: { state?: string } } }>;
  assert.equal(jobs.find(job => job.taskId === quick.taskId)?.task.status?.state, 'TASK_STATE_COMPLETED',
    'the healthy sibling converged inside this same round');
  assert.equal(jobs.find(job => job.taskId === slow.taskId)?.stale, true, 'only the hung sibling is stale');
  await until(() => f.received, list => list.some(item => item.text.includes('quick result')));
  assert.equal(f.received.some(item => item.text.includes('slow result')), false, 'the hung sibling has no verdict yet');
});

/**
 * S10-2b: a transport handshake (`createFromUrl` → agent card) that never resolves cannot signal anything, so the
 * abort alone cannot save the next round. The still-pending client promise must be evicted from `this.clients`,
 * otherwise one hung handshake poisons every later request to that remote.
 */
test('S10-2b: a hung agent-card handshake is evicted from this.clients and the remote recovers on the next refresh', async t => {
  const backend = new MultiRunBackend();
  const f = await fixture(t, { backend, faults: true });
  const proxy = f.proxy!;
  const gateway = new RemoteAgentGateway({ ...f.config, refreshTimeoutMs: 120, reconcilePhaseTimeoutMs: 5_000 });
  f.gateways.add(gateway);
  await (gateway as any).reconciling;
  await gateway.invoke('session_bind', { originSessionId: 'owner-s10-2b', host: 'dsh-local', sessionId: 'session-owner-s10-2b' });
  const task = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'owner-s10-2b',
    cwd: '/home/scott/project', prompt: 'card hang', agentPreset: 'coding' }) as any;
  await until(() => backend.prompts, prompts => prompts.some(prompt => prompt.includes('card hang')));
  backend.finishPrompt('card hang', { outcome: 'completed', text: 'card hang result' });
  // Force the next refresh to re-handshake, and hold exactly that handshake open forever. The cache key is the
  // endpoint the job pinned (resolved with a trailing slash), which is what `client()` itself keys on.
  const endpoint = (gateway as any).state.jobs.find((item: any) => item.taskId === task.taskId).remoteEndpoint ?? f.remoteUrl;
  const clientKey = `wsl:${endpoint}`;
  (gateway as any).clients.clear();
  proxy.faults.hangCards = 1;

  const startedAt = Date.now();
  await gateway.reconcile();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `the hung handshake must be cut on the pull budget; the round took ${elapsed}ms`);
  assert.equal(gateway.reconcileHealth().timeouts, 0, 'no reconcile phase timed out');
  assert.equal((gateway as any).clients.has(clientKey), false, 'the hung client promise was evicted, not cached forever');
  assert.equal((gateway as any).refreshing.size, 0);

  // Recovery: the next refresh builds a fresh transport instead of awaiting the poisoned one.
  const view = await gateway.invoke('remote_agent_get', { remote: 'wsl', originSessionId: 'owner-s10-2b', taskId: task.taskId }) as any;
  assert.equal(view.state, 'TASK_STATE_COMPLETED');
  assert.equal(view.result, 'card hang result');
  assert.equal((gateway as any).clients.has(clientKey), true, 'the recovered transport is cached again');
  await until(() => f.received, list => list.some(item => item.text.includes('card hang result')));
});

/**
 * S10-3: the real `/health` lie. A round that abandons the SAME hung phase and then finishes its remaining phases
 * never looks `stalled` on the clock, so the watchdog must degrade on a consecutive-timeout streak — and clear it
 * as soon as that phase settles again. Driven through real `GET /health` over the served gateway.
 */
test('S10-3: three consecutive phase timeouts degrade /health and a healthy round clears the streak', async t => {
  const backend = new MultiRunBackend();
  const f = await fixture(t, { backend, faults: true });
  const proxy = f.proxy!;
  // Phase budget < pull budget on purpose: the round gives up on refreshJobs while its pull is still pending.
  // The gap is wide (150ms vs 2,000ms) so three manual rounds always fit inside one pull budget, even on a slow host.
  const host = await serveA2AGateway({ ...f.config, refreshTimeoutMs: 2_000, reconcilePhaseTimeoutMs: 150,
    pollIntervalMs: 60_000, refreshMaxBackoffMs: 50, reconcileStallThresholdMs: 60_000 }, { report: false });
  t.after(() => host.close());
  const gateway = host.gateway;
  const health = async () => (await fetch(`http://127.0.0.1:${host.port}/health`)).json() as Promise<any>;
  await until(health, body => body.reconcile?.lastCompletedAt != null);
  await (gateway as any).reconciling;
  const task = await gateway.invoke('remote_agent_spawn', { remote: 'wsl', originSessionId: 'owner-s10-3',
    cwd: '/home/scott/project', prompt: 'phase hang', agentPreset: 'coding' }) as any;
  await until(() => backend.prompts, prompts => prompts.some(prompt => prompt.includes('phase hang')));
  proxy.faults.hangTaskIds.add(task.taskId);
  backend.finishPrompt('phase hang', { outcome: 'completed', text: 'recovered after the stall' });

  for (const expected of [1, 2, 3]) {
    await gateway.reconcile();
    const body = await health() as any;
    assert.equal(body.reconcile.consecutiveTimeouts, expected, `round ${expected} counts one more consecutive timeout`);
    assert.equal(body.reconcile.timeouts, expected, 'only the refresh phase times out');
    const degraded = expected >= 3;
    assert.equal(body.reconcile.status, degraded ? 'degraded' : 'ok');
    assert.equal(body.status, degraded ? 'degraded' : 'ok');
  }
  const response = await fetch(`http://127.0.0.1:${host.port}/health`);
  assert.equal(response.status, 200, 'a reconcile degradation is a 200 body verdict, never a liveness 503');
  const degraded = await response.json() as any;
  assert.equal(degraded.reconcile.consecutiveTimeouts, 3);
  assert.equal(degraded.reconcile.stalled, false, 'the rounds still complete, so the clock alone would never catch this');

  // The pull's own budget expires, the remote recovers, and one round that really settles clears the streak.
  await until(() => (gateway as any).refreshing.size, size => size === 0);
  proxy.faults.hangTaskIds.clear();
  await new Promise(resolve => setTimeout(resolve, 200));
  await gateway.reconcile();
  const recovered = await health() as any;
  assert.equal(recovered.reconcile.consecutiveTimeouts, 0, 'a settled phase resets its streak');
  assert.equal(recovered.reconcile.status, 'ok');
  assert.equal(recovered.status, 'ok');
  const job = (gateway as any).state.jobs.find((item: { taskId: string }) => item.taskId === task.taskId);
  assert.equal(job.task.status?.state, 'TASK_STATE_COMPLETED', 'the recovered pull converged the task');
});

test('5: the published manifest keeps the 251,808-byte red line', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.ok(bytes <= 251_808, `manifest is ${bytes} bytes, over the 251,808-byte red line`);
});
