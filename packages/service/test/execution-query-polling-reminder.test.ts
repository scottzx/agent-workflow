/**
 * The agent-facing `/invoke` execution query route short-circuits a repeated single-job read by the
 * same caller within 30 seconds. It must return a non-empty view with the current ledger status plus
 * an additive, friendly async notice — never an empty envelope — and only that (caller, job) pair is
 * throttled. First reads and reads after the window keep the original refresh semantics.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { GetTaskRequest, TaskState } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';
import { testCapacity } from './capacity-fixture.js';
import { gatewayInvoke } from '../bin/rsi.js';
import { buildGatewayServiceManifest, serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APreflightInput, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

const POLLING_WINDOW_MS = 30_000;
const FRESH_HEADER = 'x-1agents-query-fresh';

type JsonSchema = Record<string, unknown>;
const jsonType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
/** Same small Draft 2020-12 subset validator used by the gateway manifest contract tests. */
function validateReturns(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  const declared = schema.type;
  if (declared !== undefined) {
    const allowed = (Array.isArray(declared) ? declared : [declared]).map(String);
    const actual = jsonType(value);
    const accepted = allowed.some(candidate => candidate === actual
      || (candidate === 'integer' && actual === 'number' && Number.isInteger(value)));
    if (!accepted) return [`${path}: expected ${allowed.join(' | ')}, got ${actual}`];
  }
  if (Array.isArray(schema.enum)
    && !schema.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'number' && typeof schema.minimum === 'number' && value < schema.minimum) {
    errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`);
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = (schema.anyOf as JsonSchema[]).some(branch => validateReturns(branch, value, path).length === 0);
    if (!matched) errors.push(`${path}: does not match anyOf`);
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => errors.push(...validateReturns(schema.items as JsonSchema, item, `${path}[${index}]`)));
  }
  if (jsonType(value) === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(record, name) || record[name] === undefined) errors.push(`${path}.${name}: required`);
    }
    for (const [name, child] of Object.entries(properties)) {
      if (Object.hasOwn(record, name) && record[name] !== undefined) {
        errors.push(...validateReturns(child, record[name], `${path}.${name}`));
      }
    }
    const extra = schema.additionalProperties;
    if (extra === false) {
      for (const name of Object.keys(record)) if (!Object.hasOwn(properties, name)) errors.push(`${path}.${name}: not allowed`);
    } else if (extra && typeof extra === 'object') {
      for (const name of Object.keys(record)) {
        if (!Object.hasOwn(properties, name)) errors.push(...validateReturns(extra as JsonSchema, record[name], `${path}.${name}`));
      }
    }
  }
  return errors;
}

class Backend implements A2ABackend {
  readonly runs: Array<{ finish: (result: A2ARunResult) => void }> = [];
  async preflight(input: A2APreflightInput) {
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `session-${Math.random()}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, _prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve())); server.closeAllConnections(); await done;
}
async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await operation(); if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('polling-reminder test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'execution-gateway-polling-')), backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(server);
  const token = 'test-token';
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token });
  let clock = Date.now();
  const served = await serveA2AGateway({ stateDirectory: join(root, 'client'), port: 0, storageBackend: 'json',
    remotes: { local: { url, token } }, pollIntervalMs: 60_000 }, { report: false, now: () => clock });
  t.after(async () => {
    await served.close(); await host.close(); await stop(server); await rm(root, { recursive: true, force: true });
  });
  const client = await new ClientFactory().createFromUrl(url);
  const auth = { serviceParameters: { Authorization: `Bearer ${token}` } };
  async function request(method: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ method, params }) });
    const body = await response.json() as any;
    return { status: response.status, body };
  }
  async function invoke(method: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
    const { status, body } = await request(method, params, headers);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  }
  const submit = async (originSessionId: string, prompt: string) => await served.gateway.invoke('execution_submit', {
    originSessionId, targetId: 'host:local', input: { cwd: '/project', prompt, agentPreset: 'standard' },
  }) as any;
  return { root, backend, served, client, auth, request, invoke, submit, advance: (ms: number) => { clock += ms; } };
}

/** Read the host directly (not through the gateway) so the ledger state can legitimately lag behind it. */
async function hostTaskState(f: Awaited<ReturnType<typeof fixture>>, taskId: string): Promise<number | undefined> {
  const task = await f.client.getTask(GetTaskRequest.fromJSON({ id: taskId }), f.auth);
  return task.status?.state;
}

