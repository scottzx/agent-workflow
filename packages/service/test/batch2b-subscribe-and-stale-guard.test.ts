import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway } from '../src/a2a/gateway.js';
import {
  materializeSubscription,
  notificationSubscribeSchema,
  notificationSubscriptionSchema,
  type NotifySubscriptionInput,
  type SubscriptionEvent,
} from '../src/a2a/notifications.js';
import { answerProcessRequest, createProcessRequest, ProcessRequestError } from '../src/execution/process-request.js';
import { openTicket, TicketError } from '../src/execution/ticket.js';

// Synthetic, non-secret fixtures; pageRelaySecret must be at least 32 characters.
const workbenchToken = 'batch2b-workbench-synthetic-token-0001';
const relaySecret = 'batch2b-page-relay-synthetic-secret-0001';

const at = new Date('2026-10-27T02:00:00.000Z');

function listen(server: Server): Promise<string> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
}
async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}
async function until<T>(operation: () => Promise<T>, predicate: (result: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const result = await operation();
    if (predicate(result)) return result;
    if (Date.now() >= deadline) throw new Error('batch2b condition deadline');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

// ─────────────────────────── includeOwner: materialize + schema ───────────────────────────

test('includeOwner is persisted and changes the subscription id only when true', () => {
  const target = { host: 'dsh', sessionId: 'owner-session' };
  const base: NotifySubscriptionInput = {
    target,
    role: 'coordinator',
    events: ['progress', 'terminal', 'handoff', 'process_request'] as SubscriptionEvent[],
  };
  const defaults = { scope: 'job' as const, jobId: 'job-1' };
  const plain = materializeSubscription('owner', base, defaults);
  const explicitFalse = materializeSubscription('owner', { ...base, includeOwner: false }, defaults);
  const included = materializeSubscription('owner', { ...base, includeOwner: true }, defaults);

  // Default / false keep the legacy persisted shape and the original id (zero drift).
  assert.equal(Object.hasOwn(plain, 'includeOwner'), false);
  assert.equal(Object.hasOwn(explicitFalse, 'includeOwner'), false);
  assert.equal(plain.subscriptionId, explicitFalse.subscriptionId, 'false must not drift the legacy id');
  // true is persisted and gets a distinct id so it cannot collide with the default subscription.
  assert.equal(included.includeOwner, true);
  assert.notEqual(plain.subscriptionId, included.subscriptionId, 'includeOwner true must get its own id');

  // Both the old (no field) and new (includeOwner true) records stay schema-valid.
  assert.doesNotThrow(() => notificationSubscriptionSchema.parse(plain));
  assert.doesNotThrow(() => notificationSubscriptionSchema.parse(included));
  // The subscribe input accepts the optional flag and rejects a non-boolean.
  assert.equal(notificationSubscribeSchema.parse({ originSessionId: 'owner', scope: 'job', jobId: 'job-1', ...base, includeOwner: true }).includeOwner, true);
  assert.throws(() => notificationSubscribeSchema.parse({ originSessionId: 'owner', scope: 'job', jobId: 'job-1', ...base, includeOwner: 'yes' }));
});

// ─────────────────────── includeOwner: fanout at the gateway ───────────────────────

test('includeOwner delivers to the bound owner session without poisoning a sibling default subscription', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'batch2b-subscribe-'));
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const local = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const promptPath = req.url === '/api/session/prompt' || req.url === '/api/1agents-acp/session/deliver';
      if (req.method !== 'POST' || !promptPath) { res.writeHead(404); res.end(); return; }
      const request = body.payload?.args?.request ?? {};
      const sessionId = String(request.sessionId ?? '');
      const text = String(request.text ?? request.content?.[0]?.text ?? '');
      prompts.push({ sessionId, text });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  const dshUrl = await listen(local);
  const host = await serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    sessionHosts: { dsh: { kind: 'dsh', url: dshUrl, headers: { Authorization: 'Bearer synthetic-dsh-token' }, timeoutMs: 1000 } },
    workbench: { token: workbenchToken, reviewerId: 'owner', allowedOrigins: ['owner'] },
  }, { report: false });
  t.after(async () => { await host.close(); await stop(local); await rm(root, { recursive: true, force: true }); });
  const gateway = host.gateway;
  await gateway.invoke('session_bind', { originSessionId: 'owner', host: 'dsh', sessionId: 'owner-session' });

  // Same owner target twice: one default (must skip) + one includeOwner (must deliver). A peer default delivers.
  const opened = await gateway.invoke('case_open', {
    originSessionId: 'owner', caseId: 'case-owner', goal: 'includeOwner fanout',
    notifySessions: [
      { role: 'coordinator', target: { host: 'dsh', sessionId: 'owner-session' }, events: ['process_request'] },
      { role: 'coordinator', target: { host: 'dsh', sessionId: 'owner-session' }, events: ['process_request'], includeOwner: true },
      { role: 'downstream', target: { host: 'dsh', sessionId: 'peer-session' }, events: ['process_request'] },
    ],
  }) as { caseId: string };

  const seed = async (title: string, caseId: string, requestId: string) => {
    const prepared = gateway.ledger.prepare({ originSessionId: 'owner', title, caseId,
      targetSnapshot: { targetId: 'executor', provider: 'a2a' }, input: { prompt: '开始' } });
    gateway.ledger.markDispatching(prepared.attempt.attemptId);
    gateway.ledger.accept(prepared.attempt.attemptId, { taskId: `task-${requestId}`, sessionId: `child-${requestId}` }, { executionStatus: 'working' });
    await gateway.openProcessRequest(prepared.job.jobId, {
      requestId, jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId, sessionId: `child-${requestId}`, kind: 'permission', toolTitle: 'bash',
    });
    return prepared;
  };

  await seed('订阅推送任务', opened.caseId, 'prc-owner');
  await until(async () => { await gateway.reconcile(); return prompts.filter(p => p.sessionId === 'peer-session' && p.text.includes('只读订阅') && p.text.includes('prc-owner')).length; }, count => count >= 1);
  await new Promise(resolve => setTimeout(resolve, 80));
  await gateway.reconcile();
  const ownerNotices = prompts.filter(p => p.sessionId === 'owner-session' && p.text.includes('只读订阅') && p.text.includes('prc-owner'));
  assert.equal(ownerNotices.length, 1, 'the includeOwner subscription delivers exactly once even with a same-target default sibling');
  assert.equal(prompts.filter(p => p.sessionId === 'peer-session' && p.text.includes('只读订阅') && p.text.includes('prc-owner')).length, 1, 'a non-owner default subscription still delivers');

  // A case whose only owner subscription is the default never reaches the owner session.
  const openedDefault = await gateway.invoke('case_open', {
    originSessionId: 'owner', caseId: 'case-default', goal: 'default only',
    notifySessions: [{ role: 'coordinator', target: { host: 'dsh', sessionId: 'owner-session' }, events: ['process_request'] }],
  }) as { caseId: string };
  await seed('默认跳过任务', openedDefault.caseId, 'prc-default');
  await new Promise(resolve => setTimeout(resolve, 150));
  await gateway.reconcile();
  assert.equal(prompts.filter(p => p.sessionId === 'owner-session' && p.text.includes('只读订阅') && p.text.includes('prc-default')).length, 0, 'a default owner subscription is skipped');
});

