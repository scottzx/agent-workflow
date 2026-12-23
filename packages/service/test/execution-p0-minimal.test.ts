import assert from 'node:assert/strict';
import test from 'node:test';
import {
  initializeSteps,
  type StepDefinition,
  foldStepsToExecutionStatus,
} from '../src/execution/step-orchestration.js';
import { JobLedger, queueDeliveryArtifactDedupKey, type LedgerState } from '../src/execution/ledger.js';
import { todoJobFactsOf } from '../src/execution/async-todo.js';
import { projectExecutionFields } from '../src/execution/execution-projection.js';

const target = { targetId: 'ppt', configVersion: 1, connectionId: 'local', connectionVersion: 1, provider: 'a2a', remote: 'dsh' };
const baseInput = { originSessionId: 'root', targetSnapshot: target, input: { prompt: 'work', cwd: '/project' } };

const stepDefs: StepDefinition[] = [{ stepId: 'run', title: 'Run', gates: { humanGate: false } }];

function fixture() {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  return { ledger, saved: () => saved! };
}

test('unknown/submission_unknown current attempt does not fold multi-step job to working', () => {
  const { ledger } = fixture();
  const prepared = ledger.prepare({ ...baseInput, stepDefinitions: stepDefs, clientRequestId: 'fold-1' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.markUnknown(prepared.attempt.attemptId, 'dispatch timed out');
  const view = ledger.get('root', prepared.job.jobId);
  assert.equal(view.attempts[0]?.submissionStatus, 'submission_unknown');
  assert.equal(view.executionStatus, 'input_required');
  assert.notEqual(view.executionStatus, 'working');
});

test('ledger view projects submissionStatus, unresolvedAttemptIds and awaitingOptions hints', () => {
  const { ledger } = fixture();
  const prepared = ledger.prepare({ ...baseInput, clientRequestId: 'proj-1' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.markUnknown(prepared.attempt.attemptId, 'lost');
  const hinted = ledger.getExecutionView('root', prepared.job.jobId, { awaitingOptions: true, optionSelection: { kind: 'standard' } });
  assert.equal(hinted.submissionStatus, 'submission_unknown');
  assert.deepEqual(hinted.unresolvedAttemptIds, [prepared.attempt.attemptId]);
  assert.equal(hinted.awaitingOptions, true);
  assert.deepEqual(hinted.optionSelection, { kind: 'standard' });
});

test('todoJobFactsOf carries submission projection from current attempt', () => {
  const { ledger } = fixture();
  const prepared = ledger.prepare({ ...baseInput, clientRequestId: 'todo-facts' });
  ledger.markDispatching(prepared.attempt.attemptId);
  ledger.accept(prepared.attempt.attemptId, { taskId: 't1' }, { executionStatus: 'input_required' });
  const job = ledger.get('root', prepared.job.jobId);
  const attempt = job.attempts[0]!;
  const facts = todoJobFactsOf(job, attempt.result, attempt, { awaitingOptions: true });
  assert.equal(facts.submissionStatus, 'accepted');
  assert.equal(facts.awaitingOptions, true);
});

test('same clientRequestId awaiting-options convergence resets unknown without new attempt id', () => {
  const { ledger } = fixture();
  const first = ledger.prepare({ ...baseInput, clientRequestId: 'conv-req' });
  ledger.markDispatching(first.attempt.attemptId);
  ledger.markUnknown(first.attempt.attemptId, 'timeout');
  assert.throws(() => ledger.prepare({
    ...baseInput,
    jobId: first.job.jobId,
    clientRequestId: 'other-id',
    operation: 'continue',
    input: { prompt: 'retry' },
  }), /submission_unknown/);
  const converged = ledger.prepare({
    ...baseInput,
    jobId: first.job.jobId,
    clientRequestId: 'conv-req',
    operation: 'continue',
    input: { selectedOptions: { kind: 'standard', provider: 'p', model: 'm' } },
    requestDigestInput: { selectedOptions: { kind: 'standard', provider: 'p', model: 'm' } },
    submissionUnknownConvergence: 'awaiting_options',
  });
  assert.equal(converged.idempotent, true);
  assert.equal(converged.attempt.attemptId, first.attempt.attemptId);
  assert.equal(converged.attempt.submissionStatus, 'prepared');
  assert.equal(converged.attempt.executionStatus, 'input_required');
  assert.deepEqual(ledger.get('root', first.job.jobId).unresolvedAttemptIds, []);
  const attempts = ledger.get('root', first.job.jobId).attempts;
  assert.equal(attempts.length, 1);
});

test('new clientRequestId continue after convergence creates a second attempt only once', () => {
  const { ledger } = fixture();
  const first = ledger.prepare({ ...baseInput, clientRequestId: 'conv-new-1' });
  ledger.markDispatching(first.attempt.attemptId);
  ledger.markUnknown(first.attempt.attemptId, 'timeout');
  const second = ledger.prepare({
    ...baseInput,
    jobId: first.job.jobId,
    clientRequestId: 'conv-new-2',
    operation: 'continue',
    input: { prompt: 'go' },
    submissionUnknownConvergence: 'awaiting_options',
  });
  assert.equal(second.idempotent, false);
  assert.notEqual(second.attempt.attemptId, first.attempt.attemptId);
  assert.equal(first.attempt.submissionStatus, 'prepared');
  assert.equal(second.attempt.submissionStatus, 'prepared');
});

test('findJobAttemptByClientRequestId resolves hot state and survives restart archive replay', () => {
  const f = fixture();
  const prepared = f.ledger.prepare({ ...baseInput, clientRequestId: 'lookup-1' });
  const hot = f.ledger.findJobAttemptByClientRequestId('root', 'lookup-1', 'submit');
  assert.deepEqual(hot, {
    jobId: prepared.job.jobId,
    attemptId: prepared.attempt.attemptId,
    executionStatus: prepared.job.executionStatus,
    submissionStatus: 'prepared',
  });
  const restored = new JobLedger(f.saved(), () => {});
  restored.setArchivedRequestLookup(() => undefined);
  const after = restored.findJobAttemptByClientRequestId('root', 'lookup-1', 'submit');
  assert.equal(after?.attemptId, prepared.attempt.attemptId);
});

test('foldStepsToExecutionStatus preserves input_required when step is running but attempt unknown', () => {
  const steps = initializeSteps(stepDefs, new Date().toISOString());
  const folded = foldStepsToExecutionStatus(steps, {
    currentAttempt: { submissionStatus: 'submission_unknown', executionStatus: 'unknown' },
  });
  assert.equal(folded, 'input_required');
});

test('projectExecutionFields is pure helper used by views', () => {
  const fields = projectExecutionFields(
    { jobId: 'j', executionStatus: 'unknown', unresolvedAttemptIds: ['a1'] },
    { attemptId: 'a1', submissionStatus: 'submission_unknown', executionStatus: 'unknown' } as any,
    { awaitingOptions: true },
  );
  assert.equal(fields.submissionStatus, 'submission_unknown');
  assert.deepEqual(fields.unresolvedAttemptIds, ['a1']);
  assert.equal(fields.awaitingOptions, true);
});

test('queueDeliveryArtifactDedupKey is unambiguous under path/digest concatenation', () => {
  const left = queueDeliveryArtifactDedupKey('a', 'bc');
  const right = queueDeliveryArtifactDedupKey('ab', 'c');
  assert.notEqual(left, right);
  assert.notEqual(left, 'a' + 'bc');
  assert.notEqual(right, 'ab' + 'c');
  assert.equal(left, 'a\0bc');
  assert.equal(right, 'ab\0c');
});
