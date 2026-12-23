/**
 * P1 gateway integration: frozen dispatch policy / policyDigest, declared vs actual routing,
 * acceptance idempotency & 409 envelopes, SQLite extra_json round-trip, NUL preservation.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Task } from '@a2a-js/sdk';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import { buildRowValues, gatewayTable, rowMapKey } from '../src/a2a/sqlite-schema.js';
import { openGatewaySqlite } from '../src/a2a/sqlite-db.js';
import { freezeGatewayDispatchPolicy, policyDigestOf } from '../src/a2a/dispatch-policy.js';
import { DISPATCH_POLICY_SLOT_SOURCES, computeDispatchPolicyDigest } from '../src/execution/dispatch-policy.js';
import { caseKey } from '../src/execution/cases.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

const ORIGIN = 'p1-integration-origin';
const WORKBENCH_TOKEN = 'test-host-token';
const PRIMARY = { provider: 'magpie', model: 'group/deepseek-v4.1', deliveryMode: 'workspace_git' as const, family: 'deepseek' };
const FALLBACK = { provider: 'magpie', model: 'group/grok', deliveryMode: 'workspace_git' as const, family: 'grok' };

class CompletingBackend implements A2ABackend {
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
    if (Date.now() > deadline) throw new Error(`P1 integration ${label} deadline exceeded`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** Real HTTP /invoke boundary over a SQLite-backed gateway with a mock A2A client. */
async function fixture(t: TestContext, failures: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'p1-integration-'));
  const backend = new CompletingBackend();
  const remoteServer = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') remote.cardHandler(req, res);
    else void remote.handler(req, res);
  });
  const remoteUrl = await listen(remoteServer);
  const remote = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl,
    stateDirectory: join(root, 'remote'), token: 'remote-token', defaultAgentPreset: 'coding' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'sqlite',
    remotes: { remote: { url: remoteUrl, token: 'remote-token' } },
    workbench: { token: WORKBENCH_TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户' },
    pollIntervalMs: 50,
  };
  const served = await serveA2AGateway(config, { report: false });
  const gateway = served.gateway as any;
  gateway.reconcile = async () => {};
  const sent: any[] = [];
  gateway.client = async () => ({ sendMessage: async (request: any) => {
    sent.push(request);
    const failure = failures.shift();
    return Task.fromJSON({ id: `task-${sent.length}`, contextId: `ctx-${sent.length}`,
      status: failure
        ? { state: 'TASK_STATE_FAILED', message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: failure }] } }
        : { state: 'TASK_STATE_COMPLETED', message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'package v1' }] } } });
  } });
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
  const slot = { primary: PRIMARY, fallbacks: [FALLBACK], fallbackOn: ['http_429'], maxFallbackDurationMs: 60_000 };
  const submit = (overrides: Record<string, unknown> = {}) => invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: `p1-${sent.length}-${Math.random()}`,
    input: { cwd: '/project', prompt: 'deliver the package', agentPreset: 'standard',
      routingFallback: { slot }, ...overrides },
  });
  return { root, backend, sent, invoke, submit, slot, dbPath: join(root, 'gateway', 'gateway.sqlite') };
}

