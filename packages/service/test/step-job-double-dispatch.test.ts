import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { advanceStepJob, prepareStepWorkflow, type StepDriverAdapter } from '../src/execution/step-driver.js';
import type { StepWorkflow } from '../src/rsi/engine.js';

const ORIGIN = 'root';

const singleStepWorkflow = (): StepWorkflow => ({
  schemaVersion: 2, steps: [{ id: 's1', title: '步一', gates: { humanGate: false } }],
});

function seed(ledger: JobLedger, workflow = singleStepWorkflow()) {
  const plan = prepareStepWorkflow({ stepWorkflow: workflow });
  return ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:fixture' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
}

test('prepared/dispatching submit reserves the round: reconcile(advanceStepJobs) never dispatches a second step_turn', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'step-job-race-'));
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0, storageBackend: 'json',
    pollIntervalMs: 60_000, remotes: {} };
  const gateway = new RemoteAgentGateway(config);
  t.after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }); });
  await (gateway as unknown as { reconciling?: Promise<void> }).reconciling;
  (gateway as unknown as { probeTarget: () => Promise<void> }).probeTarget = async () => {};

  const prepared = seed(gateway.ledger);
  const jobId = prepared.job.jobId;
  const attemptId = prepared.attempt.attemptId;
  let roleTurns = 0;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => ({
    async runRoleTurn() { roleTurns += 1; return { status: 'completed', sessionId: 'executor-session', outputText: 'done' }; },
    async runScriptGate() { return { passed: true, artifacts: [] }; },
  });

  assert.equal(prepared.attempt.submissionStatus, 'prepared');
  assert.ok(gateway.ledger.get(ORIGIN, jobId).inFlightAttemptIds.includes(attemptId),
    'prepare immediately occupies inFlightAttemptIds before dispatching is recorded');

  await gateway.reconcile();
  let view = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.attempts.filter(attempt => attempt.operation === 'step_turn').length, 0, 'prepared window dispatches no step_turn');
  assert.equal(roleTurns, 0);

  gateway.ledger.markDispatching(attemptId);
  assert.equal(gateway.ledger.getAttempt(attemptId).submissionStatus, 'dispatching');
  await gateway.reconcile();
  view = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.attempts.filter(attempt => attempt.operation === 'step_turn').length, 0, 'dispatching window dispatches no step_turn');
  assert.equal(roleTurns, 0);

  // Once the original submit reports its completed result, the same attempt is consumed and the step
  // continues normally. It never becomes a permanently-stuck non-current ghost.
  gateway.ledger.accept(attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'submit-task' }, { executionStatus: 'completed', resultSummary: 'done' });
  await gateway.reconcile();
  view = gateway.ledger.get(ORIGIN, jobId);
  assert.equal(view.steps![0]!.status, 'passed');
  assert.equal(roleTurns, 0, 'the completed submit result is consumed without a duplicate turn');
});

