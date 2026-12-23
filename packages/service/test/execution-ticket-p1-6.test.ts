import assert from 'node:assert/strict';
import test from 'node:test';
import { JobLedger } from '../src/execution/ledger.js';
import { buildStepDispatchPrompt } from '../src/execution/step-driver.js';
import { initializeSteps, transitionStep, type StepDefinition, type StepRecord } from '../src/execution/step-orchestration.js';
import { claimTicketNudgeSlot, ensureTicketNudgeState } from '../src/execution/ticket-nudge.js';
import { runExecutorTicket } from '../src/execution/ticket-executor.js';
import {
  computeSubmissionDigest,
  deriveTicketApproval,
  isChiefReviewRejected,
  isChiefReviewPending,
  snapshotSelfChecks,
  ticketSubmitIdempotencyKey,
} from '../src/execution/ticket-submission.js';
import { invokeTicket, TICKET_METHODS, TicketError, type Ticket } from '../src/execution/ticket.js';

const origin = 'root', target = { targetId: 'dsh-host' };
const selfCheck = (id: string) => ({ id, kind: 'self' as const, severity: 'must' as const, rule: `${id} rule` });

function fixture() {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: target, input: {} });
  const jobId = prepared.job.jobId;
  let attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', taskId: attemptId, sessionId: 'session' }, { executionStatus: 'working' });
  const executor = (method: string, params: Record<string, unknown> = {}) =>
    invokeTicket(ledger, method, { jobId, attemptId, sessionId: 'session', ...params });
  const host = (method: string, params: Record<string, unknown> = {}) =>
    invokeTicket(ledger, method, { originSessionId: origin, jobId, ...params });
  const events = () => ledger.events(origin, jobId).filter(event => event.type.startsWith('ticket.'));
  return { ledger, jobId, attemptId, executor, host, events, setAttempt: (id: string) => { attemptId = id; } };
}

test('P1-6: multi-version submit creates submissions, resubmitted event, and keeps six ticket statuses', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  const first = f.executor('ticket_submit', { clientRequestId: 's-1', summary: 'v1' }) as Ticket;
  assert.equal(first.status, 'ready_for_review');
  assert.equal(first.submissions?.length, 1);
  assert.equal(first.submissions?.[0]?.revision, 1);
  assert.equal(first.approval?.revision, 1);
  // M1: self-check allowed while ready_for_review for guided resubmit
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'still ok' });
  const second = f.executor('ticket_submit', { clientRequestId: 's-2', summary: 'v2', forceResubmit: true }) as Ticket;
  assert.equal(second.submissions?.length, 2);
  assert.equal(second.submissions?.[1]?.revision, 2);
  assert.notEqual(second.submissions?.[0]?.digest, second.submissions?.[1]?.digest);
  assert.deepEqual(f.events().map(event => event.type), ['ticket.opened', 'ticket.self_checked', 'ticket.submitted', 'ticket.self_checked', 'ticket.resubmitted']);
  const closed = f.host('ticket_close', { status: 'closed' });
  assert.equal(closed.status, 'closed');
});

test('P1-6 M5: same clientRequestId+round replays without new submission or event', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  const before = f.events().length;
  const first = f.executor('ticket_submit', { clientRequestId: 'idem-1', summary: 'same' }) as Ticket;
  const second = f.executor('ticket_submit', { clientRequestId: 'idem-1', summary: 'different-text-should-not-matter' }) as Ticket;
  assert.equal(first.submissions?.length, 1);
  assert.equal(second.submissions?.length, 1);
  assert.equal(f.events().length, before + 1, 'idempotent replay must not append ticket events');
  assert.equal(ticketSubmitIdempotencyKey(f.jobId, undefined, 'idem-1'), `ticket-submit:${f.jobId}:_:idem-1`);
});

test('P1-6 M5/M9: same digest without forceResubmit does not create a new revision', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  f.executor('ticket_submit', { clientRequestId: 'base' });
  const again = f.executor('ticket_submit', { clientRequestId: 'other-key' }) as Ticket;
  assert.equal(again.submissions?.length, 1);
});

test('P1-6 M9: selfChecksSnapshot on submission is immutable even if live selfChecks change later', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'first-note' });
  const beforeSubmit = f.host('ticket_get') as Ticket;
  const snap = snapshotSelfChecks(beforeSubmit, undefined);
  const digestA = computeSubmissionDigest(snap, undefined, 's');
  f.executor('ticket_submit', { clientRequestId: 'snap-1', summary: 's' });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'mutated-note' });
  const ticket = f.host('ticket_get') as Ticket;
  const sub = ticket.submissions?.[0];
  assert.equal(sub?.selfChecksSnapshot[0]?.note, 'first-note');
  const digestB = computeSubmissionDigest(snapshotSelfChecks(ticket, undefined), undefined, 's');
  assert.notEqual(digestA, digestB, 'live selfChecks moved but stored snapshot stays first-note');
  assert.equal(sub?.digest, digestA);
});

