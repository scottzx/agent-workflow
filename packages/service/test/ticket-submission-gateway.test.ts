/**
 * P1-6 gateway single-B: ticket_submission revisions, idempotency, submission_update subscriber semantic,
 * reviewer_session_bind authorization, and SQLite persistence across restart.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import { assertReviewerBindAuthorized, TicketSubmissionError } from '../src/a2a/ticket-submission-gateway.js';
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
  const startGateway = () => serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0,
    remotes: { local: { url: remoteUrl, token: 'host-token' } },
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
    workbench: { projectRoot: root }, pollIntervalMs: 60_000,
  }, { report: false });
  let served = await startGateway();
  t.after(async () => {
    await served.close();
    await host.close();
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const origin = 'session-pm';
  return {
    root, projectRoot, origin,
    get served() { return served; },
    get base() { return `http://127.0.0.1:${served.port}`; },
    async restart() { await served.close(); served = await startGateway(); },
    async bindPm() {
      await served.gateway.invoke('session_bind', { originSessionId: origin, host: 'dsh-local', sessionId: origin });
      await served.gateway.invoke('session_capability_declare', { originSessionId: origin, host: 'dsh-local', sessionId: origin,
        capabilities: { pm: true, resident: false, homeCwd: projectRoot } });
    },
  };
}

test('manifest stays at the 257,420-byte baseline; P1-6 RPCs stay private and submission_update is a semantic label', async t => {
  const { base } = await fixture(t);
  const manifest = await (await fetch(`${base}/manifest`)).json() as { methods: Record<string, { parameters?: any }> };
  assert.equal(Buffer.byteLength(JSON.stringify(manifest)), 257_420, 'manifest baseline must stay unchanged');
  for (const name of ['ticket_submission_get', 'reviewer_session_bind', 'reviewer_session_get']) {
    assert.equal(Object.hasOwn(manifest.methods, name), false, `${name} must stay a private RPC`);
  }
  const eventsEnum = manifest.methods.notification_subscribe?.parameters?.properties?.events?.items?.enum ?? [];
  assert.equal(eventsEnum.includes('submission_update'), false, 'submission_update is a semantic label, not an event literal');
});

test('ticket_submit records revisions, echoes submission, honors clientRequestId/digest/forceResubmit and survives SQLite restart', async t => {
  const f = await fixture(t);
  await f.bindPm();
  const submitJob = await rpc(f.base, 'execution_submit', {
    originSessionId: f.origin, targetId: 'host:local', title: 'ticket-submission-fixture',
    input: { cwd: f.projectRoot, prompt: 'fixture', agentPreset: 'standard' }, clientRequestId: 'fixture-job-1',
  });
  assert.equal(submitJob.status, 200, JSON.stringify(submitJob.body));
  const jobId = submitJob.body.jobId as string;
  const execAttempt = submitJob.body.attemptId as string;
  const execSession = submitJob.body.sessionId as string;
  await rpc(f.base, 'ticket_open', {
    originSessionId: f.origin, jobId, roleId: 'worker', caseId: 'case-1',
    selfChecks: [{ id: 'A1', kind: 'self', severity: 'must', rule: 'done', recheckOnRevision: false }],
  });
  await rpc(f.base, 'ticket_self_check', {
    jobId, attemptId: execAttempt, sessionId: execSession, checkId: 'A1', status: 'pass', note: 'verified',
  });
  const first = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession,
    clientRequestId: 'submit-1', guidanceMessageId: 'guidance-1', questions: [{ id: 'q1', answer: 'a' }],
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'ready_for_review');
  assert.equal(first.body.submission.revision, 1);
  assert.equal(first.body.submission.event, 'ticket.submitted');
  assert.equal(first.body.submission.source, 'worker');
  assert.equal(first.body.submission.userGuidanceProvenance, 'session_asserted');
  assert.equal(first.body.submission.guidanceMessageId, 'guidance-1');
  const projection = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(projection.status, 200);
  assert.equal(projection.body.history.length, 1);
  assert.equal(projection.body.latest.submissionId, first.body.submission.submissionId);

  // clientRequestId idempotency wins over digest and forceResubmit, including a different payload.
  const mismatch = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, clientRequestId: 'submit-1', forceResubmit: true,
  });
  assert.equal(mismatch.status, 200);
  assert.equal(mismatch.body.submission.submissionId, first.body.submission.submissionId);
  assert.equal((await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId })).body.history.length, 1);

  // Same digest without forceResubmit replays; SQLite restart preserves the ledger.
  await f.restart();
  const digestReplay = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession,
  });
  assert.equal(digestReplay.status, 200);
  assert.equal(digestReplay.body.submission.submissionId, first.body.submission.submissionId);

  const revised = await rpc(f.base, 'ticket_revise', { originSessionId: f.origin, jobId, note: 'please fix' });
  assert.equal(revised.status, 200);
  const resubmitted = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, forceResubmit: true,
  });
  assert.equal(resubmitted.status, 200);
  assert.equal(resubmitted.body.submission.revision, 2);
  assert.equal(resubmitted.body.submission.event, 'ticket.resubmitted');
  const after = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(after.body.history.length, 2);
  assert.equal(after.body.latest.event, 'ticket.resubmitted');
});

test('terminal or closed ticket blocks ticket_submit', async t => {
  const f = await fixture(t);
  await f.bindPm();
  const submitJob = await rpc(f.base, 'execution_submit', {
    originSessionId: f.origin, targetId: 'host:local', title: 'blocked-fixture',
    input: { cwd: f.projectRoot, prompt: 'x', agentPreset: 'standard' }, clientRequestId: 'fixture-job-2',
  });
  const jobId = submitJob.body.jobId as string;
  await rpc(f.base, 'ticket_open', { originSessionId: f.origin, jobId, roleId: 'worker', caseId: 'case-1' });
  await rpc(f.base, 'ticket_close', { originSessionId: f.origin, jobId, status: 'closed' });
  const blocked = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: submitJob.body.attemptId, sessionId: submitJob.body.sessionId,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'blocked');
});

test('reviewer_session_bind authorizes origin/parent only and persists in SQLite', async t => {
  const f = await fixture(t);
  await f.bindPm();
  const submitJob = await rpc(f.base, 'execution_submit', {
    originSessionId: f.origin, targetId: 'host:local', title: 'reviewer-bind',
    input: { cwd: f.projectRoot, prompt: 'x', agentPreset: 'standard' }, clientRequestId: 'fixture-job-3',
  });
  assert.equal(submitJob.status, 200);
  const jobId = submitJob.body.jobId as string;
  const denied = await rpc(f.base, 'reviewer_session_bind', {
    originSessionId: f.origin, jobId, bindByOriginSessionId: 'stranger',
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(denied.status, 403);
  const allowed = await rpc(f.base, 'reviewer_session_bind', {
    originSessionId: f.origin, jobId, bindByOriginSessionId: f.origin,
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(allowed.status, 200);
  await f.restart();
  const got = await rpc(f.base, 'reviewer_session_get', { originSessionId: f.origin, jobId });
  assert.equal(got.body.bound, true);
  assert.equal(got.body.binding.reviewerSessionId, 'reviewer-1');
  assert.throws(() => assertReviewerBindAuthorized({ bindByOriginSessionId: 'stranger', jobOriginSessionId: 'owner' }), TicketSubmissionError);
  assert.doesNotThrow(() => assertReviewerBindAuthorized({ bindByOriginSessionId: 'parent', jobOriginSessionId: 'owner', parentOriginSessionId: 'parent' }));
});
