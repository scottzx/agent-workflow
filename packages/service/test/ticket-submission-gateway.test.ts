/**
 * P1-6 gateway single-B adapter tests: execution single-A owns all submission facts; gateway strips
 * `questions`, forwards optional submit fields, projects/announces execution results, and reuses
 * notification_subscribe for reviewer authorization + delivery.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import {
  assertReviewerBindAuthorized, assertTicketSubmitGatewayAllowed, latestExecutionSubmission,
  projectTicketSubmission, splitGatewayTicketParams, submissionEcho, submissionEventName,
  submissionFanoutEventKey, submissionUpdatePayload, TicketSubmissionError,
  type ExecutionTicketSubmission, type ReviewerSessionBinding,
} from '../src/a2a/ticket-submission-gateway.js';
import { subscriberTargetKey } from '../src/a2a/notifications.js';
import type { Ticket } from '../src/execution/ticket.js';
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

function singleASubmission(overrides: Partial<ExecutionTicketSubmission> = {}): ExecutionTicketSubmission {
  return {
    submissionId: 'sub-1', revision: 1, digest: 'abc123', statusAtSubmission: 'drafting',
    source: 'worker', userGuidanceProvenance: 'session_asserted', round: 1,
    submittedAt: '2026-12-23T00:00:00.000Z', ...overrides,
  };
}

function ticketWithSubmissions(submissions: ExecutionTicketSubmission[], status: Ticket['status'] = 'ready_for_review'): Ticket {
  return { schemaVersion: 1, roleId: 'worker', caseId: 'case-1', status, round: submissions.at(-1)?.round ?? 1,
    items: [], proposals: [], history: [], ...(submissions.length ? { submissions } : {}) } as Ticket;
}

test('adapter consumes execution single-A submission facts without a second authority', () => {
  const first = singleASubmission();
  const resubmitted = singleASubmission({ submissionId: 'sub-2', revision: 2, parentSubmissionId: 'sub-1', round: 2 });
  const ticket = ticketWithSubmissions([first, resubmitted]);
  assert.equal(latestExecutionSubmission(ticket)?.submissionId, 'sub-2');
  assert.equal(submissionEventName(1), 'ticket.submitted');
  assert.equal(submissionEventName(2), 'ticket.resubmitted');
  assert.equal(submissionFanoutEventKey('job-1', 1), 'submission_update:job-1:1');
  assert.notEqual(submissionFanoutEventKey('job-1', 1), submissionFanoutEventKey('job-1', 2));

  const echo = submissionEcho(resubmitted, true);
  assert.deepEqual(Object.keys(echo).sort(), ['createdNewVersion', 'digest', 'revision', 'source', 'submissionId']);
  const payload = submissionUpdatePayload({ submission: resubmitted, createdNewVersion: true, forced: true });
  assert.equal(payload.event, 'ticket.resubmitted');
  assert.equal(payload.createdNewVersion, true);
  assert.equal(payload.forced, true);
  assert.equal(payload.submissionId, 'sub-2');
  assert.equal(payload.ticketRound, 2);

  const binding: ReviewerSessionBinding = {
    originSessionId: 'o', jobId: 'j', reviewerHost: 'dsh-local', reviewerSessionId: 'r',
    boundByOriginSessionId: 'o', boundAt: 't', subscriptionId: 'sub-id',
  };
  const projected = projectTicketSubmission(ticket, { [`o\u0000j`]: binding }, 'o', 'j');
  assert.equal(projected.history.length, 2);
  assert.equal(projected.latest?.submissionId, 'sub-2');
  assert.equal(projected.reviewerSessionId, 'r');
  assert.equal(projected.subscriptionId, 'sub-id');
  assert.equal(projected.userGuidanceProvenance, 'session_asserted');

  const parsed = splitGatewayTicketParams({ jobId: 'j', clientRequestId: 'c1', guidanceMessageId: 'g1', forceResubmit: true,
    summary: 's', contentPointer: 'p', questions: [{ id: 'q1', answer: 'a' }] });
  assert.equal('questions' in parsed.executionParams, false);
  assert.equal(parsed.executionParams.clientRequestId, 'c1');
  assert.equal(parsed.executionParams.guidanceMessageId, 'g1');
  assert.equal(parsed.executionParams.forceResubmit, true);
  assert.equal(parsed.executionParams.summary, 's');
  assert.equal(parsed.executionParams.contentPointer, 'p');
  assert.throws(() => splitGatewayTicketParams({ questions: 'bad' }));

  assert.doesNotThrow(() => assertTicketSubmitGatewayAllowed('submitted', ticketWithSubmissions([], 'ready_for_review')));
  assert.throws(() => assertTicketSubmitGatewayAllowed('completed', ticket), TicketSubmissionError);
  assert.throws(() => assertTicketSubmitGatewayAllowed('submitted', ticketWithSubmissions([], 'closed')), TicketSubmissionError);
  assert.doesNotThrow(() => assertReviewerBindAuthorized({ bindByOriginSessionId: 'owner', jobOriginSessionId: 'owner' }));
  assert.doesNotThrow(() => assertReviewerBindAuthorized({ bindByOriginSessionId: 'parent', jobOriginSessionId: 'owner', parentOriginSessionId: 'parent' }));
  assert.throws(() => assertReviewerBindAuthorized({ bindByOriginSessionId: 'stranger', jobOriginSessionId: 'owner' }), TicketSubmissionError);
});

test('manifest stays at 257,420-byte baseline; P1-6 RPCs stay private', async t => {
  const { base } = await fixture(t);
  const manifest = await (await fetch(`${base}/manifest`)).json() as { methods: Record<string, { parameters?: any }> };
  assert.equal(Buffer.byteLength(JSON.stringify(manifest)), 257_420);
  for (const name of ['ticket_submission_get', 'reviewer_session_bind', 'reviewer_session_get']) {
    assert.equal(Object.hasOwn(manifest.methods, name), false);
  }
  const eventsEnum = manifest.methods.notification_subscribe?.parameters?.properties?.events?.items?.enum ?? [];
  assert.equal(eventsEnum.includes('submission_update'), false);
});

test('gateway strips questions and forwards optional submit fields to execution authority', async t => {
  const f = await fixture(t);
  await f.bindPm();
  const submitJob = await rpc(f.base, 'execution_submit', {
    originSessionId: f.origin, targetId: 'host:local', title: 'forwarding-fixture',
    input: { cwd: f.projectRoot, prompt: 'fixture', agentPreset: 'standard' }, clientRequestId: 'fixture-job-1',
  });
  assert.equal(submitJob.status, 200);
  const jobId = submitJob.body.jobId as string;
  const execAttempt = submitJob.body.attemptId as string;
  const execSession = submitJob.body.sessionId as string;
  await rpc(f.base, 'ticket_open', { originSessionId: f.origin, jobId, roleId: 'worker', caseId: 'case-1' });
  const withQuestions = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, questions: [{ id: 'q1', answer: 'a' }],
  });
  assert.equal(withQuestions.status, 200, JSON.stringify(withQuestions.body));
  assert.equal(withQuestions.body.status, 'ready_for_review');
  // Optional fields are forwarded, not swallowed: pre-single-A execution rejects them under its strict schema.
  const forwarded = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, clientRequestId: 'c1', forceResubmit: true,
  });
  assert.equal(forwarded.status, 400, 'gateway must forward optional fields instead of deciding replay locally');
  const projection = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(projection.status, 200);
  assert.equal(projection.body.history.length, 0, 'gateway must not mint its own submission history');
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

test('reviewer authorization reuses notification_subscribe for fan-out, is idempotent and persists in SQLite', async t => {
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
  const deniedSubs = await rpc(f.base, 'notification_subscriptions', { originSessionId: f.origin, jobId });
  assert.equal(deniedSubs.body.subscriptions.length, 0);

  const allowed = await rpc(f.base, 'reviewer_session_bind', {
    originSessionId: f.origin, jobId, bindByOriginSessionId: f.origin,
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(allowed.status, 200);
  const again = await rpc(f.base, 'reviewer_session_bind', {
    originSessionId: f.origin, jobId, bindByOriginSessionId: f.origin,
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.subscriptionId, allowed.body.subscriptionId);
  assert.equal(again.body.boundAt, allowed.body.boundAt);
  const subs = await rpc(f.base, 'notification_subscriptions', { originSessionId: f.origin, jobId });
  assert.equal(subs.body.subscriptions.length, 1);
  assert.equal(subs.body.subscriptions[0].role, 'observer');
  assert.deepEqual(subs.body.subscriptions[0].events, ['progress']);

  // Gateway fan-out with a single-A-shaped submission reaches the reviewer subscription.
  const submission = singleASubmission({ submissionId: 'sub-1', revision: 1, round: 1 });
  (f.served.gateway as any).fanoutTicketSubmissionUpdate(f.origin, jobId, submission, true, true);
  const targetKey = subscriberTargetKey('dsh-local', 'reviewer-1');
  const deliveries = (f.served.gateway as any).sessions.store.listTargetDeliveriesByTarget(targetKey) as any[];
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0].text, /submission_update/);
  assert.match(deliveries[0].text, /createdNewVersion=true/);
  assert.match(deliveries[0].text, /forced=true/);
  // Replaying the same revision does not create a second subscriber message.
  (f.served.gateway as any).fanoutTicketSubmissionUpdate(f.origin, jobId, submission, true, true);
  const deliveriesAfter = (f.served.gateway as any).sessions.store.listTargetDeliveriesByTarget(targetKey) as any[];
  assert.equal(deliveriesAfter.length, 1);

  await f.restart();
  const got = await rpc(f.base, 'reviewer_session_get', { originSessionId: f.origin, jobId });
  assert.equal(got.body.bound, true);
  assert.equal(got.body.binding.reviewerSessionId, 'reviewer-1');
  assert.equal(got.body.binding.subscriptionId, allowed.body.subscriptionId);
});