test('R1/R3: one policyDigest across prepare, declared and actual routing with orthogonal slotSource/routeSource', async t => {
  const f = await fixture(t, ['HTTP_429']);
  const submitted = await f.submit();
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(f.sent.length, 2, 'the fallback hop ran');

  const job = f.invoke.bind(null, 'execution_get');
  const view = await job({ originSessionId: ORIGIN, jobId: submitted.body.jobId });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const attempt = view.body.attempts.at(-1);
  assert.equal(view.body.dispatchPolicy.slotSource, 'fallback');
  assert.equal(view.body.dispatchPolicy.slot.fallbacks.length, 1);
  assert.equal(attempt.dispatchPolicy.policyDigest, view.body.dispatchPolicy.policyDigest);
  assert.equal(attempt.routing.policyDigest, view.body.dispatchPolicy.policyDigest);
  assert.equal(attempt.routing.routeSource, 'actual');
  assert.equal(attempt.routing.selected.model, FALLBACK.model, 'accept promotes the fallback that actually ran');
  assert.equal(attempt.routing.fallbacks[0].trigger, 'http_429');
  assert.equal(computeDispatchPolicyDigest(attempt.dispatchPolicy), attempt.dispatchPolicy.policyDigest);
  assert.equal(policyDigestOf(attempt.dispatchPolicy), attempt.routing.policyDigest);

  const events = (await f.invoke('execution_events', { originSessionId: ORIGIN, jobId: submitted.body.jobId })).body.events;
  const declared = events.find((event: any) => event.type === 'attempt.routing_declared');
  const actual = events.find((event: any) => event.type === 'attempt.routing_actual');
  assert.ok(declared && actual, 'both declared and actual audit events exist');
  assert.ok(declared.sequence < actual.sequence, 'declared is recorded after prepare and before accept promotion');
  assert.equal(declared.data.routing.policyDigest, attempt.dispatchPolicy.policyDigest);
  assert.equal(declared.data.routing.routeSource, 'declared');
  assert.equal(declared.data.routing.selected.model, PRIMARY.model, 'declared uses initialPick');
  assert.equal(actual.data.routing.routeSource, 'actual');
  assert.deepEqual(DISPATCH_POLICY_SLOT_SOURCES, ['explicit', 'routing', 'fallback', 'default']);
});

test('R1: legacy dispatch without a policy leaves both carriers free of policyDigest', async t => {
  const f = await fixture(t);
  const submitted = await f.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-legacy',
    input: { cwd: '/project', prompt: 'plain dispatch', agentPreset: 'oneagents-acp' },
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.body.jobId })).body;
  assert.equal(view.dispatchPolicy, undefined);
  for (const attempt of view.attempts) {
    assert.equal(attempt.dispatchPolicy, undefined);
    if (attempt.routing) {
      assert.equal(attempt.routing.policyDigest, undefined, 'no empty string or fabricated digest on routing');
      assert.notEqual(attempt.routing.policyDigest, '');
    }
  }
});

test('R3: a changed frozen policy on execution_continue is a POLICY_CONFLICT 409 naming replacesJobRef', async t => {
  const f = await fixture(t);
  const first = await f.submit();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const samePolicy = await f.invoke('execution_continue', {
    originSessionId: ORIGIN, jobId: first.body.jobId, clientRequestId: 'p1-continue-same',
    input: { cwd: '/project', prompt: 'second round', agentPreset: 'standard', routingFallback: { slot: f.slot } },
  });
  // Same frozen policy: prepare still accepts the continue (the remote may reject for other reasons).
  assert.notEqual(samePolicy.body.error, 'POLICY_CONFLICT', JSON.stringify(samePolicy.body));

  const changed = await f.invoke('execution_continue', {
    originSessionId: ORIGIN, jobId: first.body.jobId, clientRequestId: 'p1-continue-changed',
    input: { cwd: '/project', prompt: 'second round', agentPreset: 'standard',
      routingFallback: { slot: { ...f.slot, primary: FALLBACK, fallbacks: [PRIMARY] } } },
  });
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
  assert.equal(changed.body.error, 'POLICY_CONFLICT');
  assert.match(changed.body.message, /replacesJobRef/);
  assert.match(changed.body.message, /new job/i);
  const view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: first.body.jobId })).body;
  assert.equal(view.dispatchPolicy.policyDigest, computeDispatchPolicyDigest(view.dispatchPolicy),
    'the original Job policy was never replaced');
});

