import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileAsyncTodosToStepWorkflow, normalizeQueueTodoInputs,
} from '../src/execution/async-todo-compiler.js';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import { prepareStepWorkflow } from '../src/execution/step-driver.js';

const ORIGIN = 'root';

function seedQueue(ledger: JobLedger, todos: Array<Record<string, unknown>>): string {
  const inputs = normalizeQueueTodoInputs(todos);
  const compiled = compileAsyncTodosToStepWorkflow(inputs);
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
    asyncTodoQueue: { queueId: 'queue-collision', contracts: compiled.todos.map(todo => ({ input: todo.input, stepId: todo.stepId })) },
  });
  return prepared.job.jobId;
}

test('queue delivery dedupe does not collide on ("a","bc") vs ("ab","c")', () => {
  const ledger = new JobLedger(undefined, (_next: LedgerState) => {});
  const jobId = seedQueue(ledger, [
    { todoId: 't1', title: '步骤 1', goal: '完成 1' },
    { todoId: 't2', title: '步骤 2', goal: '完成 2' },
  ]);
  const stepIds = ledger.get(ORIGIN, jobId).steps!.map(step => step.stepId);
  // Concatenating path+digest would collapse both pairs into "abc"; the NUL separator keeps them distinct.
  ledger.transitionJobStep(ORIGIN, jobId, stepIds[0]!, { type: 'submit', resultRevision: 'r1', resultDigest: 'd1', frozenArtifacts: [{ path: 'a', digest: 'bc' }] });
  ledger.transitionJobStep(ORIGIN, jobId, stepIds[1]!, { type: 'submit', resultRevision: 'r2', resultDigest: 'd2', frozenArtifacts: [{ path: 'ab', digest: 'c' }] });

  const view = ledger.get(ORIGIN, jobId);
  assert.equal(view.executionStatus, 'completed');
  const aggregate = view.attempts.find(attempt => attempt.attemptId === view.queueDelivery?.attemptId)!;
  const artifacts = aggregate.result?.resultArtifacts as Array<{ path: string; sha256: string }>;
  assert.deepEqual(artifacts.map(item => [item.path, item.sha256]), [['a', 'bc'], ['ab', 'c']],
    'both distinct (path, digest) pairs survive the aggregate dedupe');

  // A genuine duplicate (same path and digest) still deduplicates.
  const ledger2 = new JobLedger(undefined, (_next: LedgerState) => {});
  const jobId2 = seedQueue(ledger2, [
    { todoId: 't1', title: '步骤 1', goal: '完成 1' },
    { todoId: 't2', title: '步骤 2', goal: '完成 2' },
  ]);
  const stepIds2 = ledger2.get(ORIGIN, jobId2).steps!.map(step => step.stepId);
  const dup = [{ path: 'a', digest: 'bc' }];
  ledger2.transitionJobStep(ORIGIN, jobId2, stepIds2[0]!, { type: 'submit', resultRevision: 'r1', resultDigest: 'd1', frozenArtifacts: dup });
  ledger2.transitionJobStep(ORIGIN, jobId2, stepIds2[1]!, { type: 'submit', resultRevision: 'r2', resultDigest: 'd2', frozenArtifacts: dup });
  const view2 = ledger2.get(ORIGIN, jobId2);
  const aggregate2 = view2.attempts.find(attempt => attempt.attemptId === view2.queueDelivery?.attemptId)!;
  assert.deepEqual(aggregate2.result?.resultArtifacts, [{ path: 'a', sha256: 'bc' }], 'identical pairs still deduplicate');
});