test('P1-6 S10/S4: chief review pending + approval derived from latest submission', () => {
  const ticket: Ticket = {
    schemaVersion: 1, roleId: 'r', caseId: 'c', status: 'ready_for_review', round: 1, items: [], proposals: [], history: [],
    submissions: [{ submissionId: 'sub-1', revision: 3, digest: 'd', statusAtSubmission: 'ready_for_review', source: 'worker',
      userGuidanceProvenance: 'session_asserted', round: 1, selfChecksSnapshot: [], submittedAt: new Date().toISOString() }],
  };
  const step: StepRecord = {
    stepId: 's1', title: 't', dependsOn: [], submitMode: 'ticket_submit', gates: { humanGate: true }, status: 'running',
    attemptCount: 1, scriptBounceCount: 0, qaRevisionCount: 0, rubricBounceCount: 0, gateReceipts: {}, updatedAt: new Date().toISOString(),
  };
  assert.equal(isChiefReviewPending(ticket, step), true);
  assert.deepEqual(deriveTicketApproval(ticket), { revision: 3, latestSubmissionId: 'sub-1' });
});

test('P1-6 M7: stale_candidate clears revision/digest/frozenArtifacts on awaiting_approval step', () => {
  const now = new Date().toISOString();
  const steps = initializeSteps([{ stepId: 's1', title: 'Step', gates: { humanGate: true } }], now);
  steps[0]!.status = 'awaiting_approval';
  steps[0]!.resultRevision = 'rev-1';
  steps[0]!.resultDigest = 'dig-1';
  steps[0]!.frozenArtifacts = [{ path: '/a', digest: 'x' }];
  const result = transitionStep(steps, 's1', { type: 'stale_candidate' }, now);
  assert.equal(result.eventType, 'step.stale_candidate');
  assert.equal(result.steps[0]!.status, 'running');
  assert.equal(result.steps[0]!.resultRevision, undefined);
  assert.equal(result.steps[0]!.resultDigest, undefined);
  assert.equal(result.steps[0]!.frozenArtifacts, undefined);
  assert.equal(result.steps[0]!.attemptCount, 2);
});

test('P1-6 ticket nudge uses independent budget from async-todo watchdog', () => {
  const ticket: Ticket = {
    schemaVersion: 1, roleId: 'r', caseId: 'c', status: 'ready_for_review', round: 1, items: [], proposals: [], history: [],
  };
  const nudge = ensureTicketNudgeState(ticket);
  assert.equal(nudge.epoch, 1);
  assert.equal(nudge.nudgesInEpoch, 0);
  const claim = claimTicketNudgeSlot(ticket, { ticketId: 'job-1', submissionId: 'sub', revision: 1, text: 'please submit', maxNudges: 3 });
  assert.equal(claim.claimed, true);
  assert.equal(ticket.ticketNudge?.nudgesInEpoch, 1);
  const replay = claimTicketNudgeSlot(ticket, { ticketId: 'job-1', submissionId: 'sub', revision: 1, text: 'please submit', maxNudges: 3 });
  assert.equal(replay.replayed, true);
  assert.equal(ticket.ticketNudge?.nudgesInEpoch, 1, 'replay must not consume another slot');
});