test('M1: a policy-bound submit/continue replayed under one clientRequestId stays idempotent', async t => {
  const f = await fixture(t);
  const submitParams = {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-m1-submit',
    input: { cwd: '/project', prompt: 'deliver the package', agentPreset: 'standard', routingFallback: { slot: f.slot } },
  };
  const first = await f.invoke('execution_submit', submitParams);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(first.body.attemptId, 'the first submit persisted an attempt');

  // The retry runs through the gateway's EARLY replay (before target resolution/policy freezing).
  const replay = await f.invoke('execution_submit', submitParams);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.jobId, first.body.jobId, 'the same clientRequestId replays the same Job');
  assert.equal(replay.body.attemptId, first.body.attemptId, 'the same clientRequestId replays the same Attempt');
  assert.equal(f.sent.length, 1, 'the early replay never contacts the provider again');

  const continueParams = {
    originSessionId: ORIGIN, jobId: first.body.jobId, clientRequestId: 'p1-m1-continue',
    input: { cwd: '/project', prompt: 'second round', agentPreset: 'standard', routingFallback: { slot: f.slot } },
  };
  const firstContinue = await f.invoke('execution_continue', continueParams);
  assert.equal(firstContinue.status, 200, JSON.stringify(firstContinue.body));
  const replayContinue = await f.invoke('execution_continue', continueParams);
  assert.equal(replayContinue.status, 200, JSON.stringify(replayContinue.body));
  assert.equal(replayContinue.body.jobId, firstContinue.body.jobId);
  assert.equal(replayContinue.body.attemptId, firstContinue.body.attemptId);
  assert.equal(f.sent.length, 2, 'the continue early replay never contacts the provider again');

  // The same clientRequestId with a DIFFERENT policy still conflicts.
  const changed = await f.invoke('execution_submit', {
    ...submitParams,
    input: { ...submitParams.input, routingFallback: { slot: { ...f.slot, primary: FALLBACK, fallbacks: [PRIMARY] } } },
  });
  assert.notEqual(changed.status, 200, 'a changed policy under one clientRequestId is refused');
  assert.ok(changed.body.error === 'POLICY_CONFLICT'
    || /conflicts with an existing request/i.test(String(changed.body.error ?? changed.body.message)), JSON.stringify(changed.body));
  assert.match(String(changed.body.error ?? changed.body.message), /replacesJobRef/,
    'the refusal names the way out for a policy-bound request');

  // The legacy no-policy dispatch keeps its plain idempotency.
  const legacyParams = {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-m1-legacy',
    input: { cwd: '/project', prompt: 'plain dispatch', agentPreset: 'oneagents-acp' },
  };
  const legacyFirst = await f.invoke('execution_submit', legacyParams);
  assert.equal(legacyFirst.status, 200, JSON.stringify(legacyFirst.body));
  const legacyReplay = await f.invoke('execution_submit', legacyParams);
  assert.equal(legacyReplay.status, 200, JSON.stringify(legacyReplay.body));
  assert.equal(legacyReplay.body.attemptId, legacyFirst.body.attemptId);
});

test('S2: the peer decision is bound into the frozen policy and its digest', async t => {
  const f = await fixture(t);
  const peerEndpoint = { provider: 'magpie', model: 'group/claude', deliveryMode: 'workspace_git' as const, family: 'claude' };
  const declared = await f.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-s2-peer',
    input: { cwd: '/project', prompt: 'deliver the package', agentPreset: 'standard',
      routingFallback: { slot: f.slot, peerActualEndpoint: peerEndpoint } },
  });
  assert.equal(declared.status, 200, JSON.stringify(declared.body));
  const view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: declared.body.jobId })).body;
  assert.equal(view.dispatchPolicy.peer.source, 'peerActualEndpoint', 'a declared peer endpoint is a peer decision');
  assert.equal(view.dispatchPolicy.peer.endpoint.model, 'group/claude');
  assert.equal(view.dispatchPolicy.peer.endpoint.family, 'claude');

  // A different peer decision under the same slot is a different policy: the digest must change.
  const otherPeer = await f.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-s2-peer-other',
    input: { cwd: '/project', prompt: 'deliver the package', agentPreset: 'standard',
      routingFallback: { slot: f.slot, peerActualEndpoint: { provider: 'magpie', model: 'group/gpt-5', deliveryMode: 'workspace_git' } } },
  });
  assert.equal(otherPeer.status, 200, JSON.stringify(otherPeer.body));
  assert.notEqual(otherPeer.body.dispatchPolicy.policyDigest, view.dispatchPolicy.policyDigest,
    'the peer decision is part of the policy digest');

  // A pinned route with a named peer binds the VERIFIED peer route as well.
  const worker = await f.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-s2-worker',
    input: { cwd: '/project', prompt: 'worker round', agentPreset: 'standard', routingFallback: { slot: f.slot } },
  });
  assert.equal(worker.status, 200, JSON.stringify(worker.body));
  const reviewer = await f.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:remote', clientRequestId: 'p1-s2-reviewer',
    input: { cwd: '/project', prompt: 'reviewer round', agentPreset: 'standard',
      provider: 'magpie', model: 'group/claude', peerJobId: worker.body.jobId },
  });
  assert.equal(reviewer.status, 200, JSON.stringify(reviewer.body));
  const reviewerView = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId: reviewer.body.jobId })).body;
  assert.equal(reviewerView.dispatchPolicy.slotSource, 'explicit');
  assert.equal(reviewerView.dispatchPolicy.peer.source, 'peerJobId');
  assert.equal(reviewerView.dispatchPolicy.peer.endpoint.model, PRIMARY.model, 'the verified peer route is frozen');
});

