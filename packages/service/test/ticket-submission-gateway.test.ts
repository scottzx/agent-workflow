/**
 * P1-6 gateway single-B adapter tests: execution single-A owns all submission facts; gateway strips
 * `questions`, forwards optional submit fields, projects/announces execution results, and reuses
 * notification_subscribe for reviewer authorization + delivery.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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

async function fixture(t: TestContext, options: { storageBackend?: 'json' | 'sqlite' } = {}) {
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
    stateDirectory: join(root, 'state'), port: 0, storageBackend: options.storageBackend ?? 'sqlite',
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

test('manifest stays at 252,716-byte baseline; P1-6 RPCs stay private', async t => {
  const { base } = await fixture(t);
  const manifest = await (await fetch(`${base}/manifest`)).json() as { methods: Record<string, { parameters?: any }> };
  assert.equal(Buffer.byteLength(JSON.stringify(manifest)), 252_716);
  for (const name of ['ticket_submission_get', 'reviewer_session_bind', 'reviewer_session_get']) {
    assert.equal(Object.hasOwn(manifest.methods, name), false);
  }
  const eventsEnum = manifest.methods.notification_subscribe?.parameters?.properties?.events?.items?.enum ?? [];
  assert.equal(eventsEnum.includes('submission_update'), false);
});

test('V4/V5: gateway RPC consumes execution single-A submissions, idempotency, forced resubmit and submission_update delivery', async t => {
  // Default SQLite backend: execution single-A follow-up3 persists the `ticketSubmitRequests`
  // idempotency domain in `ledger_ticket_submit_requests`, so the replay holds across processes.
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
  await rpc(f.base, 'ticket_open', {
    originSessionId: f.origin, jobId, roleId: 'worker', caseId: 'case-1',
    selfChecks: [{ id: 'A1', kind: 'self', severity: 'must', rule: 'verified', recheckOnRevision: false }],
  });
  await rpc(f.base, 'ticket_self_check', {
    jobId, attemptId: execAttempt, sessionId: execSession, checkId: 'A1', status: 'pass', note: 'checked',
  });
  const bind = await rpc(f.base, 'reviewer_session_bind', {
    originSessionId: f.origin, jobId, bindByOriginSessionId: f.origin,
    reviewerHost: 'dsh-local', reviewerSessionId: 'reviewer-1',
  });
  assert.equal(bind.status, 200);
  const targetKey = subscriberTargetKey('dsh-local', 'reviewer-1');
  const deliveries = () => (f.served.gateway as any).sessions.store.listTargetDeliveriesByTarget(targetKey) as any[];

  const first = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession,
    clientRequestId: 'c1', guidanceMessageId: 'g1', questions: [{ id: 'q1', answer: 'a' }],
    summary: 'first submission', contentPointer: '/tmp/first',
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'ready_for_review');
  const sub1 = first.body.submissions?.at(-1);
  assert.ok(sub1, 'execution single-A must create Ticket.submissions[0]');
  assert.equal(sub1.revision, 1);
  assert.equal(sub1.source, 'worker');
  assert.equal(sub1.userGuidanceProvenance, 'session_asserted');
  assert.equal(sub1.guidanceMessageId, 'g1');
  assert.equal(first.body.submissionEcho.submissionId, sub1.submissionId);
  assert.equal(first.body.submissionEcho.digest, sub1.digest);
  assert.equal(first.body.submissionEcho.createdNewVersion, true);
  assert.equal(first.body.submissionEcho.contentPointerSummary, '/tmp/first');
  const proj1 = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(proj1.body.history.length, 1);
  assert.equal(proj1.body.latest.submissionId, sub1.submissionId);
  assert.equal(deliveries().length, 1);
  assert.match(deliveries()[0].text, /submission_update/);
  assert.match(deliveries()[0].text, /createdNewVersion=true/);

  // clientRequestId idempotency wins over forceResubmit: execution replays the original submission.
  const replay = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, clientRequestId: 'c1', forceResubmit: true,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.submissionEcho.createdNewVersion, false, JSON.stringify(replay.body.submissionEcho));
  assert.equal(replay.body.submissionEcho.submissionId, sub1.submissionId);
  assert.equal((await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId })).body.history.length, 1);
  assert.equal(deliveries().length, 1);

  // Explicit forceResubmit creates revision 2 with the same digest and emits ticket.resubmitted + forced.
  const forced = await rpc(f.base, 'ticket_submit', {
    jobId, attemptId: execAttempt, sessionId: execSession, forceResubmit: true,
    summary: 'first submission', contentPointer: '/tmp/first',
  });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  const sub2 = forced.body.submissions?.at(-1);
  assert.equal(sub2.revision, 2);
  assert.equal(sub2.digest, sub1.digest);
  assert.equal(forced.body.submissionEcho.createdNewVersion, true);
  assert.equal(forced.body.submissionEcho.revision, 2);
  const events = await rpc(f.base, 'execution_events', { originSessionId: f.origin, jobId });
  const resubmitted = events.body.events.find((entry: any) => entry.type === 'ticket.resubmitted');
  assert.ok(resubmitted);
  assert.equal(resubmitted.data.createdNewVersion, true);
  assert.equal(resubmitted.data.forced, true);
  const proj2 = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(proj2.body.history.length, 2);
  assert.equal(deliveries().length, 2);
  assert.match(deliveries()[1].text, /forced=true/);
  assert.match(deliveries()[1].text, /r2|revision 2/);

  // No acceptance written, no completed mapping, six-status vocabulary unchanged.
  const view = await rpc(f.base, 'execution_get', { originSessionId: f.origin, jobId });
  assert.notEqual(view.body.executionStatus, 'completed');
  assert.equal(view.body.businessAcceptance, undefined);

  await f.restart();
  const proj3 = await rpc(f.base, 'ticket_submission_get', { originSessionId: f.origin, jobId });
  assert.equal(proj3.body.history.length, 2);
  assert.equal(proj3.body.latest.submissionId, sub2.submissionId);
});

test('CLI ticket_submit over gateway HTTP resolves {jobId, via: "cli"} to the current attempt', async t => {
  const f = await fixture(t);
  await f.bindPm();
  const submitJob = await rpc(f.base, 'execution_submit', {
    originSessionId: f.origin, targetId: 'host:local', title: 'cli-ticket-submit',
    input: { cwd: f.projectRoot, prompt: 'fixture', agentPreset: 'standard' }, clientRequestId: 'fixture-job-cli',
  });
  assert.equal(submitJob.status, 200);
  const jobId = submitJob.body.jobId as string;
  const opened = await rpc(f.base, 'ticket_open', {
    originSessionId: f.origin, jobId, roleId: 'worker', caseId: 'case-1',
  });
  assert.equal(opened.status, 200);

  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const cli = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', 'bin/acp-service.ts', 'ticket', 'submit', '--job', jobId, '--url', f.base,
  ], { cwd, timeout: 60_000 });
  assert.match(cli.stdout, /任务单已提交（第 1 轮），等待宿主检查。/);
  assert.match(cli.stdout, /source=worker/);

  const ticket = await rpc(f.base, 'ticket_get', { originSessionId: f.origin, jobId });
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.status, 'ready_for_review');
  assert.equal(ticket.body.submissions?.length, 1);
  assert.equal(ticket.body.submissions[0].source, 'worker');
  const events = await rpc(f.base, 'execution_events', { originSessionId: f.origin, jobId });
  const submitted = events.body.events.find((entry: { type: string }) => entry.type === 'ticket.submitted');
  assert.equal(submitted?.data?.attemptId, submitJob.body.attemptId);
  assert.equal(submitted?.data?.via, 'cli');
  assert.equal(submitted?.data?.callerUnverified, true);
  assert.equal(submitted?.data?.sessionId, undefined);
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