test('a repeated external execution_get within 30s is short-circuited with a friendly async reminder and current state', async t => {
  const f = await fixture(t);
  const first = await f.submit('root', 'first task');
  await until(async () => f.backend.runs.length, n => n === 1);
  const jobId = String(first.jobId);

  const initial = await f.invoke('execution_get', { originSessionId: 'root', jobId });
  assert.equal(initial.executionStatus, 'working');
  assert.equal(initial.pollingReminder, undefined);

  // The remote task has completed, but the gateway has not pulled it yet. The second query inside the
  // window must return the ledger snapshot (not an empty object) and must not refresh from the host.
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'first result' });
  await until(() => hostTaskState(f, first.taskId), state => state === TaskState.TASK_STATE_COMPLETED);

  const repeated = await f.invoke('execution_get', { originSessionId: 'root', jobId });
  assert.equal(repeated.jobId, jobId);
  assert.equal(repeated.executionStatus, 'working');
  assert.equal(typeof repeated.resultSummary, 'string');
  assert.equal(repeated.pollingReminder.throttled, true);
  assert.equal(repeated.pollingReminder.windowMs, POLLING_WINDOW_MS);
  assert.ok(repeated.pollingReminder.retryAfterMs > 0 && repeated.pollingReminder.retryAfterMs <= POLLING_WINDOW_MS);
  assert.match(repeated.pollingReminder.message, /异步/);
  assert.match(repeated.pollingReminder.message, /不阻塞/);
  assert.match(repeated.pollingReminder.message, /主动提醒/);
  assert.match(repeated.pollingReminder.message, /30 秒/);
  // The additive field is allowed by the published open top-level returns schema.
  const returns = buildGatewayServiceManifest(f.served.port).methods.execution_get!.returns! as JsonSchema;
  assert.deepEqual(validateReturns(returns, repeated), []);

  // A short-circuited read still clears the job's reconcile backoff, like any explicit read.
  const internals = f.served.gateway as unknown as {
    refreshBackoff: Map<string, unknown>; executionQuerySeenAt: Map<string, number>;
    rememberExecutionQuery: (originSessionId: string, jobId: string) => void;
  };
  const backoffKey = `local:${first.taskId}`;
  internals.refreshBackoff.set(backoffKey, { failures: 1, nextAt: 1e15, stuckSince: 0 });
  const repeatedWithBackoff = await f.invoke('execution_get', { originSessionId: 'root', jobId });
  assert.equal(repeatedWithBackoff.pollingReminder?.throttled, true);
  assert.equal(internals.refreshBackoff.has(backoffKey), false);

  // The legacy A2A read uses the same (caller, unified job) window: it is short-circuited too and
  // carries the same reminder plus a non-empty current task snapshot.
  const legacy = await f.invoke('remote_agent_get', { originSessionId: 'root', remote: 'local', taskId: first.taskId });
  assert.equal(legacy.jobId, jobId);
  assert.equal(legacy.pollingReminder?.throttled, true);
  assert.equal(legacy.state, 'TASK_STATE_WORKING');

  // Just after the window the route behaves as before: it refreshes and returns the completed result
  // without the reminder, and that query starts a fresh window.
  f.advance(POLLING_WINDOW_MS);
  const expired = await f.invoke('execution_get', { originSessionId: 'root', jobId });
  assert.equal(expired.executionStatus, 'completed');
  assert.equal(expired.resultSummary, 'first result');
  assert.equal(expired.pollingReminder, undefined);

  const freshWindow = await f.invoke('execution_get', { originSessionId: 'root', jobId });
  assert.equal(freshWindow.pollingReminder?.throttled, true);
  assert.equal(freshWindow.executionStatus, 'completed');
});

test('the 30s window is scoped to caller+job: other tasks and other callers keep their normal first read', async t => {
  const f = await fixture(t);
  const a = await f.submit('root', 'task a');
  const b = await f.submit('root', 'task b');
  const c = await f.submit('other', 'task c');
  await until(async () => f.backend.runs.length, n => n === 3);
  // Map each backend run to its job by prompt order: the hosts finish them below.
  const state = await f.invoke('execution_get', { originSessionId: 'root', jobId: a.jobId });
  assert.equal(state.pollingReminder, undefined);
  const secondA = await f.invoke('execution_get', { originSessionId: 'root', jobId: a.jobId });
  assert.equal(secondA.pollingReminder?.throttled, true);

  const firstB = await f.invoke('execution_get', { originSessionId: 'root', jobId: b.jobId });
  assert.equal(firstB.executionStatus, 'working');
  assert.equal(firstB.pollingReminder, undefined);
  const firstC = await f.invoke('execution_get', { originSessionId: 'other', jobId: c.jobId });
  assert.equal(firstC.executionStatus, 'working');
  assert.equal(firstC.pollingReminder, undefined);

  // The other task/caller reads each opened their own window; repeating those is now their throttle.
  assert.equal((await f.invoke('execution_get', { originSessionId: 'root', jobId: b.jobId })).pollingReminder?.throttled, true);
  assert.equal((await f.invoke('execution_get', { originSessionId: 'other', jobId: c.jobId })).pollingReminder?.throttled, true);
  // A different caller naming the first caller's job is still rejected by the existing scope check.
  await assert.rejects(() => f.invoke('execution_get', { originSessionId: 'other', jobId: a.jobId }), /Job not found in origin scope/);
});

