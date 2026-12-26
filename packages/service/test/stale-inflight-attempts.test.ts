import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { testCapacity } from './capacity-fixture.js';
import { createA2AServer } from '../src/a2a/server.js';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import type { A2ABackend, A2AOptionCatalog, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { listWorkbenchTodos, type WorkbenchSource } from '../src/execution/workbench.js';
import { SessionDeliveryStore } from '../src/a2a/session-delivery.js';
import { GATEWAY_SQLITE_FILENAME } from '../src/a2a/sqlite-db.js';
import { todoStepId } from '../src/execution/async-todo.js';
import { compileAsyncTodosToStepWorkflow, normalizeQueueTodoInputs } from '../src/execution/async-todo-compiler.js';
import { prepareStepWorkflow } from '../src/execution/step-driver.js';

const GRACE = 60_000;
const IDLE = 3_600_000;

class TestBackend implements A2ABackend {
  readonly prepares: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string; signal: AbortSignal }> = [];
  holdRun = false;
  private releaseRun?: (result: A2ARunResult) => void;
  canceledCount = 0;

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(structuredClone(input));
    const sessionId = input.sessionId ?? `sess-${this.prepares.length}`;
    if (input.awaitOptions) {
      const optionCatalog: A2AOptionCatalog = {
        kind: 'standard',
        preset: input.agentPreset ?? 'standard',
        default: { provider: 'magpie', model: 'group/daily-choice' },
        groups: [
          {
            id: 'magpie',
            name: 'Magpie',
            models: [
              { id: 'group/daily-choice', name: 'Daily Choice', routingGroup: true },
              { id: 'group/deepseek-v4.1', name: 'DeepSeek V4.1' },
            ],
          },
        ],
      };
      return { sessionId, cwd: input.cwd!, ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}), optionCatalog };
    }
    return {
      sessionId,
      cwd: input.cwd!,
      ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
      ...(input.provider ? { provider: input.provider, model: input.model } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    };
  }

  async run(target: A2ATarget, prompt: string, options: { requestId: string; signal: AbortSignal }): Promise<A2ARunResult> {
    this.runs.push({ target: structuredClone(target), prompt, signal: options.signal });
    if (!this.holdRun) {
      return { outcome: 'completed', text: `done:${prompt.slice(0, 48)}` };
    }
    return await new Promise<A2ARunResult>(resolve => {
      this.releaseRun = resolve;
      if (options.signal.aborted) {
        this.canceledCount += 1;
        resolve({ outcome: 'failed', text: 'aborted' });
        return;
      }
      options.signal.addEventListener('abort', () => {
        this.canceledCount += 1;
        resolve({ outcome: 'failed', text: 'aborted' });
      }, { once: true });
    });
  }

  finishHeld(result: A2ARunResult): void {
    const fn = this.releaseRun;
    this.releaseRun = undefined;
    fn?.(result);
  }
}

function sessionHostStub() {
  const delivered: { sessionId: string; text: string; messageId: string }[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.method !== 'POST' || req.url !== '/api/session/prompt') {
        res.writeHead(404); res.end(); return;
      }
      const body = JSON.parse(raw) as { rpcId: string; payload?: { args?: { request?: { sessionId?: string; content?: { text?: string }[] } } } };
      delivered.push({
        sessionId: String(body.payload?.args?.request?.sessionId ?? ''),
        text: String(body.payload?.args?.request?.content?.[0]?.text ?? ''),
        messageId: body.rpcId,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { res.writeHead(400); res.end(); });
  });
  return { server, delivered };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return `http://127.0.0.1:${addr.port}`;
}

async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections?.();
  await done;
}

async function eventually(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

interface GatewayHarness {
  root: string;
  stateDirectory: string;
  backend: TestBackend;
  host: ReturnType<typeof sessionHostStub>;
  hostUrl: string;
  a2aUrl: string;
  clock: { value: number };
  gateway: any;
  ledger: JobLedger;
  store: SessionDeliveryStore;
  invoke: (method: string, params: unknown) => Promise<{ status: number; body: any }>;
  reconcile: () => Promise<void>;
  restart: () => Promise<void>;
}

async function createGatewayHarness(
  t: TestContext,
  options: { storageBackend?: 'json' | 'sqlite'; clockStart?: number } = {},
): Promise<GatewayHarness> {
  const root = mkdtempSync(join(tmpdir(), 'a2a-stale-inflight-'));
  const backend = new TestBackend();
  const capacity = testCapacity(root);
  const host = sessionHostStub();
  const hostUrl = await listen(host.server);
  let a2a: Awaited<ReturnType<typeof createA2AServer>>;
  const a2aServer = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') a2a.cardHandler(req, res);
    else void a2a.handler(req, res);
  });
  const a2aUrl = await listen(a2aServer);
  a2a = await createA2AServer({
    backend,
    token: 'tok-a2a',
    stateDirectory: join(root, 'a2a'),
    publicUrl: a2aUrl,
    capacity,
  });

  const stateDirectory = join(root, 'gateway');
  const clock = { value: options.clockStart ?? Date.now() };
  const storageBackend = options.storageBackend ?? 'json';
  const makeConfig = (): A2AGatewayConfig => ({
    stateDirectory,
    port: 0,
    storageBackend,
    remotes: { local: { url: a2aUrl, token: 'tok-a2a' } },
    pollIntervalMs: 60_000,
    capacityDirectory: capacity.directory,
    sessionHosts: { dsh: { kind: 'dsh', url: hostUrl, headers: { Authorization: 'Bearer host-tok' }, timeoutMs: 2000 } },
    workbench: { token: 'wb-tok', reviewerId: 'local-owner', reviewerName: 'Owner', requestTimeoutMinutes: 120 },
  });

  let served = await serveA2AGateway(makeConfig(), {
    report: false,
    now: () => clock.value,
    workbenchEvents: { heartbeatMs: 60_000 },
  });

  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    try { await a2a.close(); } catch { /* already closed */ }
    await stop(a2aServer);
    await stop(host.server);
    rmSync(root, { recursive: true, force: true });
  });

  const harness: GatewayHarness = {
    root,
    stateDirectory,
    backend,
    host,
    hostUrl,
    a2aUrl,
    clock,
    gateway: served.gateway as any,
    ledger: (served.gateway as any).ledger as JobLedger,
    store: ((served.gateway as any).sessions as { store: SessionDeliveryStore }).store,
    async invoke(method, params) {
      const res = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }),
      });
      return { status: res.status, body: await res.json().catch(() => undefined) };
    },
    async reconcile() { await harness.gateway.reconcile(); },
    async restart() {
      await served.close();
      served = await serveA2AGateway(makeConfig(), {
        report: false,
        now: () => clock.value,
        workbenchEvents: { heartbeatMs: 60_000 },
      });
      harness.gateway = served.gateway as any;
      harness.ledger = harness.gateway.ledger as JobLedger;
      harness.store = (harness.gateway.sessions as { store: SessionDeliveryStore }).store;
    },
  };
  return harness;
}