// ───────────────────── process-request.ts: pure stale guard ─────────────────────

test('answerProcessRequest refuses a different attempt but never trips a recorded replay', () => {
  const seed = (requestId: string) => createProcessRequest(
    { requestId, jobId: 'job-1', attemptId: 'attempt-1', sessionId: 'dsh-1', kind: 'permission', toolTitle: 'bash' }, at);

  const first = seed('prc-1');
  const annotated = answerProcessRequest(first, { clientRequestId: 'wb-1', outcome: 'approved', expectedAttemptId: 'attempt-1', expectedRound: 2 }, new Date(at.getTime() + 1000));
  assert.equal(annotated.request.status, 'answered');
  assert.equal(annotated.request.answer?.expectedAttemptId, 'attempt-1');

  const fresh = seed('prc-2');
  assert.throws(
    () => answerProcessRequest(fresh, { clientRequestId: 'wb-2', outcome: 'approved', expectedAttemptId: 'attempt-other' }, new Date(at.getTime() + 1000)),
    (error: ProcessRequestError) => error.code === 'stale' && /different attempt/.test(error.message));

  // A recorded replay carries the original clientRequestId, so the guard never trips it — even if the
  // replay body names a different attempt (optional expected fields are ignored on a replay).
  const replay = answerProcessRequest(annotated.request, { clientRequestId: 'wb-1', outcome: 'approved', expectedAttemptId: 'attempt-1', expectedRound: 2 }, new Date(at.getTime() + 2000));
  assert.equal(replay.idempotent, true);
  const replayIgnoringExpected = answerProcessRequest(annotated.request, { clientRequestId: 'wb-1', outcome: 'approved', expectedAttemptId: 'attempt-other' }, new Date(at.getTime() + 3000));
  assert.equal(replayIgnoringExpected.idempotent, true, 'optional expected fields are ignored on a replay');

  // A non-positive/absent round stays optional but rejects nonsense.
  assert.throws(() => answerProcessRequest(seed('prc-3'), { clientRequestId: 'wb-3', outcome: 'approved', expectedRound: 0 }));
});

// ───────────────── gateway: answer + proposal fail-closed on stale cards ─────────────────