test('the RSI fresh-query bypass keeps observing terminal state through /invoke with a 60s background poll interval', async t => {
  const f = await fixture(t);
  const first = await f.submit('root', 'rsi polling task');
  await until(async () => f.backend.runs.length, n => n === 1);
  const query = { originSessionId: 'root', jobId: first.jobId };
  // The normal task query opens a 30s window...
  const initial = await f.invoke('execution_get', query);
  assert.equal(initial.executionStatus, 'working');

  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'rsi terminal result' });
  await until(() => hostTaskState(f, first.taskId), state => state === TaskState.TASK_STATE_COMPLETED);

  // ...but the RSI CLI's `/invoke` polls send the explicit fresh-query header and see the terminal
  // state immediately; the fixture's 60s reconcile interval deliberately cannot have helped.
  const rsiInvoke = gatewayInvoke(`http://127.0.0.1:${f.served.port}`);
  let polled = await rsiInvoke('execution_get', query) as any;
  while (polled.executionStatus !== 'completed') polled = await rsiInvoke('execution_get', query) as any;
  assert.equal(polled.resultSummary, 'rsi terminal result');
  assert.equal(polled.pollingReminder, undefined);
  const again = await rsiInvoke('execution_get', query) as any;
  assert.equal(again.executionStatus, 'completed');
  assert.equal(again.pollingReminder, undefined);

  // Bypass reads did not consume/reset the normal task-query window: a normal read is still the
  // throttled branch and returns the freshly observed ledger state with the friendly reminder.
  const normal = await f.invoke('execution_get', query);
  assert.equal(normal.executionStatus, 'completed');
  assert.equal(normal.pollingReminder?.throttled, true);
});

test('a failed first refresh does not open the 30s window, so the next query can retry immediately', async t => {
  const f = await fixture(t);
  const first = await f.submit('root', 'failed refresh task');
  await until(async () => f.backend.runs.length, n => n === 1);
  const query = { originSessionId: 'root', jobId: first.jobId };
  const gateway = f.served.gateway as unknown as { refresh: (...args: unknown[]) => Promise<unknown> };
  const original = gateway.refresh;
  let failFirst = true;
  gateway.refresh = async (...args: unknown[]) => {
    if (failFirst) { failFirst = false; throw new Error('simulated refresh failure'); }
    return await original.apply(gateway, args);
  };
  try {
    const failed = await f.request('execution_get', query);
    assert.notEqual(failed.status, 200);

    f.backend.runs[0]!.finish({ outcome: 'completed', text: 'retry result' });
    await until(() => hostTaskState(f, first.taskId), state => state === TaskState.TASK_STATE_COMPLETED);
    const retried = await f.invoke('execution_get', query);
    assert.equal(retried.executionStatus, 'completed');
    assert.equal(retried.resultSummary, 'retry result');
    assert.equal(retried.pollingReminder, undefined);
  } finally {
    gateway.refresh = original;
  }
});

test('the acp-service rsi CLI marks its HTTP gateway calls with the fresh-query bypass header', async t => {
  let seen: string | undefined;
  const server = createServer((req, res) => {
    seen = typeof req.headers[FRESH_HEADER] === 'string' ? req.headers[FRESH_HEADER] : undefined;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const url = await listen(server);
  t.after(() => stop(server));
  const invoke = gatewayInvoke(url);
  assert.deepEqual(await invoke('execution_get', { originSessionId: 'rsi', jobId: 'job-x' }), { ok: true });
  assert.equal(seen, '1');
});

test('the in-memory polling window stays hard-bounded under a burst of unique jobs', async t => {
  const f = await fixture(t);
  const internals = f.served.gateway as unknown as {
    executionQuerySeenAt: Map<string, number>;
    rememberExecutionQuery: (originSessionId: string, jobId: string) => void;
  };
  for (let index = 0; index < 3000; index += 1) internals.rememberExecutionQuery('burst-origin', `burst-job-${index}`);
  assert.ok(internals.executionQuerySeenAt.size <= 2048, `expected a bounded map, got ${internals.executionQuerySeenAt.size}`);
  assert.ok(internals.executionQuerySeenAt.has(JSON.stringify(['burst-origin', 'burst-job-2999'])), 'the newest window entry is kept');
});