function seedMultiStepJob(ledger: JobLedger, origin: string, todoId: string, cwd = '/tmp') {
  const inputs = normalizeQueueTodoInputs([{ todoId, title: `Todo ${todoId}`, goal: '执行多步任务并验证取消收口' }]);
  const compiled = compileAsyncTodosToStepWorkflow(inputs, {});
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
  const prepared = ledger.prepare({
    originSessionId: origin,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', cwd },
    input: { cwd },
    stepDefinitions: plan.definitions,
    stepWorkflow: plan.workflow,
    stepRuntime: plan.runtime,
    sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id,
    sessionRole: 'executor',
    stepAttemptIndex: 1,
  });
  return { jobId: prepared.job.jobId, submitAttemptId: prepared.attempt.attemptId, stepId: todoStepId(todoId) };
}

function cancelRpcStub(onCancel: (taskId: string) => void) {
  const canceledTaskIds: string[] = [];
  let baseUrl = '';
  const server = createServer((req, res) => {
    void (async () => {
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          name: 'stub',
          description: 'stub cancel server',
          version: '1.0.0',
          supportedInterfaces: [{ url: baseUrl, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
          capabilities: { streaming: false, pushNotifications: false },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
        }));
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}') as { id?: unknown; method?: string; params?: { id?: string } };
      if (body.method === 'CancelTask' || body.method === 'tasks/cancel') {
        const taskId = String(body.params?.id ?? 'unknown');
        canceledTaskIds.push(taskId);
        onCancel(taskId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: {
            id: taskId,
            contextId: `ctx-${taskId}`,
            status: { state: 'TASK_STATE_CANCELED', timestamp: new Date().toISOString() },
          },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: {} }));
    })().catch(() => { res.writeHead(400); res.end(); });
  });
  return { server, canceledTaskIds, setBaseUrl: (url: string) => { baseUrl = url; } };
}

// =================================================================================================
// 1. Ledger write-side & traceStats
// =================================================================================================

test('ledger: continue supersedes input_required and auth_required prior attempts, blocks late revert, and avoids retryCount inflation', () => {
  for (const pausedStatus of ['input_required', 'auth_required'] as const) {
    let saved: LedgerState | undefined;
    const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
    const origin = `origin-${pausedStatus}`;
    const target = { targetId: 'host:local', configVersion: 1, connectionId: 'c1', connectionVersion: 1, provider: 'a2a', remote: 'local' };

    const first = ledger.prepare({
      originSessionId: origin,
      targetSnapshot: target,
      input: { prompt: 'preheat' },
      ...(pausedStatus === 'input_required'
        ? {
            stepDefinitions: [{ stepId: todoStepId('t-1'), title: 'Preheat', asyncTodoId: 't-1', gates: { humanGate: false } }],
            stepId: todoStepId('t-1'),
            asyncTodoSingle: { input: normalizeQueueTodoInputs([{ todoId: 't-1', title: 'Preheat', goal: '验证预热轮次不会虚增 retryCount' }])[0]!, stepId: todoStepId('t-1') },
          }
        : {}),
    });
    ledger.markDispatching(first.attempt.attemptId);
    ledger.accept(first.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-1' }, { executionStatus: pausedStatus });
    assert.deepEqual(ledger.get(origin, first.job.jobId).inFlightAttemptIds, [first.attempt.attemptId]);

    const second = ledger.prepare({
      originSessionId: origin,
      jobId: first.job.jobId,
      targetSnapshot: target,
      input: { prompt: 'real work' },
      operation: 'continue',
    });
    assert.deepEqual(second.supersededAttemptIds, [first.attempt.attemptId]);
    assert.equal(second.attempt.previousAttemptId, first.attempt.attemptId);

    const priorAfterPrepare = ledger.getAttempt(first.attempt.attemptId);
    assert.equal(priorAfterPrepare.executionStatus, 'canceled');
    assert.equal(priorAfterPrepare.supersededByAttemptId, second.attempt.attemptId);
    assert.ok(priorAfterPrepare.timing?.terminalAt, 'superseded attempt must stamp terminalAt');
    assert.deepEqual(ledger.get(origin, first.job.jobId).inFlightAttemptIds, [second.attempt.attemptId]);

    const events = ledger.events(origin, first.job.jobId);
    assert.ok(events.some(event => event.type === 'attempt.superseded' && event.attemptId === first.attempt.attemptId));

    // Complete attempt 2 -> inFlightAttemptIds is empty.
    ledger.markDispatching(second.attempt.attemptId);
    ledger.accept(second.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-2' }, { executionStatus: 'working' });
    ledger.observe(second.attempt.attemptId, { executionStatus: 'completed', resultSummary: 'ok' });
    assert.deepEqual(ledger.get(origin, first.job.jobId).inFlightAttemptIds, []);

    // A late duplicate observation trying to put attempt 1 back into input_required must conflict and NOT revive inFlightAttemptIds.
    const late = ledger.observe(first.attempt.attemptId, { executionStatus: pausedStatus });
    assert.equal(ledger.getAttempt(first.attempt.attemptId).executionStatus, 'canceled');
    assert.match(late.attempt.diagnostic ?? '', /Conflicting/);
    assert.deepEqual(ledger.get(origin, first.job.jobId).inFlightAttemptIds, []);

    // Verify retryCount does not double-count the superseded preheat attempt.
    if (pausedStatus === 'input_required') {
      assert.ok(saved);
      const source: WorkbenchSource = { ledger: ledger.readonlyState(), runs: [], reviews: [], processRequests: [], actorId: 'owner', allowedOrigins: [origin] };
      const list = listWorkbenchTodos(source);
      assert.equal(list.items.length, 1);
      assert.equal(list.items[0]!.traceStats.attemptCount, 2);
      assert.equal(list.items[0]!.traceStats.retryCount, 1, 'only the continue attempt counts, not the superseded preheat');
    }
  }
});

test('ledger: supersedePreviousAttempt settles submitted/working prior round while default prepare keeps concurrent working round in-flight', () => {
  const ledger = new JobLedger(undefined, () => {});
  const target = { targetId: 'host:local', provider: 'a2a', remote: 'local' };

  // Positive case: explicit supersedePreviousAttempt settles a working prior attempt.
  const a1 = ledger.prepare({ originSessionId: 'o-sup', targetSnapshot: target, input: { prompt: 'await' } });
  ledger.markDispatching(a1.attempt.attemptId);
  ledger.accept(a1.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 't-a1' }, { executionStatus: 'working' });
  const a2 = ledger.prepare({
    originSessionId: 'o-sup', jobId: a1.job.jobId, targetSnapshot: target,
    input: { prompt: 'selected' }, operation: 'continue', supersedePreviousAttempt: true,
  });
  assert.deepEqual(a2.supersededAttemptIds, [a1.attempt.attemptId]);
  assert.equal(ledger.getAttempt(a1.attempt.attemptId).executionStatus, 'canceled');
  assert.equal(ledger.getAttempt(a1.attempt.attemptId).supersededByAttemptId, a2.attempt.attemptId);
  assert.deepEqual(ledger.get('o-sup', a1.job.jobId).inFlightAttemptIds, [a2.attempt.attemptId]);

  // Negative control: without supersedePreviousAttempt, a concurrent working prior round stays in inFlightAttemptIds.
  const b1 = ledger.prepare({ originSessionId: 'o-conc', targetSnapshot: target, input: { prompt: 'run-1' } });
  ledger.markDispatching(b1.attempt.attemptId);
  ledger.accept(b1.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 't-b1' }, { executionStatus: 'working' });
  const b2 = ledger.prepare({
    originSessionId: 'o-conc', jobId: b1.job.jobId, targetSnapshot: target,
    input: { prompt: 'run-2' }, operation: 'continue',
  });
  assert.equal(b2.supersededAttemptIds, undefined);
  assert.equal(ledger.getAttempt(b1.attempt.attemptId).executionStatus, 'working');
  assert.deepEqual(ledger.get('o-conc', b1.job.jobId).inFlightAttemptIds.sort(), [b1.attempt.attemptId, b2.attempt.attemptId].sort());
});

