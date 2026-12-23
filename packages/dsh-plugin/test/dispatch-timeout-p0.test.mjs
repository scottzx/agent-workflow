import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCoordinatorArguments } from '../dist/coordinator-spec.js';
import { runCoordinatorTool } from '../dist/coordinator-tools.js';
import { resetCoordinatorClientRequestCache } from '../dist/coordinator-client-request.js';

test('validateCoordinatorArguments allows 1-step selectedOptions without optionMode and rejects select+selectedOptions', () => {
  const validated = validateCoordinatorArguments('task', {
    action: 'dispatch', todoId: 'todo-x', targetId: 'host:1',
    selectedOptions: { kind: 'standard', confirmDefault: true },
  });
  assert.equal('error' in validated, false);
  const conflict = validateCoordinatorArguments('task', {
    action: 'dispatch', todoId: 'todo-x', targetId: 'host:1',
    optionMode: 'select', selectedOptions: { kind: 'standard', confirmDefault: true },
  });
  assert.equal('error' in conflict, true);
});

test('coordinator-tools timeout returns structured outcome=unknown and reuses stable clientRequestId on retry, then clears on success', async () => {
  resetCoordinatorClientRequestCache();
  const seenIds = [];
  let failOnce = true;
  const gateway = {
    async invoke(method, params) {
      if (method === 'session_bind') return { ok: true };
      if (method === 'async_todo_dispatch') {
        seenIds.push(String(params.clientRequestId));
        if (failOnce) {
          failOnce = false;
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          throw err;
        }
        return { jobId: 'job-1', attemptId: 'att-1', executionStatus: 'input_required', awaitingOptions: true };
      }
      if (method === 'execution_continue') {
        seenIds.push(String(params.clientRequestId));
        return { jobId: 'job-1', attemptId: 'att-2', executionStatus: 'working', started: true };
      }
      return {};
    },
  };
  const ctx = { sessionId: 'sess-timeout-1' };
  const first = await runCoordinatorTool(gateway, ctx, 'task', {
    action: 'dispatch', targetId: 'host:local', optionMode: 'select', todoId: 'todo-t1',
  });
  assert.equal(first.outcome, 'unknown');
  assert.equal(typeof first.clientRequestId, 'string');
  assert.ok(first.reconcile?.hint);

  const retry = await runCoordinatorTool(gateway, ctx, 'task', {
    action: 'dispatch', targetId: 'host:local', optionMode: 'select', todoId: 'todo-t1',
  });
  assert.equal(retry.jobId, 'job-1');
  assert.equal(retry.clientRequestId, first.clientRequestId);
  assert.equal(retry.displayState, 'awaiting_options_confirmation');
  assert.equal(seenIds[0], seenIds[1]);

  // After success, two subsequent continues on the same job get distinct clientRequestIds (no conflict).
  const c1 = await runCoordinatorTool(gateway, ctx, 'task', { action: 'continue', jobId: 'job-1', prompt: 'round 2' });
  const c2 = await runCoordinatorTool(gateway, ctx, 'task', { action: 'continue', jobId: 'job-1', prompt: 'round 3' });
  assert.notEqual(c1.clientRequestId, c2.clientRequestId);
});