test('gateway refuses stale process-request answers and stale proposal decisions, but honours replays', async t => {
  const root = await mkdtemp(join(tmpdir(), 'batch2b-stale-'));
  const host = await serveA2AGateway({
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token: workbenchToken, reviewerId: 'owner', allowedOrigins: ['owner'], pageRelaySecret: relaySecret },
  }, { report: false });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const gateway = host.gateway;
  const base = `http://127.0.0.1:${host.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${workbenchToken}`, ...headers }, body: JSON.stringify(body),
  });

  const prepared = gateway.ledger.prepare({ originSessionId: 'owner', title: '防陈旧任务', caseId: 'case-1',
    targetSnapshot: { targetId: 'executor', provider: 'a2a' }, input: { prompt: '做' } });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { taskId: 'task-1', sessionId: 's1' }, { executionStatus: 'working' });
  const attemptA = prepared.attempt.attemptId;
  gateway.ledger.changeTicket('owner', prepared.job.jobId, () => {
    const opened = openTicket('demo-role', 'case-1');
    opened.ticket.round = 2;
    opened.ticket.proposals.push({ id: 'P-1', kind: 'locked', text: '不要改锁定结构', raisedInRound: 1, state: 'open' });
    return opened;
  });
  for (const requestId of ['prc-1', 'prc-2']) {
    await gateway.openProcessRequest(prepared.job.jobId, { requestId, jobId: prepared.job.jobId, attemptId: attemptA, sessionId: 's1', kind: 'permission', toolTitle: 'bash' });
  }

  // HTTP status mapping: a stale answer is 409 with error "stale".
  const staleAnswer = await post(`/workbench/tasks/${prepared.job.jobId}/process-requests/prc-1/answers`,
    { clientRequestId: 'http-round', outcome: 'approved', expectedRound: 1 });
  assert.equal(staleAnswer.status, 409);
  assert.equal((await staleAnswer.json() as { error: string }).error, 'stale');
  // Proposal stale also maps to 409 (TicketError -> conflict) via the relayed page route.
  const staleProposal = await post(`/workbench/tasks/${prepared.job.jobId}/ticket/proposals/P-1`,
    { state: 'accepted', note: '旧轮次', expectedRound: 1 }, { 'X-Workbench-Page-Relay': relaySecret });
  assert.equal(staleProposal.status, 409);

  // expectedAttemptId names another attempt while the request is still current.
  await assert.rejects(gateway.answerProcessRequest(prepared.job.jobId, 'prc-1', { clientRequestId: 'a-ghost', outcome: 'approved', expectedAttemptId: 'ghost-attempt' }),
    (error: ProcessRequestError) => error.code === 'stale' && /does not match the current attempt/.test(error.message));
  // expectedRound names an old round.
  await assert.rejects(gateway.answerProcessRequest(prepared.job.jobId, 'prc-1', { clientRequestId: 'a-round', outcome: 'approved', expectedRound: 1 }),
    (error: ProcessRequestError) => error.code === 'stale' && /round does not match/.test(error.message));
  // Matching attempt + round answers fine.
  const ok = await gateway.answerProcessRequest(prepared.job.jobId, 'prc-1', { clientRequestId: 'a-ok', outcome: 'approved', expectedAttemptId: attemptA, expectedRound: 2 });
  assert.equal(ok.processRequests.find(request => request.requestId === 'prc-1')?.status, 'answered');
  // An idempotent replay with the recorded clientRequestId is not tripped by the stale guards.
  const replay = await gateway.answerProcessRequest(prepared.job.jobId, 'prc-1', { clientRequestId: 'a-ok', outcome: 'approved', expectedAttemptId: attemptA, expectedRound: 2 });
  assert.equal(replay.processRequests.find(request => request.requestId === 'prc-1')?.status, 'answered');

  // Proposal stale guards: superseded attempt and old round both fail closed with a plain message.
  await assert.rejects(gateway.decideWorkbenchProposal(prepared.job.jobId, 'P-1', { state: 'accepted', note: 'ok', expectedAttemptId: 'ghost' }, 'page'),
    (error: TicketError) => /新执行轮次/.test(error.message));
  await assert.rejects(gateway.decideWorkbenchProposal(prepared.job.jobId, 'P-1', { state: 'accepted', note: 'ok', expectedRound: 1 }, 'page'),
    (error: TicketError) => /质检单已进入新轮次/.test(error.message));
  const decided = await gateway.decideWorkbenchProposal(prepared.job.jobId, 'P-1', { state: 'accepted', note: 'ok', expectedAttemptId: attemptA, expectedRound: 2 }, 'page');
  assert.equal(decided.ticket.proposals.find(proposal => proposal.id === 'P-1')?.state, 'accepted');

  // Advance the job to a new attempt: a fresh answer to a request opened on the old attempt is stale.
  const next = gateway.ledger.prepare({ originSessionId: 'owner', jobId: prepared.job.jobId,
    targetSnapshot: { targetId: 'executor', provider: 'a2a' }, input: { prompt: '再做' } });
  gateway.ledger.markDispatching(next.attempt.attemptId);
  gateway.ledger.accept(next.attempt.attemptId, { taskId: 'task-2', sessionId: 's2' }, { executionStatus: 'working' });
  await assert.rejects(gateway.answerProcessRequest(prepared.job.jobId, 'prc-2', { clientRequestId: 'a-super', outcome: 'approved', expectedAttemptId: next.attempt.attemptId }),
    (error: ProcessRequestError) => error.code === 'stale' && /superseded attempt/.test(error.message));
});