// =================================================================================================
// 2. Gateway end-to-end: select -> continue -> completed unblocks Heartbeat & Todo Watchdog
// =================================================================================================

test('gateway e2e: optionMode=select -> continue -> completed clears inFlightAttemptIds, settles wrapper, and unblocks Session Heartbeat', async t => {
  const h = await createGatewayHarness(t);
  const origin = 'origin-hb-select';
  assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'sess-hb' })).status, 200);
  assert.equal((await h.invoke('async_todo_watchdog_configure', {
    originSessionId: origin,
    heartbeat: { enabled: true, quietGraceMs: GRACE, intervalMs: IDLE, maxNudges: 1 },
  })).status, 200);

  const preheat = await h.invoke('execution_submit', {
    originSessionId: origin, targetId: 'host:local',
    input: { cwd: h.root, prompt: 'inspect repo', optionMode: 'select' },
  });
  assert.equal(preheat.status, 200, JSON.stringify(preheat.body));
  assert.equal(preheat.body.executionStatus, 'input_required');
  assert.equal(preheat.body.awaitingOptions, true);
  const preheatAttemptId = preheat.body.attemptId as string;

  const continued = await h.invoke('execution_continue', {
    originSessionId: origin, jobId: preheat.body.jobId,
    input: { selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/deepseek-v4.1' } },
  });
  assert.equal(continued.status, 200, JSON.stringify(continued.body));

  await eventually(async () => {
    await h.reconcile();
    return h.ledger.get(origin, preheat.body.jobId).executionStatus === 'completed';
  }, 'continued job completed');
  const job = h.ledger.get(origin, preheat.body.jobId);
  assert.deepEqual(job.inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(preheatAttemptId).executionStatus, 'canceled');
  assert.equal(h.ledger.getAttempt(preheatAttemptId).supersededByAttemptId, job.currentAttemptId);
  const oldWrapper = h.gateway.state.jobs.find((w: any) => w.attemptId === preheatAttemptId);
  assert.ok(oldWrapper);
  assert.equal(oldWrapper.awaitingOptions, false);
  assert.equal(oldWrapper.task.status.state, 'TASK_STATE_CANCELED');

  // Advance past quiet grace and reconcile -> heartbeat must fire once.
  h.clock.value += GRACE * 3;
  await h.reconcile();
  const deliveries = h.store.listDeliveriesByOrigin(origin).filter(d => d.messageId.startsWith('async-todo-heartbeat:'));
  assert.equal(deliveries.length, 1, 'session heartbeat must fire once inFlightAttemptIds is empty');
  assert.equal(h.ledger.getHeartbeatState(origin).state?.nudgesInWindow, 1);
});

