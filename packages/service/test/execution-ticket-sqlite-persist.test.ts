/**
 * P1-6: ticket_submit idempotency (`ticketSubmitRequests`) survives SQLite persist + process reload.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteGatewayStorage } from '../src/a2a/gateway-storage-sqlite.js';
import { JobLedger } from '../src/execution/ledger.js';
import { invokeTicket, type Ticket } from '../src/execution/ticket.js';
import { ticketSubmitIdempotencyKey } from '../src/execution/ticket-submission.js';

const origin = 'sqlite-origin';
const target = { targetId: 'dsh-host' };
const selfCheck = (id: string) => ({ id, kind: 'self' as const, severity: 'must' as const, rule: `${id} rule` });

function openLedger(storage: SqliteGatewayStorage): JobLedger {
  const loaded = storage.loadHotState().ledger;
  return new JobLedger(loaded, () => {}, storage.ledgerBackend);
}

function ticketFixture(ledger: JobLedger) {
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
  return { jobId, attemptId, executor, host, events };
}

test('P1-6 SQLite: ticketSubmitRequests survives reopen and replays without new submission or event', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-submit-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = new SqliteGatewayStorage(root);
  t.after(() => storage.close());

  const ledger1 = openLedger(storage);
  const f = ticketFixture(ledger1);
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'ok' });
  const key = 'sqlite-idem-1';
  const first = f.executor('ticket_submit', { clientRequestId: key, summary: 'v1' }) as Ticket;
  const idemKey = ticketSubmitIdempotencyKey(f.jobId, undefined, 1, key);
  assert.ok(ledger1.readonlyState().ticketSubmitRequests?.[idemKey]);
  const eventsAfterFirst = f.events().length;

  const ledger2 = openLedger(storage);
  assert.equal(ledger2.readonlyState().ticketSubmitRequests?.[idemKey]?.submissionId, first.submissions?.[0]?.submissionId);
  const executor2 = (method: string, params: Record<string, unknown> = {}) =>
    invokeTicket(ledger2, method, { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', ...params });
  const events2 = () => ledger2.events(origin, f.jobId).filter(event => event.type.startsWith('ticket.'));
  const replay = executor2('ticket_submit', { clientRequestId: key, summary: 'should-replay', forceResubmit: true }) as Ticket;
  assert.equal(replay.submissions?.length, 1);
  assert.equal(replay.submissions?.[0]?.submissionId, first.submissions?.[0]?.submissionId);
  assert.equal(events2().length, eventsAfterFirst);
});

test('P1-6 SQLite: round2 same clientRequestId creates revision after reopen replay still idempotent', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-submit-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = new SqliteGatewayStorage(root);
  t.after(() => storage.close());

  const ledger1 = openLedger(storage);
  const f = ticketFixture(ledger1);
  f.host('ticket_open', { roleId: 'role', caseId: 'demo', selfChecks: [selfCheck('A1')] });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'r1' });
  const key = 'sqlite-round-key';
  f.executor('ticket_submit', { clientRequestId: key, summary: 'r1' });
  f.host('ticket_revise', { note: 'revise' });
  f.executor('ticket_self_check', { checkId: 'A1', status: 'pass', note: 'r2' });
  const r2 = f.executor('ticket_submit', { clientRequestId: key, summary: 'r2' }) as Ticket;
  assert.equal(r2.submissions?.length, 2);
  const r2Key = ticketSubmitIdempotencyKey(f.jobId, undefined, 2, key);

  const ledger2 = openLedger(storage);
  const host2 = (method: string, params: Record<string, unknown> = {}) =>
    invokeTicket(ledger2, method, { originSessionId: origin, jobId: f.jobId, ...params });
  const executor2 = (method: string, params: Record<string, unknown> = {}) =>
    invokeTicket(ledger2, method, { jobId: f.jobId, attemptId: f.attemptId, sessionId: 'session', ...params });
  assert.equal(ledger2.readonlyState().ticketSubmitRequests?.[r2Key]?.round, 2);
  const before = ledger2.events(origin, f.jobId).filter(event => event.type.startsWith('ticket.')).length;
  const replay = executor2('ticket_submit', { clientRequestId: key, summary: 'r2-replay', forceResubmit: true }) as Ticket;
  assert.equal(replay.submissions?.[1]?.submissionId, r2.submissions?.[1]?.submissionId);
  const after = ledger2.events(origin, f.jobId).filter(event => event.type.startsWith('ticket.')).length;
  assert.equal(after, before);
  void host2;
});

test('P1-6 SQLite: empty ticketSubmitRequests on legacy DB (no table rows) behaves like JSON', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-submit-sqlite-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storage = new SqliteGatewayStorage(root);
  t.after(() => storage.close());
  const ledger = openLedger(storage);
  const state = ledger.readonlyState();
  assert.deepEqual(state.ticketSubmitRequests ?? {}, {});
});