test('P1-6 M7: ledger ticket_submit new revision emits step.stale_candidate on awaiting_approval', () => {
  const ledger = new JobLedger(undefined, () => {});
  const prepared = ledger.prepare({ originSessionId: origin, targetSnapshot: target, input: {} });
  const jobId = prepared.job.jobId;
  const attemptId = prepared.attempt.attemptId;
  ledger.markDispatching(attemptId);
  ledger.accept(attemptId, { provider: 'a2a', taskId: attemptId, sessionId: 'session' }, { executionStatus: 'working' });
  const defs: StepDefinition[] = [{
    stepId: 's1', title: 'S1', dependsOn: [], submitMode: 'ticket_submit', gates: { humanGate: true, script: { checks: [] } },
  }];
  ledger.initializeJobSteps(origin, jobId, defs);
  ledger.transitionJobStep(origin, jobId, 's1', { type: 'submit' });
  ledger.transitionJobStep(origin, jobId, 's1', { type: 'gate_pass', resultRevision: 'rev-1', resultDigest: 'dig-1' });
  const mid = ledger.get(origin, jobId);
  assert.equal(mid.steps![0]!.status, 'awaiting_approval');
  assert.equal(mid.steps![0]!.resultDigest, 'dig-1');
  invokeTicket(ledger, 'ticket_open', { originSessionId: origin, jobId, roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  invokeTicket(ledger, 'ticket_self_check', { jobId, attemptId, sessionId: 'session', checkId: 'A1', status: 'pass', note: 'ok' });
  invokeTicket(ledger, 'ticket_submit', { jobId, attemptId, sessionId: 'session', clientRequestId: 'sub-1', summary: 'v1' });
  invokeTicket(ledger, 'ticket_submit', { jobId, attemptId, sessionId: 'session', clientRequestId: 'sub-2', summary: 'v2', forceResubmit: true });
  const after = ledger.get(origin, jobId);
  assert.equal(after.steps![0]!.status, 'running');
  assert.equal(after.steps![0]!.resultRevision, undefined);
  assert.equal(after.steps![0]!.resultDigest, undefined);
  assert.equal(after.steps![0]!.frozenArtifacts, undefined);
  assert.ok(ledger.events(origin, jobId).some(event => event.type === 'step.stale_candidate'));
});

test('P1-6 M9: artifact declarations require digest unless unverified', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  assert.throws(
    () => f.executor('ticket_submit', { clientRequestId: 'bad-art', artifacts: [{ path: 'out.txt' }] }),
    (error: unknown) => error instanceof TicketError && /digest/.test((error as Error).message),
  );
  const ok = f.executor('ticket_submit', {
    clientRequestId: 'unverified-art',
    artifacts: [{ path: 'out.txt', unverified: true }],
  }) as Ticket;
  assert.equal(ok.submissions?.[0]?.artifacts?.[0]?.unverified, true);
});

test('P1-6 S4: isChiefReviewRejected derives from human gate changes_requested', () => {
  const base: Ticket = {
    schemaVersion: 1, roleId: 'r', caseId: 'c', status: 'in_revision', round: 2, items: [], proposals: [], history: [],
  };
  const ts = new Date().toISOString();
  const step: StepRecord = {
    stepId: 's1', title: 't', dependsOn: [], submitMode: 'ticket_submit', gates: { humanGate: true }, status: 'running',
    attemptCount: 2, scriptBounceCount: 0, qaRevisionCount: 0, rubricBounceCount: 0,
    gateReceipts: { human: { outcome: 'changes_requested', note: 'fix header', decidedBy: { kind: 'person' }, observedAt: ts } },
    updatedAt: ts,
  };
  assert.equal(isChiefReviewRejected(base, step), true);
  assert.equal(isChiefReviewRejected({ ...base, status: 'ready_for_review' }, step), true);
  assert.equal(isChiefReviewRejected(base, {
    ...step,
    gateReceipts: { human: { outcome: 'approved', decidedBy: { kind: 'person' }, observedAt: ts } },
  }), false);
});

test('P1-6 M5: clientRequestId replays within round but allows new submission on new round', () => {
  const f = fixture();
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  f.executor('ticket_submit', { clientRequestId: 'round-key', summary: 'r1' });
  f.host('ticket_revise', { note: 'revise' });
  const round2 = f.host('ticket_get') as Ticket;
  assert.equal(round2.round, 2);
  assert.equal(round2.status, 'in_revision');
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'again' });
  const again = f.executor('ticket_submit', { clientRequestId: 'round-key', summary: 'r2' }) as Ticket;
  assert.equal(again.submissions?.length, 2);
});

test('P1-6 ticket-executor forwards optional submit params and echoes submission facts', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const invoke = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === 'ticket_show') return { status: 'drafting', round: 1, items: [], selfChecks: [] };
    return {
      status: 'ready_for_review', round: 1, items: [], selfChecks: [],
      submissions: [{
        submissionId: 'sub-echo', revision: 1, digest: 'deadbeef', summary: 'delivered', contentPointer: 's3://bucket/key/path',
        source: 'worker',
      }],
    };
  };
  const result = await runExecutorTicket(
    invoke,
    { jobId: 'j', attemptId: 'a', sessionId: 's' },
    'mcp',
    'ticket_submit',
    { clientRequestId: 'c1', guidanceMessageId: 'g1', forceResubmit: true },
  );
  const submitCall = calls.find(entry => entry.method === 'ticket_submit');
  assert.equal(submitCall?.params.clientRequestId, 'c1');
  assert.equal(submitCall?.params.guidanceMessageId, 'g1');
  assert.equal(submitCall?.params.forceResubmit, true);
  assert.match(result.text, /submissionId=sub-echo/);
  assert.match(result.text, /createdNewVersion=true/);
  assert.match(result.text, /contentPointer=s3:\/\/bucket\/key\/path/);
});

test('P1-6 worker prompt and TICKET_METHODS schema expose ticket_mark and P1-6 submit options', () => {
  const now = new Date().toISOString();
  const step = initializeSteps([{
    stepId: 's1', title: 'Deliver', dependsOn: [], submitMode: 'ticket_submit', gates: { humanGate: true },
  }], now)[0]!;
  const prompt = buildStepDispatchPrompt({ step, title: 'Deliver', targetPrompt: 'ship it' });
  assert.match(prompt, /ticket_mark/);
  assert.match(prompt, /unsettledMust/);
  assert.match(prompt, /clientRequestId/);
  assert.match(prompt, /forceResubmit/);
  const schema = TICKET_METHODS.ticket_submit.parameters as { properties?: Record<string, { type?: string }> };
  assert.equal(schema.properties?.clientRequestId?.type, 'string');
  assert.equal(schema.properties?.guidanceMessageId?.type, 'string');
  assert.equal(schema.properties?.forceResubmit?.type, 'boolean');
});