test('gateway e2e: async_todo_dispatch(optionMode=select) -> continue -> completed unblocks Todo Watchdog nudge', async t => {
  const h = await createGatewayHarness(t);
  const origin = 'origin-wd-select';
  assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'sess-wd' })).status, 200);

  const preheat = await h.invoke('async_todo_dispatch', {
    originSessionId: origin, targetId: 'host:local', cwd: h.root, optionMode: 'select',
    todo: {
      todoId: 'T2-deconstruct-exec',
      title: '拆解执行',
      goal: '完成拆解任务并等待教练验收',
      wakePolicy: { quietGraceMs: GRACE, maxNudges: 1, nudgeWhenIdle: true },
    },
  });
  assert.equal(preheat.status, 200, JSON.stringify(preheat.body));
  assert.equal(preheat.body.awaitingOptions, true);

  const continued = await h.invoke('execution_continue', {
    originSessionId: origin, jobId: preheat.body.jobId,
    input: { selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/deepseek-v4.1' } },
  });
  assert.equal(continued.status, 200, JSON.stringify(continued.body));

  await eventually(async () => {
    await h.reconcile();
    return h.ledger.get(origin, preheat.body.jobId).executionStatus === 'completed';
  }, 'todo job completed');
  assert.deepEqual(h.ledger.get(origin, preheat.body.jobId).inFlightAttemptIds, []);

  // Matches session-fa88a5f6: active + completed + reviews: [] triggers Todo Watchdog nudge after quietGraceMs.
  h.clock.value += GRACE * 3;
  await h.reconcile();
  const nudges = h.store.listDeliveriesByOrigin(origin).filter(d => d.messageId.startsWith('async-todo:') && !d.messageId.startsWith('async-todo-heartbeat:'));
  assert.equal(nudges.length, 1, 'todo watchdog nudge must fire once stale preheat attempt is cleared');
  assert.equal(h.ledger.getAsyncTodoBoard(origin)?.watchdog.nudgesInEpoch, 1);
});

// =================================================================================================
// 3. Gateway end-to-end: cancel while currentAttemptId (step_turn) is working
// =================================================================================================

test('gateway e2e: execution_cancel settles working step_turn with wrapper and unblocks Session Heartbeat', async t => {
  const h = await createGatewayHarness(t);
  h.backend.holdRun = true;
  const origin = 'origin-cancel-wrap';
  assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'sess-cw' })).status, 200);
  assert.equal((await h.invoke('async_todo_watchdog_configure', {
    originSessionId: origin,
    heartbeat: { enabled: true, quietGraceMs: GRACE, intervalMs: IDLE, maxNudges: 1 },
  })).status, 200);

  const { jobId, submitAttemptId, stepId } = seedMultiStepJob(h.ledger, origin, 'cw-1', h.root);
  h.ledger.knownNotSubmitted(submitAttemptId, { executionStatus: 'canceled' });

  const turnResult = await (h.gateway as any).stepAdapter().runRoleTurn({
    originSessionId: origin, jobId, stepId, role: 'executor', prompt: 'long work',
    cwd: h.root, agentPreset: 'standard',
  });
  assert.equal(turnResult.status, 'pending', JSON.stringify(turnResult));
  await eventually(() => h.backend.runs.length === 1, 'backend run started');

  assert.equal(h.ledger.get(origin, jobId).inFlightAttemptIds.length, 1);
  const canceled = await h.invoke('execution_cancel', { originSessionId: origin, jobId });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
  assert.equal(canceled.body.executionStatus, 'canceled');
  assert.deepEqual(canceled.body.inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(canceled.body.currentAttemptId).executionStatus, 'canceled');
  assert.ok(h.backend.runs[0]!.signal.aborted);

  // First reconcile drains the TASK_STATE_CANCELED notice out of the owner FIFO head.
  await h.reconcile();
  h.clock.value += GRACE * 3;
  await h.reconcile();
  const hbs = h.store.listDeliveriesByOrigin(origin).filter(d => d.messageId.startsWith('async-todo-heartbeat:'));
  assert.equal(hbs.length, 1);
});

test('gateway e2e: execution_cancel settles wrapper-less working step_turn via backendRunRef and unblocks Session Heartbeat', async t => {
  const h = await createGatewayHarness(t);
  const cancelHits: string[] = [];
  const stub = cancelRpcStub(id => cancelHits.push(id));
  const stubUrl = await listen(stub.server);
  stub.setBaseUrl(stubUrl);
  t.after(() => stop(stub.server));

  const origin = 'origin-cancel-nowrap';
  assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'sess-cnw' })).status, 200);
  assert.equal((await h.invoke('async_todo_watchdog_configure', {
    originSessionId: origin,
    heartbeat: { enabled: true, quietGraceMs: GRACE, intervalMs: IDLE, maxNudges: 1 },
  })).status, 200);

  const { jobId, submitAttemptId } = seedMultiStepJob(h.ledger, origin, 'cnw-1');
  h.ledger.knownNotSubmitted(submitAttemptId, { executionStatus: 'canceled' });
  const turn = h.ledger.prepare({
    originSessionId: origin, jobId,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
    input: { prompt: 'step work' }, operation: 'step_turn', stepId: todoStepId('cnw-1'), sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(turn.attempt.attemptId);
  h.ledger.accept(turn.attempt.attemptId, { provider: 'a2a', remote: 'local', endpoint: stubUrl, taskId: 'task-nowrap-1', contextId: 'ctx-nowrap-1' }, { executionStatus: 'working' });
  // Ensure there is NO a2a_jobs wrapper row.
  assert.equal(h.gateway.state.jobs.some((w: any) => w.attemptId === turn.attempt.attemptId), false);

  const canceled = await h.invoke('execution_cancel', { originSessionId: origin, jobId });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
  assert.deepEqual(stub.canceledTaskIds, ['task-nowrap-1']);
  assert.equal(h.ledger.getAttempt(turn.attempt.attemptId).executionStatus, 'canceled');
  assert.deepEqual(h.ledger.get(origin, jobId).inFlightAttemptIds, []);

  // First reconcile drains the TASK_STATE_CANCELED notice out of the owner FIFO head.
  await h.reconcile();
  h.clock.value += GRACE * 3;
  await h.reconcile();
  const hbs = h.store.listDeliveriesByOrigin(origin).filter(d => d.messageId.startsWith('async-todo-heartbeat:'));
  assert.equal(hbs.length, 1);
});