test('a later canceled ghost cannot overwrite a completed step_role attempt: the driver passes instead of blocking', async () => {
  const ledger = new JobLedger(undefined, (_state: LedgerState) => {});
  const prepared = seed(ledger);
  const jobId = prepared.job.jobId;
  const completedId = prepared.attempt.attemptId;
  ledger.markDispatching(completedId);
  ledger.accept(completedId, { provider: 'a2a', remote: 'fixture', taskId: 'real-task' }, {
    executionStatus: 'completed', resultSummary: 'done', resultRevision: 'r1', resultDigest: 'a'.repeat(64),
  });

  await new Promise(resolve => setTimeout(resolve, 2));
  const ghost = ledger.prepare({ originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:fixture' }, operation: 'step_turn',
    input: {}, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.markDispatching(ghost.attempt.attemptId);
  ledger.accept(ghost.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'ghost-task' }, { executionStatus: 'canceled' });
  const attempts = ledger.get(ORIGIN, jobId).attempts;
  const completed = attempts.find(attempt => attempt.attemptId === completedId)!;
  const canceledGhost = attempts.find(attempt => attempt.attemptId === ghost.attempt.attemptId)!;
  assert.equal(completed.executionStatus, 'completed');
  assert.equal(canceledGhost.executionStatus, 'canceled');
  assert.ok(canceledGhost.updatedAt >= completed.updatedAt, 'the ghost has a later updatedAt than the completed result');

  let turns = 0;
  const adapter: StepDriverAdapter = {
    async runRoleTurn() { turns += 1; return { status: 'completed', sessionId: 'should-not-run', outputText: 'x' }; },
    async runScriptGate() { return { passed: true, artifacts: [] }; },
  };
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const step = ledger.get(ORIGIN, jobId).steps![0]!;
  assert.equal(step.status, 'passed');
  assert.equal(step.blockedReason, undefined);
  assert.equal(turns, 0, 'the completed attempt is consumed rather than re-dispatched');
});

test('prepared and dispatching attempts are derived in-flight until terminal', () => {
  const ledger = new JobLedger(undefined, (_state: LedgerState) => {});
  const prepared = seed(ledger);
  const id = prepared.attempt.attemptId;
  assert.deepEqual(ledger.get(ORIGIN, prepared.job.jobId).inFlightAttemptIds, [id]);
  ledger.markDispatching(id);
  assert.deepEqual(ledger.get(ORIGIN, prepared.job.jobId).inFlightAttemptIds, [id]);
  ledger.accept(id, { taskId: 'task-1' }, { executionStatus: 'working' });
  assert.deepEqual(ledger.get(ORIGIN, prepared.job.jobId).inFlightAttemptIds, [id]);
  ledger.observe(id, { executionStatus: 'completed' });
  assert.deepEqual(ledger.get(ORIGIN, prepared.job.jobId).inFlightAttemptIds, []);
});

test('a non-current in-flight ghost cannot deadlock a slot that already has a completed attempt', async () => {
  const ledger = new JobLedger(undefined, (_state: LedgerState) => {});
  const seeded = seed(ledger);
  const jobId = seeded.job.jobId;
  // The old submit stays in-flight forever as a non-current ghost ...
  ledger.markDispatching(seeded.attempt.attemptId);
  ledger.accept(seeded.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'ghost' }, { executionStatus: 'working' });
  // ... while the actual step_turn result is completed and is the current attempt.
  const real = ledger.prepare({ originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:fixture' }, operation: 'step_turn',
    input: {}, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.markDispatching(real.attempt.attemptId);
  ledger.accept(real.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'real' }, {
    executionStatus: 'completed', resultSummary: 'done', resultRevision: 'r1', resultDigest: 'a'.repeat(64),
  });
  assert.equal(ledger.get(ORIGIN, jobId).currentAttemptId, real.attempt.attemptId);
  let turns = 0;
  const result = await advanceStepJob(ledger, {
    async runRoleTurn() { turns += 1; return { status: 'completed', sessionId: 'x', outputText: 'x' }; },
    async runScriptGate() { return { passed: true, artifacts: [] }; },
  }, ORIGIN, jobId);
  assert.notEqual(result.reason, 'waiting-turn');
  assert.equal(ledger.get(ORIGIN, jobId).steps![0]!.status, 'passed');
  assert.equal(turns, 0);
});

test('gateway advanceStepJobs still claims a completed current attempt while a non-current ghost is in flight', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'step-job-ghost-'));
  const gateway = new RemoteAgentGateway({ stateDirectory: join(root, 'state'), port: 0, storageBackend: 'json',
    pollIntervalMs: 60_000, remotes: {} });
  t.after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }); });
  await (gateway as unknown as { reconciling?: Promise<void> }).reconciling;
  (gateway as unknown as { probeTarget: () => Promise<void> }).probeTarget = async () => {};
  const seeded = seed(gateway.ledger);
  const jobId = seeded.job.jobId;
  gateway.ledger.markDispatching(seeded.attempt.attemptId);
  gateway.ledger.accept(seeded.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'ghost' }, { executionStatus: 'working' });
  const real = gateway.ledger.prepare({ originSessionId: ORIGIN, jobId, targetSnapshot: { targetId: 'host:fixture' }, operation: 'step_turn',
    input: {}, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  gateway.ledger.markDispatching(real.attempt.attemptId);
  gateway.ledger.accept(real.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'real' }, {
    executionStatus: 'completed', resultSummary: 'done', resultRevision: 'r1', resultDigest: 'a'.repeat(64),
  });
  let turns = 0;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => ({
    async runRoleTurn() { turns += 1; return { status: 'completed', sessionId: 'x', outputText: 'x' }; },
    async runScriptGate() { return { passed: true, artifacts: [] }; },
  });
  await gateway.reconcile();
  assert.equal(gateway.ledger.get(ORIGIN, jobId).steps![0]!.status, 'passed');
  assert.equal(turns, 0);
});
