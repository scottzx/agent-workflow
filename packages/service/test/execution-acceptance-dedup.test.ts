/**
 * P1-5 — the business-acceptance dedup contract as a CALLER sees it over the real HTTP boundary.
 *
 * The same verdict for (jobId, attemptId, resultRevision, resultDigest) is an idempotent replay; a
 * different verdict for that key is a structured conflict that the EXISTING gateway error bridge
 * maps to HTTP 409; and `pending` is a provisional process event that never enters `acceptances`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

const ORIGIN = 'p1-5-origin';
const WORKBENCH_TOKEN = 'test-host-token';

/** An A2A remote that parks every turn so the test controls when a round finishes. */
class RemoteBackend implements A2ABackend {
  readonly runs: { prompt: string; finish: (result: A2ARunResult) => void }[] = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `remote-${this.runs.length}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ prompt, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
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
async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean, label = 'condition'): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = await operation(); if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`P1-5 test ${label} deadline exceeded`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'p15-gw-'));
  const backend = new RemoteBackend();
  const remoteServer = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') remote.cardHandler(req, res);
    else void remote.handler(req, res);
  });
  const remoteUrl = await listen(remoteServer);
  const remote = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl,
    stateDirectory: join(root, 'remote'), token: 'remote-token', defaultAgentPreset: 'coding' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json',
    remotes: { remote: { url: remoteUrl, token: 'remote-token' } },
    workbench: { token: WORKBENCH_TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
    pollIntervalMs: 50,
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await served.close(); } catch { /* already closed */ }
    await remote.close();
    await stop(remoteServer);
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${served.port}`;
  const invoke = async (method: string, params: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  return { backend, invoke, reconcile: async () => { await (served.gateway as any).reconcile(); } };
}

test('P1-5 over HTTP: a replayed verdict is idempotent, a contradiction is 409, and pending is not an acceptance', async t => {
  const f = await fixture(t);
  const submitted = await f.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'host:remote',
    input: { cwd: '/project', prompt: 'deliver the package', agentPreset: 'standard' } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const jobId = submitted.body.jobId as string;
  await until(async () => f.backend.runs.length, count => count === 1, 'remote run parked');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'package v1' });
  const completed = await until(async () => {
    await f.reconcile();
    return f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  }, item => item.body?.executionStatus === 'completed', 'job completed');
  const { resultRevision, resultDigest, currentAttemptId } = completed.body;
  assert.ok(resultRevision && resultDigest && currentAttemptId);
  const review = { originSessionId: ORIGIN, jobId, attemptId: currentAttemptId, resultRevision, resultDigest,
    reviewStatus: 'accepted', decidedBy: { kind: 'coach', agent: 'claude-code', sessionId: 'coach-1' } };

  const pending = await f.invoke('execution_review', { ...review, reviewStatus: 'pending' });
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  let view = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  assert.deepEqual(view.body.acceptanceHistory, [], 'pending never enters acceptances');

  const accepted = await f.invoke('execution_review', review);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const replay = await f.invoke('execution_review', review);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, accepted.body, 'the replay returns the original record');
  view = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  assert.equal(view.body.acceptanceHistory.length, 1, 'exactly one acceptance for the version');

  const conflict = await f.invoke('execution_review', { ...review, reviewStatus: 'changes_requested' });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error, 'conflict');
  view = await f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  assert.equal(view.body.acceptanceHistory.length, 1, 'the refused verdict changed nothing');
  assert.equal(view.body.businessAcceptance.reviewStatus, 'accepted');
});