test('gateway e2e: step_decide(cancel) reconciles working step_turn attempt so inFlightAttemptIds becomes empty', async t => {
  const h = await createGatewayHarness(t);
  const stub = cancelRpcStub(() => {});
  const stubUrl = await listen(stub.server);
  stub.setBaseUrl(stubUrl);
  t.after(() => stop(stub.server));

  const origin = 'origin-step-decide-cancel';
  const { jobId, submitAttemptId, stepId } = seedMultiStepJob(h.ledger, origin, 'sdc-1');
  h.ledger.knownNotSubmitted(submitAttemptId, { executionStatus: 'canceled' });
  const turn = h.ledger.prepare({
    originSessionId: origin, jobId,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
    input: { prompt: 'work' }, operation: 'step_turn', stepId, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(turn.attempt.attemptId);
  h.ledger.accept(turn.attempt.attemptId, { provider: 'a2a', remote: 'local', endpoint: stubUrl, taskId: 'task-sdc-1' }, { executionStatus: 'working' });
  h.ledger.transitionJobStep(origin, jobId, stepId, { type: 'submit', resultRevision: 'r1', resultDigest: 'd1' });
  // Move step into awaiting_approval by seeding a humanGate step or direct transition check.
  // Actually seed a fresh humanGate job if needed; check current step status first.
  const statusNow = h.ledger.get(origin, jobId).steps![0]!.status;
  if (statusNow !== 'awaiting_approval') {
    const inputs = normalizeQueueTodoInputs([{ todoId: 'sdc-2', title: 'Gate', goal: '需要人工审批后取消', advancePolicy: 'person' }]);
    const compiled = compileAsyncTodosToStepWorkflow(inputs, {});
    const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
    const p2 = h.ledger.prepare({
      originSessionId: origin,
      targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
      input: {}, stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
      stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
    });
    h.ledger.knownNotSubmitted(p2.attempt.attemptId, { executionStatus: 'canceled' });
    const t2 = h.ledger.prepare({
      originSessionId: origin, jobId: p2.job.jobId,
      targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
      input: { prompt: 'work 2' }, operation: 'step_turn', stepId: todoStepId('sdc-2'), sessionRole: 'executor', stepAttemptIndex: 1,
    });
    h.ledger.markDispatching(t2.attempt.attemptId);
    h.ledger.accept(t2.attempt.attemptId, { provider: 'a2a', remote: 'local', endpoint: stubUrl, taskId: 'task-sdc-2' }, { executionStatus: 'working' });
    h.ledger.transitionJobStep(origin, p2.job.jobId, todoStepId('sdc-2'), { type: 'submit', resultRevision: 'r2', resultDigest: 'd2' });
    assert.equal(h.ledger.get(origin, p2.job.jobId).steps![0]!.status, 'awaiting_approval');

    const decided = await h.invoke('step_decide', {
      originSessionId: origin, jobId: p2.job.jobId, stepId: todoStepId('sdc-2'),
      decision: 'cancel', decidedBy: { kind: 'coach', id: 'coach-1' }, note: 'stop it',
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.executionStatus, 'canceled');
    assert.deepEqual(decided.body.inFlightAttemptIds, []);
    assert.deepEqual(stub.canceledTaskIds, ['task-sdc-2']);
  }
});

// =================================================================================================
// 4. Startup self-healing on SQLite and JSON (idempotent, preserves quiet window & negative controls)
// =================================================================================================

test('sqlite startup self-healing: repairs historical input_required & canceled-job orphans, preserves quiet anchor and negative controls, and is idempotent', async t => {
  const baseTime = Date.parse('2026-12-26T08:00:00.000Z');
  const h = await createGatewayHarness(t, { storageBackend: 'sqlite', clockStart: baseTime });

  const originA = 'origin-heal-a';
  const originB = 'origin-heal-b';
  const originC = 'origin-neg-cancel';
  const originD = 'origin-neg-work';

  for (const origin of [originA, originB]) {
    assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: `sess-${origin}` })).status, 200);
    assert.equal((await h.invoke('async_todo_watchdog_configure', {
      originSessionId: origin,
      heartbeat: { enabled: true, quietGraceMs: GRACE, intervalMs: IDLE, maxNudges: 1 },
    })).status, 200);
  }

  // Seed 4 jobs cleanly, then close and rewrite rows in gateway.sqlite to mimic exact pre-fix historical corruption.
  const jobA = h.ledger.prepare({
    originSessionId: originA, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' }, input: { prompt: 'preheat' },
  });
  h.ledger.markDispatching(jobA.attempt.attemptId);
  h.ledger.accept(jobA.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-a1', contextId: 'ctx-a1' }, { executionStatus: 'input_required' });
  const jobA2 = h.ledger.prepare({
    originSessionId: originA, jobId: jobA.job.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'run' }, operation: 'continue',
  });
  h.ledger.markDispatching(jobA2.attempt.attemptId);
  h.ledger.accept(jobA2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-a2', contextId: 'ctx-a2' }, { executionStatus: 'completed' });
  h.gateway.state.jobs.push({
    remote: 'local', originSessionId: originA, taskId: 'task-a1', contextId: 'ctx-a1', cwd: h.root,
    task: { id: 'task-a1', contextId: 'ctx-a1', status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: new Date(baseTime).toISOString() } },
    checkedAt: new Date(baseTime).toISOString(), ledgerJobId: jobA.job.jobId, attemptId: jobA.attempt.attemptId, awaitingOptions: true,
  });

  const jobB = seedMultiStepJob(h.ledger, originB, 'heal-b');
  h.ledger.knownNotSubmitted(jobB.submitAttemptId, { executionStatus: 'canceled' });
  const jobB2 = h.ledger.prepare({
    originSessionId: originB, jobId: jobB.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'step' }, operation: 'step_turn', stepId: jobB.stepId, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(jobB2.attempt.attemptId);
  h.ledger.accept(jobB2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-b2', contextId: 'ctx-b2' }, { executionStatus: 'working' });
  h.ledger.transitionJobStep(originB, jobB.jobId, jobB.stepId, { type: 'cancel', note: 'canceled' });

  const jobC = seedMultiStepJob(h.ledger, originC, 'neg-c');
  h.ledger.knownNotSubmitted(jobC.submitAttemptId, { executionStatus: 'canceled' });
  const jobC2 = h.ledger.prepare({
    originSessionId: originC, jobId: jobC.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'step' }, operation: 'step_turn', stepId: jobC.stepId, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(jobC2.attempt.attemptId);
  h.ledger.accept(jobC2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-c2', contextId: 'ctx-c2' }, { executionStatus: 'working' });
  h.ledger.transitionJobStep(originC, jobC.jobId, jobC.stepId, { type: 'cancel', note: 'pending cancel' });
  h.gateway.state.executionCancellations[jobC2.attempt.attemptId] = {
    jobId: jobC.jobId, attemptId: jobC2.attempt.attemptId, originSessionId: originC, cascade: false,
    requestedAt: new Date(baseTime).toISOString(), status: 'pending', targets: [], diagnostics: [],
  };

  const jobD = h.ledger.prepare({
    originSessionId: originD, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' }, input: { prompt: 'd1' },
  });
  h.ledger.markDispatching(jobD.attempt.attemptId);
  h.ledger.accept(jobD.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-d1', contextId: 'ctx-d1' }, { executionStatus: 'working' });
  const jobD2 = h.ledger.prepare({
    originSessionId: originD, jobId: jobD.job.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'd2' }, operation: 'continue',
  });
  h.ledger.markDispatching(jobD2.attempt.attemptId);
  h.ledger.accept(jobD2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-d2', contextId: 'ctx-d2' }, { executionStatus: 'completed' });

  h.gateway.save();
  h.gateway.flush();
  const quietBeforeA = h.ledger.getAsyncTodoBoard(originA)?.watchdog.quietSince;
  const boardUpdatedBeforeA = h.ledger.getAsyncTodoBoard(originA)?.updatedAt;
  const quietBeforeB = h.ledger.getAsyncTodoBoard(originB)?.watchdog.quietSince;
  const boardUpdatedBeforeB = h.ledger.getAsyncTodoBoard(originB)?.updatedAt;

  // Close gateway and inject exact pre-fix corruption into gateway.sqlite.
  const dbPath = join(h.stateDirectory, GATEWAY_SQLITE_FILENAME);
  await h.gateway.close();
  const db = new DatabaseSync(dbPath);
  const corruptAttempt = (attemptId: string, status: string) => {
    const row = db.prepare('SELECT extra_json FROM ledger_attempts WHERE attempt_id = ?').get(attemptId) as { extra_json: string };
    const extra = JSON.parse(row.extra_json);
    delete extra.supersededByAttemptId;
    db.prepare('UPDATE ledger_attempts SET execution_status = ?, extra_json = ? WHERE attempt_id = ?')
      .run(status, JSON.stringify(extra), attemptId);
  };
  const corruptJobInFlight = (jobId: string, inFlightIds: string[]) => {
    const row = db.prepare('SELECT extra_json FROM ledger_jobs WHERE job_id = ?').get(jobId) as { extra_json: string };
    const extra = JSON.parse(row.extra_json);
    extra.inFlightAttemptIds = inFlightIds;
    db.prepare('UPDATE ledger_jobs SET extra_json = ? WHERE job_id = ?').run(JSON.stringify(extra), jobId);
  };
  corruptAttempt(jobA.attempt.attemptId, 'input_required');
  corruptJobInFlight(jobA.job.jobId, [jobA.attempt.attemptId]);
  corruptAttempt(jobB2.attempt.attemptId, 'working');
  corruptJobInFlight(jobB.jobId, [jobB2.attempt.attemptId]);
  corruptAttempt(jobC2.attempt.attemptId, 'working');
  corruptJobInFlight(jobC.jobId, [jobC2.attempt.attemptId]);
  db.close();

  // Advance clock past quiet grace and reopen -> startup self-healing runs immediately.
  h.clock.value = baseTime + GRACE * 3;
  await h.restart();

  assert.deepEqual(h.ledger.get(originA, jobA.job.jobId).inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(jobA.attempt.attemptId).executionStatus, 'canceled');
  assert.equal(h.ledger.getAttempt(jobA.attempt.attemptId).supersededByAttemptId, jobA2.attempt.attemptId);
  const healedWrapperA = h.gateway.state.jobs.find((w: any) => w.attemptId === jobA.attempt.attemptId);
  assert.equal(healedWrapperA.awaitingOptions, false);
  assert.equal(healedWrapperA.task.status.state, 'TASK_STATE_CANCELED');
  assert.ok(h.ledger.events(originA, jobA.job.jobId).some(e => e.type === 'attempt.superseded' && e.attemptId === jobA.attempt.attemptId));

  assert.deepEqual(h.ledger.get(originB, jobB.jobId).inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(jobB2.attempt.attemptId).executionStatus, 'canceled');
  assert.ok(h.ledger.events(originB, jobB.jobId).some(e => e.type === 'attempt.stale_in_flight_reconciled' && e.attemptId === jobB2.attempt.attemptId));

  // Negative controls must remain untouched.
  assert.deepEqual(h.ledger.get(originC, jobC.jobId).inFlightAttemptIds, [jobC2.attempt.attemptId]);
  assert.equal(h.ledger.getAttempt(jobC2.attempt.attemptId).executionStatus, 'working');
  assert.deepEqual(h.ledger.get(originD, jobD.job.jobId).inFlightAttemptIds, [jobD.attempt.attemptId]);
  assert.equal(h.ledger.getAttempt(jobD.attempt.attemptId).executionStatus, 'working');

  // Quiet anchors and board updatedAt must NOT have been reset by self-healing.
  assert.equal(h.ledger.getAsyncTodoBoard(originA)?.watchdog.quietSince, quietBeforeA);
  assert.equal(h.ledger.getAsyncTodoBoard(originA)?.updatedAt, boardUpdatedBeforeA);
  assert.equal(h.ledger.getAsyncTodoBoard(originB)?.watchdog.quietSince, quietBeforeB);
  assert.equal(h.ledger.getAsyncTodoBoard(originB)?.updatedAt, boardUpdatedBeforeB);

  // Re-running reconcileStaleInFlightAttempts and restarting again must be a zero-op.
  const eventCountABefore = h.ledger.events(originA, jobA.job.jobId).length;
  const eventCountBBefore = h.ledger.events(originB, jobB.jobId).length;
  assert.deepEqual(h.gateway.reconcileStaleInFlightAttempts(), { healed: 0, attemptIds: [], jobIds: [] });
  await h.restart();
  assert.equal(h.ledger.events(originA, jobA.job.jobId).length, eventCountABefore);
  assert.equal(h.ledger.events(originB, jobB.jobId).length, eventCountBBefore);

  // Both healed origins must now fire Session Heartbeat after reconcile.
  // For originB (multi-step canceled job), the first reconcile emits its pending terminal notice, which
  // legitimately starts a new quietGraceMs window; advancing past it lets originB's heartbeat fire too.
  await h.reconcile();
  assert.equal(h.store.listDeliveriesByOrigin(originA).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length, 1);
  h.clock.value += GRACE * 3;
  await h.reconcile();
  assert.equal(h.store.listDeliveriesByOrigin(originB).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length, 1);
});

test('json startup self-healing: repairs historical input_required & canceled-job orphans, is idempotent, and unblocks Session Heartbeat', async t => {
  const baseTime = Date.parse('2026-12-26T08:00:00.000Z');
  const h = await createGatewayHarness(t, { storageBackend: 'json', clockStart: baseTime });
  const originA = 'origin-json-heal-a';
  const originB = 'origin-json-heal-b';

  for (const origin of [originA, originB]) {
    assert.equal((await h.invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: `sess-${origin}` })).status, 200);
    assert.equal((await h.invoke('async_todo_watchdog_configure', {
      originSessionId: origin,
      heartbeat: { enabled: true, quietGraceMs: GRACE, intervalMs: IDLE, maxNudges: 1 },
    })).status, 200);
  }

  const jobA = h.ledger.prepare({
    originSessionId: originA, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' }, input: { prompt: 'preheat' },
  });
  h.ledger.markDispatching(jobA.attempt.attemptId);
  h.ledger.accept(jobA.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-ja1', contextId: 'ctx-ja1' }, { executionStatus: 'input_required' });
  const jobA2 = h.ledger.prepare({
    originSessionId: originA, jobId: jobA.job.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'run' }, operation: 'continue',
  });
  h.ledger.markDispatching(jobA2.attempt.attemptId);
  h.ledger.accept(jobA2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-ja2', contextId: 'ctx-ja2' }, { executionStatus: 'completed' });

  const jobB = seedMultiStepJob(h.ledger, originB, 'json-heal-b', h.root);
  h.ledger.knownNotSubmitted(jobB.submitAttemptId, { executionStatus: 'canceled' });
  const jobB2 = h.ledger.prepare({
    originSessionId: originB, jobId: jobB.jobId, targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'step' }, operation: 'step_turn', stepId: jobB.stepId, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(jobB2.attempt.attemptId);
  h.ledger.accept(jobB2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 'task-jb2', contextId: 'ctx-jb2' }, { executionStatus: 'working' });
  h.ledger.transitionJobStep(originB, jobB.jobId, jobB.stepId, { type: 'cancel', note: 'canceled' });

  h.gateway.save();
  h.gateway.flush();
  await h.gateway.close();

  const statePath = join(h.stateDirectory, 'gateway.json');
  const rawState = JSON.parse(readFileSync(statePath, 'utf8'));
  delete rawState.ledger.attempts[jobA.attempt.attemptId].supersededByAttemptId;
  rawState.ledger.attempts[jobA.attempt.attemptId].executionStatus = 'input_required';
  rawState.ledger.jobs[jobA.job.jobId].inFlightAttemptIds = [jobA.attempt.attemptId];
  rawState.ledger.attempts[jobB2.attempt.attemptId].executionStatus = 'working';
  rawState.ledger.jobs[jobB.jobId].inFlightAttemptIds = [jobB2.attempt.attemptId];
  writeFileSync(statePath, JSON.stringify(rawState));

  h.clock.value = baseTime + GRACE * 3;
  await h.restart();

  assert.deepEqual(h.ledger.get(originA, jobA.job.jobId).inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(jobA.attempt.attemptId).executionStatus, 'canceled');
  assert.equal(h.ledger.getAttempt(jobA.attempt.attemptId).supersededByAttemptId, jobA2.attempt.attemptId);
  assert.deepEqual(h.ledger.get(originB, jobB.jobId).inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(jobB2.attempt.attemptId).executionStatus, 'canceled');

  assert.deepEqual(h.gateway.reconcileStaleInFlightAttempts(), { healed: 0, attemptIds: [], jobIds: [] });

  await h.reconcile();
  assert.equal(h.store.listDeliveriesByOrigin(originA).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length, 1);
  h.clock.value += GRACE * 3;
  await h.reconcile();
  assert.equal(h.store.listDeliveriesByOrigin(originB).filter(d => d.messageId.startsWith('async-todo-heartbeat:')).length, 1);
});

test('ledger: reconcileStaleInFlightAttempts catches reverse drift and avoids fabricating supersededByAttemptId', () => {
  const ledger = new JobLedger(undefined, () => {});
  const target = { targetId: 'host:local', provider: 'a2a', remote: 'local' };

  // Case A: reverse drift — cached inFlightAttemptIds is [] while a genuinely working attempt exists.
  const work = ledger.prepare({ originSessionId: 'o-rev', targetSnapshot: target, input: { prompt: 'live' } });
  ledger.markDispatching(work.attempt.attemptId);
  ledger.accept(work.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 't-rev' }, { executionStatus: 'working' });
  ledger.readonlyState().jobs[work.job.jobId]!.inFlightAttemptIds = [];
  const resRev = ledger.reconcileStaleInFlightAttempts();
  assert.equal(resRev.healed, 0);
  assert.deepEqual(resRev.attemptIds, []);
  assert.deepEqual(resRev.jobIds, [work.job.jobId]);
  assert.deepEqual(ledger.get('o-rev', work.job.jobId).inFlightAttemptIds, [work.attempt.attemptId]);
  assert.deepEqual(ledger.reconcileStaleInFlightAttempts(), { healed: 0, attemptIds: [], jobIds: [] });

  // Case B: terminal job with non-current paused attempt and NO previousAttemptId successor must settle
  // via Rule 2b (attempt.stale_in_flight_reconciled) without fabricating supersededByAttemptId — even under reverse drift.
  const att1 = ledger.prepare({ originSessionId: 'o-lin', targetSnapshot: target, input: { prompt: 'old' } });
  ledger.markDispatching(att1.attempt.attemptId);
  ledger.accept(att1.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 't-lin-1' }, { executionStatus: 'input_required' });
  const att2 = ledger.prepare({ originSessionId: 'o-lin', jobId: att1.job.jobId, targetSnapshot: target, input: { prompt: 'new' }, operation: 'continue' });
  ledger.markDispatching(att2.attempt.attemptId);
  ledger.accept(att2.attempt.attemptId, { provider: 'a2a', remote: 'local', taskId: 't-lin-2' }, { executionStatus: 'completed' });

  const state = ledger.readonlyState();
  delete state.attempts[att2.attempt.attemptId]!.previousAttemptId;
  delete state.attempts[att1.attempt.attemptId]!.supersededByAttemptId;
  state.attempts[att1.attempt.attemptId]!.executionStatus = 'input_required';
  state.jobs[att1.job.jobId]!.inFlightAttemptIds = [];
  const eventsBefore = ledger.events('o-lin', att1.job.jobId).filter(e => e.type === 'attempt.superseded').length;

  const resLin = ledger.reconcileStaleInFlightAttempts();
  assert.equal(resLin.healed, 1);
  assert.deepEqual(resLin.attemptIds, [att1.attempt.attemptId]);
  assert.equal(ledger.getAttempt(att1.attempt.attemptId).executionStatus, 'canceled');
  assert.equal(ledger.getAttempt(att1.attempt.attemptId).supersededByAttemptId, undefined);
  assert.deepEqual(ledger.get('o-lin', att1.job.jobId).inFlightAttemptIds, []);
  const eventsAfter = ledger.events('o-lin', att1.job.jobId);
  assert.equal(eventsAfter.filter(e => e.type === 'attempt.superseded').length, eventsBefore, 'must not append attempt.superseded without real lineage');
  assert.ok(eventsAfter.some(e => e.type === 'attempt.stale_in_flight_reconciled' && e.attemptId === att1.attempt.attemptId));
});

test('gateway e2e: decideWorkbenchStep(cancel) reconciles working step_turn attempt so inFlightAttemptIds becomes empty', async t => {
  const h = await createGatewayHarness(t);
  const stub = cancelRpcStub(() => {});
  const stubUrl = await listen(stub.server);
  stub.setBaseUrl(stubUrl);
  t.after(() => stop(stub.server));

  const origin = 'origin-wb-decide-cancel';
  const inputs = normalizeQueueTodoInputs([{ todoId: 'wbc-1', title: 'WB Gate', goal: '验证工作台取消收口在途轮次', advancePolicy: 'person' }]);
  const compiled = compileAsyncTodosToStepWorkflow(inputs, {});
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
  const stepId = todoStepId('wbc-1');
  const prepared = h.ledger.prepare({
    originSessionId: origin,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
    input: { cwd: h.root },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.knownNotSubmitted(prepared.attempt.attemptId, { executionStatus: 'canceled' });
  const turn = h.ledger.prepare({
    originSessionId: origin, jobId: prepared.job.jobId,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local', endpoint: stubUrl },
    input: { prompt: 'wb work' }, operation: 'step_turn', stepId, sessionRole: 'executor', stepAttemptIndex: 1,
  });
  h.ledger.markDispatching(turn.attempt.attemptId);
  h.ledger.accept(turn.attempt.attemptId, { provider: 'a2a', remote: 'local', endpoint: stubUrl, taskId: 'task-wbc-1' }, { executionStatus: 'working' });
  h.ledger.transitionJobStep(origin, prepared.job.jobId, stepId, { type: 'submit', resultRevision: 'r-wbc', resultDigest: 'd-wbc' });
  assert.equal(h.ledger.get(origin, prepared.job.jobId).steps![0]!.status, 'awaiting_approval');

  const view = await h.gateway.decideWorkbenchStep(prepared.job.jobId, stepId, { decision: 'cancel', note: 'wb cancel' }, 'page');
  assert.equal(view.executionStatus, 'canceled');
  assert.deepEqual(view.inFlightAttemptIds, []);
  assert.equal(h.ledger.getAttempt(turn.attempt.attemptId).executionStatus, 'canceled');
  assert.deepEqual(stub.canceledTaskIds, ['task-wbc-1']);
});

test('gateway e2e: execution_cancel stays fail-closed on submission_unknown without backendRunRef', async t => {
  const h = await createGatewayHarness(t);
  const origin = 'origin-unknown-failclosed';
  const prepared = h.ledger.prepare({
    originSessionId: origin,
    targetSnapshot: { targetId: 'host:local', provider: 'a2a', remote: 'local' },
    input: { prompt: 'unknown dispatch' },
  });
  h.ledger.markDispatching(prepared.attempt.attemptId);
  h.ledger.markUnknown(prepared.attempt.attemptId, 'response lost');

  const canceled = await h.invoke('execution_cancel', { originSessionId: origin, jobId: prepared.job.jobId });
  assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
  assert.equal(canceled.body.cancellation.status, 'blocked');
  assert.ok(canceled.body.cancellation.diagnostics.some((line: string) => /Cannot confirm backend admission/.test(line)));
  assert.equal(h.ledger.getAttempt(prepared.attempt.attemptId).submissionStatus, 'submission_unknown');
  assert.deepEqual(h.ledger.get(origin, prepared.job.jobId).unresolvedAttemptIds, [prepared.attempt.attemptId]);

  assert.deepEqual(h.gateway.reconcileStaleInFlightAttempts(), { healed: 0, attemptIds: [], jobIds: [] });
  assert.deepEqual(h.ledger.get(origin, prepared.job.jobId).unresolvedAttemptIds, [prepared.attempt.attemptId]);
});
