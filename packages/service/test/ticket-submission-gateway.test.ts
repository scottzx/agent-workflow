/**
 * P1-6 gateway single-B: ticket_submission projection, idempotency, submission_update subscribe event,
 * reviewer_session_bind authorization.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class Backend implements A2ABackend {
  async preflight(input: A2APreflightInput) {
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? 'exec-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, _prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((_resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      if (options.signal.aborted) abort();
    });
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function rpc(base: string, method: string, params: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ticket-submission-gw-'));
  const projectRoot = join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const bridge = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const remoteUrl = await listen(bridge);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: remoteUrl,
    stateDirectory: join(root, 'host'), token: 'host-token' });
  const served = await serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0,
    remotes: { local: { url: remoteUrl, token: 'host-token' } },
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
    workbench: { projectRoot: root }, pollIntervalMs: 60_000,
  }, { report: false });
  t.after(async () => {
    await served.close();
    await host.close();
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const origin = 'session-pm';
  return { served, projectRoot, base: `http://127.0.0.1:${served.port}`, origin };
}

async function bindPm(served: Awaited<ReturnType<typeof serveA2AGateway>>, origin: string, projectRoot: string) {
  await served.gateway.invoke('session_bind', { originSessionId: origin, host: 'dsh-local', sessionId: origin });
  await served.gateway.invoke('session_capability_declare', { originSessionId: origin, host: 'dsh-local', sessionId: origin,
    capabilities: { pm: true, resident: false, homeCwd: projectRoot } });
}

test('manifest advertises ticket_submission_get and submission_update subscription event', async t => {
  const { base } = await fixture(t);
  const manifest = await (await fetch(`${base}/manifest`)).json() as { methods: Record<string, { parameters?: any }> };
  assert.ok(manifest.methods.ticket_submission_get);
  assert.ok(manifest.methods.reviewer_session_bind);
  const eventsEnum = manifest.methods.notification_subscribe?.parameters?.properties?.events?.items?.enum ?? [];
  assert.ok(eventsEnum.includes('submission_update'));
});

test('ticket_submit records submission revision and clientRequestId idempotency', async t => {
  const { base, origin, served, projectRoot } = await fixture(t);
  await bindPm(served, origin, projectRoot);
  const submitJob = await rpc(base, 'execution_submit', {
    originSessionId: origin, targetId: 'host:local', title: 'ticket-submission-fixture',
    input: { cwd: projectRoot, prompt: 'fixture', agentPreset: 'standard' }, clientRequestId: 'fixture-job-1',
  });
  assert.equal(submitJob.status, 200, JSON.stringify(submitJob.body));
  const jobId = submitJob.body.jobId as string;
  const execAttempt = submitJob.body.attemptId as string;
  const execSession = submitJob.body.sessionId as string;
  await rpc(base, 'ticket_open', {
    originSessionId: origin, jobId, roleId: 'worker', caseId: 'case-1',
    selfChecks: [{ id: 'A1', kind: 'self', severity: 'must', rule: 'done', recheckOnRevision: false }],
  });
  await rpc(base, 'ticket_self_check', {
    jobId, attemptId: execAttempt, sessionId: execSession, checkId: 'A1', status: 'pass', note: 'verified',
  });
  const first = await rpc(base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, clientRequestId: 'submit-1',
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'ready_for_review');
  const projection = await rpc(base, 'ticket_submission_get', { originSessionId: origin, jobId });
  assert.equal(projection.status, 200);
  assert.equal(projection.body.history.length, 1);
  assert.equal(projection.body.latest.revision, 1);
  assert.equal(projection.body.latest.source, 'worker');
  assert.equal(projection.body.userGuidanceProvenance, 'session_asserted');
  await rpc(base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, clientRequestId: 'submit-1',
  });
  const projection2 = await rpc(base, 'ticket_submission_get', { originSessionId: origin, jobId });
  assert.equal(projection2.body.history.length, 1);
});

test('reviewer_session_bind rejects unrelated origin', async t => {
  const { base, origin, served, projectRoot } = await fixture(t);
  await bindPm(served, origin, projectRoot);
  const submitJob = await rpc(base, 'execution_submit', {
    originSessionId: origin, targetId: 'host:local', title: 'reviewer-bind',
    input: { cwd: projectRoot, prompt: 'x', agentPreset: 'standard' }, clientRequestId: 'fixture-job-2',
  });
  assert.equal(submitJob.status, 200);
  const jobId = submitJob.body.jobId as string;
  const denied = await rpc(base, 'reviewer_session_bind', {
    originSessionId: origin, jobId, bindByOriginSessionId: 'stranger',
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(denied.status, 403);
  const allowed = await rpc(base, 'reviewer_session_bind', {
    originSessionId: origin, jobId, bindByOriginSessionId: origin,
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(allowed.status, 200);
  const got = await rpc(base, 'reviewer_session_get', { originSessionId: origin, jobId });
  assert.equal(got.body.bound, true);
  assert.equal(got.body.binding.reviewerSessionId, 'reviewer-1');
});