test('S3: remote_agent_message inherits the frozen policy of the job it continues', async t => {
  const f = await fixture(t);
  const spawned = await f.invoke('remote_agent_spawn', {
    originSessionId: ORIGIN, remote: 'remote', cwd: '/project', prompt: 'first round',
    agentPreset: 'standard', provider: 'magpie', model: 'group/deepseek-v4.1',
  });
  assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
  const jobId = spawned.body.jobId as string;
  const taskId = spawned.body.taskId as string;
  assert.ok(jobId && taskId);
  const firstView = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId })).body;
  assert.equal(firstView.dispatchPolicy.slotSource, 'explicit');
  const policyDigest = firstView.dispatchPolicy.policyDigest as string;

  const message = await f.invoke('remote_agent_message', {
    originSessionId: ORIGIN, remote: 'remote', taskId, prompt: 'second round',
  });
  assert.equal(message.status, 200, JSON.stringify(message.body));
  const view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId })).body;
  assert.equal(view.dispatchPolicy.policyDigest, policyDigest, 'the job keeps its frozen policy');
  const attempts = view.attempts as Array<{ dispatchPolicy?: { policyDigest: string }; routing?: { policyDigest?: string } }>;
  assert.equal(attempts.length, 2, 'the message opened a second round');
  assert.equal(attempts.at(-1)!.dispatchPolicy?.policyDigest, policyDigest, 'the new attempt inherits the policy');
  assert.equal(attempts.at(-1)!.routing?.policyDigest, policyDigest, 'the new attempt carries the policy digest');

  // An explicit route change under a policy-bound job is refused with the replacesJobRef hint.
  const switched = await f.invoke('remote_agent_message', {
    originSessionId: ORIGIN, remote: 'remote', taskId, prompt: 'switch the model',
    provider: 'magpie', model: 'group/claude',
  });
  assert.equal(switched.status, 409, JSON.stringify(switched.body));
  assert.equal(switched.body.error, 'POLICY_CONFLICT');
  assert.match(switched.body.message, /replacesJobRef/);
});

test('R7: SQLite extra_json round-trips dispatchPolicy and routing_json round-trips actual routing', async t => {
  const f = await fixture(t);
  const submitted = await f.submit();
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const jobId = submitted.body.jobId as string;
  const attemptId = submitted.body.attemptId as string;
  const digest = submitted.body.dispatchPolicy.policyDigest as string;
  assert.equal(submitted.body.routing.policyDigest, digest);

  const db = openGatewaySqlite(f.dbPath, { readOnly: true, securePermissions: false });
  try {
    const jobRow = db.get('SELECT extra_json FROM ledger_jobs WHERE job_id = ? AND partition = ?', jobId, 'hot')!;
    const attemptRow = db.get('SELECT extra_json, routing_json FROM ledger_attempts WHERE attempt_id = ? AND partition = ?', attemptId, 'hot')!;
    const jobExtra = JSON.parse(String(jobRow.extra_json));
    const attemptExtra = JSON.parse(String(attemptRow.extra_json));
    assert.equal(jobExtra.dispatchPolicy.policyDigest, digest, 'Job dispatchPolicy lives in extra_json');
    assert.equal(attemptExtra.dispatchPolicy.policyDigest, digest, 'Attempt dispatchPolicy copy lives in extra_json');
    assert.equal(jobExtra.dispatchPolicy.slotSource, 'fallback');
    const routing = JSON.parse(String(attemptRow.routing_json));
    assert.equal(routing.policyDigest, digest, 'actual routing digest lives in routing_json');
    assert.equal(routing.routeSource, 'actual');
  } finally { db.close(); }

  // R10: NUL byte preservation in ledger case keys (cases.ts caseKey + SQLite external key encoding).
  const key = caseKey(ORIGIN, 'case-1');
  assert.equal(key, `${ORIGIN}\u0000case-1`);
  const spec = gatewayTable('ledger_cases');
  const record = { caseId: 'case-1', originSessionId: ORIGIN, goal: 'ship' };
  const values = buildRowValues(spec, record, { externalKey: key });
  const row: Record<string, unknown> = {};
  spec.columns.forEach((column, index) => { row[column.name] = values[index]; });
  row.extra_json = values[spec.columns.length + 1];
  assert.equal(rowMapKey(spec, row), key, 'the NUL byte survives SQLite external-key encoding');
  assert.equal(JSON.parse(String(row.extra_json)).goal, 'ship');
});

test('R3/P1-5: execution_review clientRequestId, idempotency, conflict 409 and pending process-only', async t => {
  const f = await fixture(t);
  const submitted = await f.submit();
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const { jobId } = submitted.body;
  const completed = await until(async () => {
    return f.invoke('execution_get', { originSessionId: ORIGIN, jobId });
  }, item => item.body?.executionStatus === 'completed', 'job completed');
  const { resultRevision, resultDigest, currentAttemptId } = completed.body;
  assert.ok(resultRevision && resultDigest && currentAttemptId);
  const review = { originSessionId: ORIGIN, jobId, attemptId: currentAttemptId, resultRevision, resultDigest,
    reviewStatus: 'accepted', clientRequestId: 'review-req-1',
    decidedBy: { kind: 'coach', agent: 'claude-code', sessionId: 'coach-1' } };

  const pending = await f.invoke('execution_review', { ...review, reviewStatus: 'pending' });
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  let view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId })).body;
  assert.deepEqual(view.acceptanceHistory, [], 'pending never enters acceptances');

  const accepted = await f.invoke('execution_review', review);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.clientRequestId, 'review-req-1');
  const replay = await f.invoke('execution_review', review);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, accepted.body, 'same verdict + same clientRequestId is idempotent');

  const conflict = await f.invoke('execution_review', { ...review, reviewStatus: 'changes_requested' });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.error, 'conflict');
  const tokenConflict = await f.invoke('execution_review', { ...review, clientRequestId: 'review-req-2' });
  assert.equal(tokenConflict.status, 409, JSON.stringify(tokenConflict.body));

  view = (await f.invoke('execution_get', { originSessionId: ORIGIN, jobId })).body;
  assert.equal(view.acceptanceHistory.length, 1, 'refused verdicts changed nothing');
  assert.equal(view.businessAcceptance.reviewStatus, 'accepted');
});

test('R1 contract: freezeGatewayDispatchPolicy computes the execution digest exactly once', () => {
  const decision = {
    slotSource: 'routing' as const,
    slot: { primary: PRIMARY, fallbacks: [FALLBACK], fallbackOn: ['http_429' as const], maxFallbackDurationMs: 60_000 },
    initialPick: PRIMARY,
    deliveryMode: 'workspace_git' as const,
    readOnly: false,
    target: { targetId: 'host:remote', configVersion: 1, connectionId: 'remote:remote', connectionVersion: 1 },
  };
  const frozen = freezeGatewayDispatchPolicy(decision);
  assert.equal(frozen.policyDigest, computeDispatchPolicyDigest(frozen));
  assert.equal(frozen.policyDigest, policyDigestOf(frozen));
  assert.equal(policyDigestOf(undefined), undefined);
});
