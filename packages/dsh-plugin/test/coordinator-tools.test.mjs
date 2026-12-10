/**
 * The Layer B coordinator tools: strict contract, security defaults and executor behaviour.
 *
 * These tests run with a fake gateway (no DSH host, no network), so they cover exactly what the
 * three surfaces share: the schema, the strict validator, the coach stamping, the auto-bind, the
 * compact projections and the safe atomic-task scan.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewHandBack } from '../dist/review.js';
import { COORDINATOR_TOOLS, coordinatorDshParameters, coordinatorMcpTools, validateCoordinatorArguments } from '../dist/coordinator-spec.js';
import { runCoordinatorTool, runCoordinatorToolText, resetCoordinatorBindingCache } from '../dist/coordinator-tools.js';

const NAMES = ['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
  'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read', 'todo_list', 'todo_update'];

/**
 * The real host module, when this machine has one. `@deepseek-ai/dsh-tools` ships INSIDE the DSH app
 * bundle, so a CI box legitimately has no copy: the assertion below is guarded by an existence probe and
 * the offline equivalent validator always runs. That keeps the regression check hermetic while still
 * letting a developer box prove the very same tree the host would compile.
 */
const HOST_TOOLS_CANDIDATES = [
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
];

const ctx = { sessionId: 'coach-session', defaultHost: 'dsh-local', cwd: '/workspace/project',
  workbench: { url: 'http://127.0.0.1:36814', token: 'wb-token' } };
const run = (gateway, name, args, context = ctx) => runCoordinatorTool(gateway, context, name, args);

function fakeGateway(handlers) {
  const calls = [];
  return { calls, invoke: async (method, params) => {
    calls.push({ method, params: JSON.parse(JSON.stringify(params ?? {})) });
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`unexpected gateway method: ${method}`);
    return typeof handler === 'function' ? handler(params) : handler;
  } };
}

test('the contract names exactly 13 tools; every MCP schema is closed and forbids originSessionId', () => {
  assert.deepEqual(COORDINATOR_TOOLS.map(tool => tool.name), NAMES);
  const tools = coordinatorMcpTools();
  assert.equal(tools.length, 13);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must be closed`);
    assert.equal('originSessionId' in tool.inputSchema.properties, false, `${tool.name} must not accept originSessionId`);
    const spec = COORDINATOR_TOOLS.find(candidate => candidate.name === tool.name);
    assert.deepEqual(tool.inputSchema.required, [...spec.required]);
  }
  // Spot-check the shapes the rest of the system relies on.
  const dispatch = tools.find(tool => tool.name === 'task_dispatch');
  // PR-C: `prompt` is no longer a TOP-LEVEL requirement — a Todo dispatch carries a `goal` per item and
  // the conditional rule lives in `validateCoordinatorArguments()` (see the dedicated test below).
  assert.deepEqual(dispatch.inputSchema.required, []);
  assert.ok(dispatch.inputSchema.properties.todo, 'task_dispatch accepts one inline todo');
  assert.ok(dispatch.inputSchema.properties.todos, 'task_dispatch accepts an ordered todos queue');
  assert.equal(dispatch.inputSchema.properties.todos.minItems, 2);
  assert.equal(dispatch.inputSchema.properties.todos.maxItems, 50);
  assert.equal(dispatch.inputSchema.properties.todos.items.additionalProperties, false);
  const reviewTool = tools.find(tool => tool.name === 'task_review');
  assert.ok(reviewTool.inputSchema.properties.todoId, 'task_review accepts a queue item id');
  const todoListTool = tools.find(tool => tool.name === 'todo_list');
  assert.deepEqual(todoListTool.inputSchema.required, []);
  assert.deepEqual(todoListTool.inputSchema.properties.lifecycle.enum, ['active', 'parked_waiting', 'blocked_human', 'terminal']);
  const todoUpdateTool = tools.find(tool => tool.name === 'todo_update');
  assert.deepEqual(todoUpdateTool.inputSchema.required, ['items']);
  assert.equal(todoUpdateTool.inputSchema.properties.items.maxItems, 50);
  assert.equal(todoUpdateTool.inputSchema.properties.items.items.additionalProperties, false);
  const review = tools.find(tool => tool.name === 'task_review');
  assert.deepEqual(review.inputSchema.properties.reviewStatus.enum, ['accepted', 'changes_requested', 'rejected']);
  const capture = tools.find(tool => tool.name === 'exemplar_capture');
  assert.deepEqual(capture.inputSchema.properties.source.required, ['kind']);
  assert.equal(capture.inputSchema.properties.source.additionalProperties, undefined, 'the nested object is described structurally');
});

test('the strict validator rejects a self-asserted originSessionId and any unknown key', () => {
  assert.deepEqual(validateCoordinatorArguments('task_get', { jobId: 'j1' }), { ok: true, value: { jobId: 'j1' } });
  assert.equal(validateCoordinatorArguments('task_get', { jobId: 'j1', originSessionId: 'x' }).ok, false);
  assert.equal(validateCoordinatorArguments('task_get', { jobId: 'j1', extra: true }).ok, false);
  assert.equal(validateCoordinatorArguments('task_get', {}).ok, false, 'jobId is required');
  assert.equal(validateCoordinatorArguments('task_list', { limit: 101 }).ok, false);
  assert.equal(validateCoordinatorArguments('task_list', { limit: 0 }).ok, false);
  assert.equal(validateCoordinatorArguments('task_review', { jobId: 'j', reviewStatus: 'maybe', note: 'n' }).ok, false);
  assert.equal(validateCoordinatorArguments('exemplar_capture', { source: { kind: 'job', jobId: 'j' }, annotation: { whyWorthDistilling: 'w' } }).ok, true);
  assert.equal(validateCoordinatorArguments('exemplar_capture', { source: { kind: 'job' }, annotation: {} }).ok, false, 'whyWorthDistilling is required');
  assert.equal(validateCoordinatorArguments('nope', {}).ok, false);
});

test('task_dispatch keeps a conditional prompt rule: traditional needs it, Todo mode treats prompt as optional', () => {
  // Traditional dispatch: unchanged — `prompt` is mandatory even though it left the top-level `required`.
  assert.deepEqual(validateCoordinatorArguments('task_dispatch', { targetId: 't' }),
    { ok: false, error: 'prompt is required' });
  assert.equal(validateCoordinatorArguments('task_dispatch', { prompt: 'go' }).ok, true);
  // Todo mode: no `prompt`, each item carries its own `goal`.
  const single = validateCoordinatorArguments('task_dispatch', { targetId: 't', todo: { todoId: 't-1', title: 'T', goal: 'G' } });
  assert.equal(single.ok, true, JSON.stringify(single));
  const queue = validateCoordinatorArguments('task_dispatch', { targetId: 't', todos: [
    { todoId: 'a', title: 'A', goal: 'GA' }, { todoId: 'b', title: 'B', goal: 'GB' }] });
  assert.equal(queue.ok, true, JSON.stringify(queue));
  // Mutual exclusion and the goal requirement.
  assert.equal(validateCoordinatorArguments('task_dispatch', { targetId: 't',
    todo: { todoId: 't-1', title: 'T', goal: 'G' }, todos: [{ goal: 'x' }, { goal: 'y' }] }).ok, false);
  // S4 / §6.2: `prompt` is OPTIONAL with a Todo plan — it is batch-level context, not the instruction.
  const withPrompt = validateCoordinatorArguments('task_dispatch', { targetId: 't', prompt: 'go', todo: { todoId: 't-1', title: 'T', goal: 'G' } });
  assert.equal(withPrompt.ok, true, JSON.stringify(withPrompt));
  assert.equal(withPrompt.value.prompt, 'go', 'the supplement survives validation');
  const queueWithPrompt = validateCoordinatorArguments('task_dispatch', { targetId: 't', prompt: 'go',
    todos: [{ todoId: 'a', goal: 'GA' }, { todoId: 'b', goal: 'GB' }] });
  assert.equal(queueWithPrompt.ok, true, JSON.stringify(queueWithPrompt));
  assert.equal(validateCoordinatorArguments('task_dispatch', { targetId: 't', todo: { todoId: 't-1', title: 'T' } }).ok, false, 'todo.goal is required');
  assert.equal(validateCoordinatorArguments('task_dispatch', { targetId: 't', todos: [{ todoId: 'a', goal: 'g' }, { todoId: 'b', title: 'B' }] }).ok, false,
    'every queue item needs a goal');
  assert.equal(validateCoordinatorArguments('task_dispatch', { targetId: 't', todos: [{ todoId: 'a', goal: 'g' }] }).ok, false, 'a queue needs at least 2 items');

  // todo_update: a delete carries only { todoId, delete:true }; every other item needs a goal.
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ todoId: 't-1', delete: true }] }).ok, true);
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ delete: true }] }).ok, false);
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ delete: true, goal: 'g' }] }).ok, false,
    'a delete must not smuggle a goal');
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ title: 'T' }] }).ok, false);
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ title: 'T', goal: 'G' }] }).ok, true);
  assert.equal(validateCoordinatorArguments('todo_update', { items: [] }).ok, true, 'an empty batch is caught by the gateway, not the schema');
  // S5: a `number` bound binds exactly like an `integer` one — `rubric.threshold` is 0..1.
  const rubric = (threshold) => ({ items: [{ todoId: 'a', title: 'T', goal: 'G', gates: { rubric: { threshold } } }] });
  assert.equal(validateCoordinatorArguments('todo_update', rubric(1.5)).ok, false, 'threshold > 1 is refused');
  assert.equal(validateCoordinatorArguments('todo_update', rubric(1.5)).error, 'items[0].gates.rubric.threshold: must be <= 1');
  assert.equal(validateCoordinatorArguments('todo_update', rubric(-0.1)).ok, false, 'threshold < 0 is refused');
  assert.equal(validateCoordinatorArguments('todo_update', rubric(-0.1)).error, 'items[0].gates.rubric.threshold: must be >= 0');
  assert.equal(validateCoordinatorArguments('todo_update', rubric(0.7)).ok, true);
  assert.equal(validateCoordinatorArguments('todo_update', rubric(Number.POSITIVE_INFINITY)).ok, false, 'a non-finite number is refused');
  // A Todo plan never carries a caller originSessionId.
  assert.equal(validateCoordinatorArguments('todo_update', { items: [{ goal: 'g' }], originSessionId: 'x' }).ok, false);
});

test('task_dispatch binds once, fills the default title and honours a fixed-role target', async () => {
  resetCoordinatorBindingCache();
  const gateway = fakeGateway({
    session_bind: (params) => ({ originSessionId: params.originSessionId }),
    execution_target_list: { targets: [
      { targetId: 'role-1', kind: 'resident_agent', roleId: 'delivery', enabled: true, binding: { cwd: '/fixed', roleId: 'delivery' } },
      { targetId: 'host-1', kind: 'agent_host', enabled: true },
    ] },
    execution_get: (params) => ({ sourceId: 'src-1', jobId: params.jobId }),
    execution_submit: (params) => ({ jobId: 'job-1', attemptId: 'att-1', executionStatus: 'submitted', targetId: params.targetId, traceId: 'trace-1', taskId: 'task-1' }),
  });
  const first = await run(gateway, 'task_dispatch', { prompt: '做一份季度汇报\n第二行', targetId: 'host-1', cwd: '/w', agentPreset: 'claude' }, ctx);
  assert.equal(first.jobId, 'job-1');
  assert.equal(first.traceId, 'trace-1');
  assert.equal(first.taskId, 'task-1');
  assert.deepEqual(gateway.calls.map(call => call.method), ['session_bind', 'execution_target_list', 'execution_submit']);
  const submit = gateway.calls.find(call => call.method === 'execution_submit').params;
  assert.equal(submit.originSessionId, 'coach-session');
  assert.deepEqual(submit.initiatedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });
  assert.equal(submit.title, '做一份季度汇报 第二行', 'the default title is a single-line prompt summary');
  assert.equal(submit.input.cwd, '/w');
  assert.equal(submit.input.agentPreset, 'claude');

  // A second dispatch in the same process never rebinds.
  await run(gateway, 'task_dispatch', { prompt: 'x', targetId: 'role-1', cwd: '/w', agentPreset: 'claude' }, ctx);
  assert.equal(gateway.calls.filter(call => call.method === 'session_bind').length, 1);
  const fixed = gateway.calls.filter(call => call.method === 'execution_submit').at(-1).params;
  assert.equal('cwd' in fixed.input, false, 'a fixed-role/fixed-cwd target never receives cwd');
  assert.equal('agentPreset' in fixed.input, false, 'a fixed-role target never receives agentPreset');

  // parentJobId / replacesJobId become explicit refs resolved through execution_get.
  await run(gateway, 'task_dispatch', { prompt: 'y', targetId: 'host-1', parentJobId: 'parent-1', replacesJobId: 'old-1' }, ctx);
  const chained = gateway.calls.filter(call => call.method === 'execution_submit').at(-1).params;
  assert.deepEqual(chained.parentJobRef, { sourceId: 'src-1', jobId: 'parent-1' });
  assert.deepEqual(chained.replacesJobRef, { sourceId: 'src-1', jobId: 'old-1' });
});

test('task_dispatch auto-selects only a unique enabled agent_host and fails closed otherwise', async () => {
  resetCoordinatorBindingCache();
  const one = fakeGateway({
    session_bind: {}, execution_submit: () => ({ jobId: 'j' }),
    execution_target_list: { targets: [{ targetId: 'only', kind: 'agent_host', enabled: true }, { targetId: 'off', kind: 'agent_host', enabled: false }] },
  });
  const dispatched = await run(one, 'task_dispatch', { prompt: 'x' }, ctx);
  assert.equal(dispatched.jobId, 'j');
  assert.equal(one.calls.find(call => call.method === 'execution_submit').params.targetId, 'only');

  resetCoordinatorBindingCache();
  const many = fakeGateway({ session_bind: {}, execution_target_list: { targets: [
    { targetId: 'a', kind: 'agent_host', enabled: true }, { targetId: 'b', kind: 'agent_host', enabled: true }] } });
  await assert.rejects(run(many, 'task_dispatch', { prompt: 'x' }, ctx), /target_list/);
  assert.equal(many.calls.some(call => call.method === 'execution_submit'), false);

  // A failed bind is surfaced, never silently swallowed.
  resetCoordinatorBindingCache();
  const brokenBind = fakeGateway({ session_bind: () => { throw new Error('bind down'); } });
  await assert.rejects(run(brokenBind, 'task_dispatch', { prompt: 'x', targetId: 'a' }, ctx), /bind down/);
});

test('task_get stays compact and only reveals the prompt on request', async () => {
  const view = {
    jobId: 'job-1', sourceId: 'src-1', title: 'T', targetId: 'host-1', executionStatus: 'completed', currentAttemptId: 'att-1',
    traceId: 'trace-1', updatedAt: '2026-12-09T00:00:00.000Z', resultSummary: 'done', pendingProcessRequestCount: 2,
    atomicTaskReceipt: { atomicTaskId: 'deck', ok: true }, atomicTaskGate: { required: true, passed: true },
    suggestedNextSteps: [{ taskId: 'a' }], businessAcceptance: { reviewStatus: 'accepted', recordedAt: '2026-12-09T01:00:00.000Z' },
    result: { resultArtifacts: [{ name: 'a.txt' }] },
    attempts: [{ attemptId: 'att-1', executionStatus: 'completed', input: { prompt: 'SECRET-PROMPT' } }],
  };
  const gateway = fakeGateway({ execution_get: view });
  const plain = await run(gateway, 'task_get', { jobId: 'job-1' }, ctx);
  assert.equal(JSON.stringify(plain).includes('SECRET-PROMPT'), false);
  assert.equal(plain.pendingProcessRequestCount, 2);
  assert.deepEqual(plain.resultArtifacts, [{ name: 'a.txt' }]);
  assert.deepEqual(plain.atomicTaskGate, { required: true, passed: true });
  assert.equal(plain.latestAcceptance.reviewStatus, 'accepted');
  assert.equal('attempts' in plain, false);

  const withAttempts = await run(gateway, 'task_get', { jobId: 'job-1', includeAttempts: true }, ctx);
  assert.equal(JSON.stringify(withAttempts).includes('SECRET-PROMPT'), false);
  assert.equal('input' in withAttempts.attempts[0], false);
  const withPrompt = await run(gateway, 'task_get', { jobId: 'job-1', includeAttempts: true, includePrompt: true }, ctx);
  assert.equal(withPrompt.attempts[0].input.prompt, 'SECRET-PROMPT');
});

test('task_review auto-fills the round facts and stamps a coach decision', async () => {
  const gateway = fakeGateway({
    execution_get: { currentAttemptId: 'att-9', resultRevision: 'rev-9', resultDigest: 'a'.repeat(64) },
    execution_review: { businessAcceptance: { reviewStatus: 'accepted', recordedAt: '2026-12-09T00:00:00.000Z' } },
  });
  const accepted = await run(gateway, 'task_review', { jobId: 'job-1', reviewStatus: 'accepted', note: 'ok' }, ctx);
  assert.equal(accepted.recordedAt, '2026-12-09T00:00:00.000Z');
  const review = gateway.calls.find(call => call.method === 'execution_review').params;
  assert.equal(review.attemptId, 'att-9');
  assert.equal(review.resultRevision, 'rev-9');
  assert.equal(review.resultDigest, 'a'.repeat(64));
  assert.deepEqual(review.decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });

  // rejected is recorded as changes_requested but the caller's value is echoed, with the reason kept.
  const rejected = await run(gateway, 'task_review', { jobId: 'job-1', reviewStatus: 'rejected', note: '不合格' }, ctx);
  assert.equal(rejected.reviewStatus, 'rejected');
  assert.equal(rejected.recordedReviewStatus, 'changes_requested');
  const lastReview = gateway.calls.filter(call => call.method === 'execution_review').at(-1).params;
  assert.equal(lastReview.reviewStatus, 'changes_requested');
  assert.equal(lastReview.note, '[rejected] 不合格');
});

test('todo_list / todo_update speak the private RPCs and never leak another origin', async () => {
  const todo = { todoId: 'todo-1', title: '实现登录页', goal: '完成登录页', lifecycle: 'active', advancePolicy: 'coordinator',
    submitMode: 'turn_end', dependsOn: [], order: 1, todoRevision: 3, updatedAt: 'u',
    jobs: [{ jobId: 'job-1', active: true, stepId: 'todo-todo-1', executionStatus: 'working', currentStepId: 'todo-todo-1',
      steps: [{ stepId: 'todo-todo-1', status: 'running' }] }],
    reviews: [{ reviewId: 'r1', reviewStatus: 'accepted', recordedAt: 'r' }] };
  const gateway = fakeGateway({
    async_todo_list: { boardRevision: 7, total: 1, offset: 0, limit: 50, items: [todo] },
    async_todo_upsert: (params) => ({ boardRevision: 8, replayed: false, items: [todo], received: params.items }),
    async_todo_get: { boardRevision: 8, item: todo },
  });
  const listed = await run(gateway, 'todo_list', { lifecycle: 'active', limit: 10 }, ctx);
  assert.equal(listed.boardRevision, 7);
  assert.equal(listed.total, 1);
  assert.equal(listed.todos[0].todoId, 'todo-1');
  assert.equal(listed.todos[0].lifecycle, 'active');
  assert.equal(listed.todos[0].jobs[0].executionStatus, 'working', 'the native job state is projected next to the plan state');
  assert.equal(listed.todos[0].reviewCount, 1);
  const listCall = gateway.calls.find(call => call.method === 'async_todo_list').params;
  assert.equal(listCall.originSessionId, 'coach-session', 'the origin is the authenticated session, never an argument');
  assert.equal(listCall.lifecycle, 'active');

  const updated = await run(gateway, 'todo_update', { items: [
    { todoId: 'todo-1', title: '实现登录页', goal: '完成登录页' }, { todoId: 'todo-2', delete: true }] }, ctx);
  assert.equal(updated.boardRevision, 8);
  assert.equal(updated.replayed, false);
  const upsert = gateway.calls.find(call => call.method === 'async_todo_upsert').params;
  assert.deepEqual(upsert.items[1], { todoId: 'todo-2', delete: true }, 'a delete never carries a goal');
  assert.deepEqual(upsert.decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });
  assert.match(upsert.clientRequestId, /^coordinator:/);
});

test('task_dispatch(todo|todos) routes to async_todo_dispatch and keeps the fixed-role rule', async () => {
  resetCoordinatorBindingCache();
  const gateway = fakeGateway({
    session_bind: {},
    execution_target_list: { targets: [
      { targetId: 'role-1', kind: 'resident_agent', roleId: 'delivery', enabled: true, binding: { cwd: '/fixed' } },
      { targetId: 'host-1', kind: 'agent_host', enabled: true }] },
    execution_get: { sourceId: 'src-1' },
    async_todo_dispatch: (params) => ({ jobId: 'job-9', attemptId: 'att-9', executionStatus: 'submitted', targetId: params.targetId,
      traceId: 'trace-9', boardRevision: 4, todoBindings: [{ todoId: 'todo-1', jobId: 'job-9', stepId: 'todo-todo-1' }] }),
  });
  const single = await run(gateway, 'task_dispatch', { targetId: 'host-1', cwd: '/w',
    todo: { todoId: 'todo-1', title: 'T', goal: 'G' } }, ctx);
  assert.equal(single.jobId, 'job-9');
  assert.equal(single.boardRevision, 4);
  assert.deepEqual(single.todoBindings, [{ todoId: 'todo-1', jobId: 'job-9', stepId: 'todo-todo-1' }]);
  const dispatch = gateway.calls.find(call => call.method === 'async_todo_dispatch').params;
  assert.equal(dispatch.originSessionId, 'coach-session');
  assert.deepEqual(dispatch.todo, { todoId: 'todo-1', title: 'T', goal: 'G' });
  assert.equal('prompt' in dispatch, false, 'the todo goal is the instruction');
  assert.equal(dispatch.cwd, '/w');
  assert.deepEqual(dispatch.initiatedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });
  assert.equal(gateway.calls.some(call => call.method === 'execution_submit'), false, 'the Todo path never uses execution_submit');

  // S4: an optional batch prompt is forwarded verbatim as supplementary context.
  await run(gateway, 'task_dispatch', { targetId: 'host-1', prompt: '批次补充：中文输出',
    todo: { todoId: 'todo-2', title: 'T2', goal: 'G2' } }, ctx);
  const withPrompt = gateway.calls.filter(call => call.method === 'async_todo_dispatch').at(-1).params;
  assert.equal(withPrompt.prompt, '批次补充：中文输出');
  assert.deepEqual(withPrompt.todo, { todoId: 'todo-2', title: 'T2', goal: 'G2' });

  // A fixed-role target still refuses a caller cwd/agentPreset.
  await run(gateway, 'task_dispatch', { targetId: 'role-1', cwd: '/w', agentPreset: 'claude', todos: [
    { todoId: 'a', title: 'A', goal: 'GA' }, { todoId: 'b', title: 'B', goal: 'GB' }] }, ctx);
  const fixed = gateway.calls.filter(call => call.method === 'async_todo_dispatch').at(-1).params;
  assert.equal('cwd' in fixed, false);
  assert.equal('agentPreset' in fixed, false);
  assert.equal(fixed.todos.length, 2);

  // A Todo dispatch refuses a parent ref instead of silently dropping it.
  await assert.rejects(run(gateway, 'task_dispatch', { targetId: 'host-1', parentJobId: 'p-1',
    todo: { todoId: 'todo-1', title: 'T', goal: 'G' } }, ctx), /parentJobId/);
});

test('task_get passes a bound job\'s asyncTodo through and survives a missing board', async () => {
  const gateway = fakeGateway({
    execution_get: { jobId: 'job-1', sourceId: 's', targetId: 'host-1', executionStatus: 'working', currentAttemptId: 'a1',
      traceId: 'job-1', updatedAt: 'u', asyncTodoQueueId: 'queue-1',
      steps: [{ stepId: 'todo-a', asyncTodoId: 'a' }, { stepId: 'todo-b', asyncTodoId: 'b' }] },
    async_todo_get: (params) => params.todoId === 'a'
      ? { boardRevision: 2, item: { todoId: 'a', title: 'A', goal: 'GA', lifecycle: 'active', jobs: [], reviews: [] } }
      : Promise.reject(new Error('gone')),
  });
  const view = await run(gateway, 'task_get', { jobId: 'job-1' }, ctx);
  assert.deepEqual(view.asyncTodo.todoIds, ['a', 'b']);
  assert.equal(view.asyncTodo.queueId, 'queue-1');
  assert.equal(view.asyncTodo.todos.length, 1, 'a board record that no longer exists is skipped, never fatal');
  assert.equal(view.asyncTodo.todos[0].todoId, 'a');

  const plain = fakeGateway({ execution_get: { jobId: 'job-2', executionStatus: 'completed', currentAttemptId: 'a1' } });
  const noBinding = await run(plain, 'task_get', { jobId: 'job-2' }, ctx);
  assert.equal('asyncTodo' in noBinding, false);
  assert.equal(plain.calls.some(call => call.method === 'async_todo_get'), false);
});

test('task_review routes a queue job to async_todo_review and refuses to guess among items', async () => {
  const queueView = (todoIds) => ({ jobId: 'job-1', executionStatus: 'completed', currentAttemptId: 'agg-1',
    asyncTodoQueueId: 'queue-1', steps: todoIds.map(id => ({ stepId: `todo-${id}`, asyncTodoId: id })) });
  const queue = fakeGateway({
    execution_get: queueView(['a', 'b']),
    async_todo_review: { review: { reviewId: 'r', reviewStatus: 'accepted', recordedAt: '2026-12-10T00:00:00.000Z' }, awaitingPerson: false },
  });
  const reviewed = await run(queue, 'task_review', { jobId: 'job-1', todoId: 'a', reviewStatus: 'accepted', note: 'ok' }, ctx);
  assert.equal(reviewed.todoId, 'a');
  assert.equal(reviewed.recordedAt, '2026-12-10T00:00:00.000Z');
  const call = queue.calls.find(entry => entry.method === 'async_todo_review').params;
  assert.equal(call.todoId, 'a');
  assert.equal(call.jobId, 'job-1');
  assert.equal(queue.calls.some(entry => entry.method === 'execution_review'), false);
  assert.deepEqual(call.decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });

  // No todoId on a multi-item queue: refuse, never pick one.
  await assert.rejects(run(queue, 'task_review', { jobId: 'job-1', reviewStatus: 'accepted', note: 'ok' }, ctx), /todoId/);

  // A one-item queue fills the single binding in automatically.
  const one = fakeGateway({ execution_get: queueView(['a']),
    async_todo_review: { review: { recordedAt: 'r' }, awaitingPerson: true, hint: '等人' } });
  const auto = await run(one, 'task_review', { jobId: 'job-1', reviewStatus: 'accepted', note: 'ok' }, ctx);
  assert.equal(auto.todoId, 'a');
  assert.equal(auto.awaitingPerson, true);
  assert.equal(auto.blockedHuman, true);

  // A traditional job keeps the ordinary coach acceptance path byte for byte.
  const traditional = fakeGateway({
    execution_get: { jobId: 'job-2', executionStatus: 'completed', currentAttemptId: 'att-2', resultRevision: 'rev-2', resultDigest: 'a'.repeat(64) },
    execution_review: { businessAcceptance: { reviewStatus: 'accepted', recordedAt: '2026-12-10T01:00:00.000Z' } },
  });
  const plain = await run(traditional, 'task_review', { jobId: 'job-2', reviewStatus: 'accepted', note: 'ok' }, ctx);
  assert.equal(plain.recordedAt, '2026-12-10T01:00:00.000Z');
  assert.equal(traditional.calls.some(entry => entry.method === 'async_todo_review'), false);
  const accepted = traditional.calls.find(entry => entry.method === 'execution_review').params;
  assert.equal(accepted.attemptId, 'att-2');
  assert.equal(accepted.resultRevision, 'rev-2');
});

test('approval_answer stamps coach identity and a generated clientRequestId', async () => {
  const gateway = fakeGateway({ execution_process_answer: (params) => ({
    requestId: params.requestId, status: 'answered', answer: { outcome: params.outcome, clientRequestId: params.clientRequestId } }) });
  const data = await run(gateway, 'approval_answer', { jobId: 'job-1', requestId: 'req-1', outcome: 'approved', note: 'ok' }, ctx);
  assert.equal(data.status, 'answered');
  const params = gateway.calls[0].params;
  assert.match(params.clientRequestId, /^coordinator:/);
  assert.deepEqual(params.decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });
});

test('approval_list summarises a subtree query and the session-wide queue', async () => {
  const request = { requestId: 'req-1', jobId: 'child-1', sourceJobId: 'child-1', kind: 'question', status: 'pending',
    createdAt: '2026-12-09T00:00:00.000Z', deadlineAt: '2026-12-09T00:05:00.000Z',
    questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] };
  const subtree = fakeGateway({ execution_process_requests: { requests: [request] } });
  const listed = await run(subtree, 'approval_list', { jobId: 'parent-1' }, ctx);
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].requestId, 'req-1');
  assert.equal(listed.items[0].sourceJobId, 'child-1');
  assert.equal(listed.items[0].question, '选哪个？');
  assert.equal(listed.items[0].canAnswer, true);

  const queue = fakeGateway({ execution_pending_approvals: { processRequests: [request] } });
  const all = await run(queue, 'approval_list', {}, ctx);
  assert.equal(all.total, 1);
  assert.equal(queue.calls[0].params.originSessionId, 'coach-session');
});

test('target_list scans atomic tasks safely: good loaded, bad reported, symlink never followed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coordinator-tasks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tasks = join(root, '.1agents', 'tasks');
  await mkdir(join(tasks, 'deck'), { recursive: true });
  await writeFile(join(tasks, 'deck', 'task.json'), JSON.stringify({ id: 'deck', version: '1', title: 'Deck',
    gates: { script: { runner: 'node check.js' } }, suggestedNextSteps: [{ taskId: 'a' }, { taskId: 'b' }] }));
  await mkdir(join(tasks, 'broken'), { recursive: true });
  await writeFile(join(tasks, 'broken', 'task.json'), '{ not json');
  const outside = await mkdtemp(join(tmpdir(), 'coordinator-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'task.json'), JSON.stringify({ id: 'evil', version: '1' }));
  await symlink(outside, join(tasks, 'evil'));

  const gateway = fakeGateway({ execution_target_list: { targets: [
    { targetId: 'host-1', kind: 'agent_host', name: 'H', enabled: true },
    { targetId: 'off', kind: 'agent_host', name: 'Off', enabled: false }] } });
  const data = await run(gateway, 'target_list', { cwd: root }, ctx);
  assert.deepEqual(data.targets.map(target => target.targetId), ['host-1']);
  assert.deepEqual(data.atomicTasks.map(task => task.id), ['deck']);
  assert.equal(data.atomicTasks[0].hasScriptGate, true);
  assert.equal(data.atomicTasks[0].suggestedNextStepCount, 2);
  assert.equal(data.invalidTasks.length, 1);
  assert.equal(data.invalidTasks[0].taskDir.endsWith('broken'), true);
  assert.equal(JSON.stringify(data).includes('evil'), false, 'a symlinked task dir is never followed');

  const withDisabled = await run(gateway, 'target_list', { cwd: root, includeDisabled: true }, ctx);
  assert.deepEqual(withDisabled.targets.map(target => target.targetId), ['host-1', 'off']);

  // SHOULD #5: a `.1agents/tasks` directory that is ITSELF a symlink out of the workspace is refused.
  const escapedRoot = await mkdtemp(join(tmpdir(), 'coordinator-escape-'));
  t.after(() => rm(escapedRoot, { recursive: true, force: true }));
  const outsideTasks = await mkdtemp(join(tmpdir(), 'coordinator-outside-tasks-'));
  t.after(() => rm(outsideTasks, { recursive: true, force: true }));
  await mkdir(join(outsideTasks, 'leaked'), { recursive: true });
  await writeFile(join(outsideTasks, 'leaked', 'task.json'), JSON.stringify({ id: 'leaked', version: '1' }));
  await mkdir(join(escapedRoot, '.1agents'), { recursive: true });
  await symlink(outsideTasks, join(escapedRoot, '.1agents', 'tasks'));
  const escaped = await run(gateway, 'target_list', { cwd: escapedRoot }, ctx);
  assert.deepEqual(escaped.atomicTasks, [], 'a symlinked tasks dir is never scanned');
  assert.equal(JSON.stringify(escaped).includes('leaked'), false);
});

async function serve(handler) {
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen); });
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}`, close: () => new Promise(done => server.close(done)) };
}

test('M3: an active A2A executor is refused by HTTP tools/call and the loopback coordinator endpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'coordinator-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = randomBytes(32);
  const secretFile = join(dir, 'review.secret');
  await writeFile(secretFile, secret.toString('base64url'), { mode: 0o600 });
  const review = await ReviewHandBack.open(secretFile);
  const calls = [];
  const gateway = { invoke: async (method) => { calls.push(method); return { jobId: 'job-1' }; } };
  const blocked = id => id === 'a2a-session';
  const run = (sessionId, tool, args) => runCoordinatorToolText(gateway, { ...ctx, sessionId }, tool, args);
  const http = await serve(review.mcpHttpHandler({ runCoordinator: run, hasA2AExecution: blocked }));
  const loop = await serve(review.coordinatorHandler(run, { blocked }));
  t.after(async () => { await http.close(); await loop.close(); });

  const token = createHmac('sha256', secret).update('a2a-session').digest('base64url');
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Oneagents-Session': 'a2a-session' };
  for (const [name, args] of [['telemetry_read', { view: 'trace' }], ['task_dispatch', { prompt: 'x' }]]) {
    const response = await fetch(http.url, { method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await response.json();
    assert.equal(body.result.isError, true, `${name} must be refused`);
    assert.match(body.result.content[0].text, /A2A 执行中/);
    const looped = await fetch(loop.url, { method: 'POST', headers, body: JSON.stringify({ tool: name, arguments: args }) });
    assert.equal(looped.status, 403, `${name} must be refused on the loopback endpoint`);
    assert.equal((await looped.json()).error, 'a2a_execution_in_progress');
  }
  assert.deepEqual(calls, [], 'no gateway request is ever made for a blocked session');

  // Sanity: the very same runners DO work for a session that is not executing an A2A task.
  const open = await serve(review.mcpHttpHandler({ runCoordinator: run, hasA2AExecution: () => false }));
  t.after(() => open.close());
  const token2 = createHmac('sha256', secret).update('coach-session').digest('base64url');
  const response = await fetch(open.url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}`, 'X-Oneagents-Session': 'coach-session' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_get', arguments: { jobId: 'job-1' } } }) });
  const body = await response.json();
  assert.equal(body.result.isError, undefined, body.result.content?.[0]?.text);
  assert.deepEqual(calls, ['execution_get']);
});

test('telemetry_read hits the workbench GET with the bearer token and honours markdown', async () => {
  const seen = [];
  const fetchStub = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, method: init.method });
    return { ok: true, status: 200, text: async () => String(url).includes('handoff') ? 'handoff-markdown' : '{"trace":"body"}' };
  };
  const data = await run(fakeGateway({}), 'telemetry_read', { view: 'trace', traceId: 'trace-1' }, { ...ctx, fetch: fetchStub });
  assert.deepEqual(data, { trace: 'body' });
  assert.equal(seen[0].url, 'http://127.0.0.1:36814/workbench/telemetry/traces/trace-1');
  assert.equal(seen[0].headers.Authorization, 'Bearer wb-token');

  const handoff = await run(fakeGateway({}), 'telemetry_read', { view: 'handoff', format: 'markdown', recentTurns: 3 }, { ...ctx, fetch: fetchStub });
  assert.equal(handoff, 'handoff-markdown');
  assert.match(seen[1].url, /\/workbench\/telemetry\/sessions\/coach-session\/handoff\?/);
  assert.match(seen[1].url, /format=markdown/);
  assert.match(seen[1].url, /recentTurns=3/);

  await assert.rejects(run(fakeGateway({}), 'telemetry_read', { view: 'timeline', format: 'markdown' }, ctx), /markdown/);
  await assert.rejects(run(fakeGateway({}), 'telemetry_read', { view: 'trace' }, { ...ctx, workbench: undefined }), /工作台 URL/);
});

test('exemplar_capture defaults a dsh_session source to the current session/host', async () => {
  const gateway = fakeGateway({ exemplar_capture: (params) => ({ exemplarId: params.exemplarId ?? 'auto', received: params }) });
  const data = await run(gateway, 'exemplar_capture', { source: { kind: 'dsh_session' },
    annotation: { whyWorthDistilling: '好样板' }, businessLine: 'ppt' }, ctx);
  const params = gateway.calls[0].params;
  assert.equal(params.originSessionId, 'coach-session');
  assert.deepEqual(params.source, { kind: 'dsh_session', sessionId: 'coach-session', host: 'dsh-local' });
  assert.equal(params.businessLine, 'ppt');
  assert.equal(data.exemplarId, 'auto');
});

test('task_continue / task_cancel / task_list project the compact rows', async () => {
  const gateway = fakeGateway({
    execution_continue: { jobId: 'job-1', attemptId: 'att-2', executionStatus: 'submitted', traceId: 'trace-1' },
    execution_cancel: { jobId: 'job-1', executionStatus: 'canceled' },
    execution_list: { total: 1, offset: 0, limit: 20, jobs: [{ jobId: 'job-1', title: 'T', executionStatus: 'working', targetId: 'host-1', updatedAt: 'u' }] },
    execution_get: { pendingProcessRequestCount: 1, pendingApprovalId: 'req-1', atomicTaskReceipt: { ok: true }, suggestedNextSteps: [{}] },
  });
  const continued = await run(gateway, 'task_continue', { jobId: 'job-1', prompt: 'go' }, ctx);
  assert.deepEqual(continued, { jobId: 'job-1', attemptId: 'att-2', executionStatus: 'submitted', traceId: 'trace-1' });
  const cancelled = await run(gateway, 'task_cancel', { jobId: 'job-1' }, ctx);
  assert.deepEqual(cancelled, { jobId: 'job-1', executionStatus: 'canceled', cancelled: true });
  const listed = await run(gateway, 'task_list', {}, ctx);
  assert.equal(listed.total, 1);
  assert.equal(listed.jobs[0].pendingProcessRequestCount, 1);
  assert.equal(listed.jobs[0].hasReceipt, true);
  assert.equal(listed.jobs[0].suggestedNextStepCount, 1);
  const text = await runCoordinatorToolText(gateway, ctx, 'task_cancel', { jobId: 'job-1' });
  assert.equal(JSON.parse(text).cancelled, true);
});

test('coordinatorDshParameters strictly satisfies @deepseek-ai/dsh-tools defineTool DSL (no bounds, no items.required, explicit additionalProperties)', () => {
  const annotations = ['description', 'title', 'default', 'examples'];
  const checkNode = (node, path, allowRequired) => {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be an object`);
    const base = [...annotations, ...(allowRequired ? ['required'] : [])];
    if (allowRequired && Object.hasOwn(node, 'required')) {
      assert.equal(node.required, true, `${path}.required must be true when present (never false)`);
    } else {
      assert.equal(Object.hasOwn(node, 'required'), false, `${path}.required is forbidden when allowRequired=false`);
    }
    const allowedByType = {
      string: [...base, 'type', 'enum', 'const'],
      number: [...base, 'type', 'enum', 'const'],
      integer: [...base, 'type', 'enum', 'const'],
      boolean: [...base, 'type', 'enum', 'const'],
      null: [...base, 'type', 'enum', 'const'],
      array: [...base, 'type', 'items'],
      object: [...base, 'type', 'properties', 'additionalProperties'],
    };
    const allowed = new Set(allowedByType[node.type]);
    assert.ok(allowed.size > 0, `${path}.type "${node.type}" is not supported`);
    for (const key of Object.keys(node)) {
      assert.ok(allowed.has(key), `${path}.${key} is not supported by the @deepseek-ai/dsh-tools value schema DSL`);
    }
    if (node.type === 'array' && Object.hasOwn(node, 'items')) {
      checkNode(node.items, `${path}.items`, false);
    }
    if (node.type === 'object') {
      assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be explicitly true or false`);
      if (Object.hasOwn(node, 'properties')) {
        for (const [k, v] of Object.entries(node.properties)) {
          checkNode(v, `${path}.properties.${k}`, true);
        }
      }
    }
  };
  for (const spec of COORDINATOR_TOOLS) {
    const params = coordinatorDshParameters(spec);
    for (const [key, prop] of Object.entries(params)) {
      checkNode(prop, `${spec.name}.parameters.${key}`, true);
    }
  }
  // Sanity: MCP schemas keep their bounds while DSH parameters drop them.
  const dispatchDsh = coordinatorDshParameters(COORDINATOR_TOOLS.find(t => t.name === 'task_dispatch'));
  assert.equal('minLength' in dispatchDsh.prompt, false);
  assert.equal('required' in dispatchDsh.prompt, false, 'PR-C: prompt is conditionally required at execution time only');
  assert.equal('required' in dispatchDsh.targetId, false, 'optional property must omit required');
  assert.equal('required' in dispatchDsh.readOnlyPaths.items, false);
  const exemplarDsh = coordinatorDshParameters(COORDINATOR_TOOLS.find(t => t.name === 'exemplar_capture'));
  assert.equal(exemplarDsh.source.additionalProperties, false);
  assert.equal(exemplarDsh.source.properties.kind.required, true);
  assert.equal('required' in exemplarDsh.source.properties.jobId, false);
  assert.equal(exemplarDsh.annotation.additionalProperties, false);
  assert.equal('required' in exemplarDsh.annotation.properties.humanRedlines.items, false);

  // The nested Todo tree: array bounds stripped, every object explicitly closed, no items.required, and
  // `acceptance.criteria` (the ONLY source-level required field) as a `required: true` property node.
  assert.equal('minItems' in dispatchDsh.todos, false);
  assert.equal('maxItems' in dispatchDsh.todos, false);
  assert.equal(dispatchDsh.todos.items.additionalProperties, false);
  assert.equal('required' in dispatchDsh.todos.items, false);
  const acceptanceDsh = dispatchDsh.todos.items.properties.acceptance;
  assert.equal(acceptanceDsh.additionalProperties, false);
  assert.equal(acceptanceDsh.properties.criteria.required, true);
  assert.equal('minItems' in acceptanceDsh.properties.criteria, false);
  assert.equal('required' in acceptanceDsh.properties.criteria.items, false);
  for (const key of ['gates', 'wakePolicy']) {
    assert.equal(dispatchDsh.todos.items.properties[key].additionalProperties, false, `${key} must be closed`);
  }
  assert.equal(dispatchDsh.todos.items.properties.gates.properties.script.additionalProperties, false);
  assert.equal('required' in dispatchDsh.todos.items.properties.gates.properties.humanGate, false);
  const updateDsh = coordinatorDshParameters(COORDINATOR_TOOLS.find(t => t.name === 'todo_update'));
  assert.equal(updateDsh.items.required, true, 'the required property node keeps required:true');
  assert.equal('maxItems' in updateDsh.items, false);
  assert.equal(updateDsh.items.items.additionalProperties, false);
  const listDsh = coordinatorDshParameters(COORDINATOR_TOOLS.find(t => t.name === 'todo_list'));
  assert.equal('minimum' in listDsh.limit, false);
  assert.equal('required' in listDsh.lifecycle, false);
  assert.deepEqual(listDsh.lifecycle.enum, ['active', 'parked_waiting', 'blocked_human', 'terminal']);
});

/**
 * The offline equivalent of `defineTool()`'s `assertAuthorKeys` compile step.
 *
 * It is intentionally written against the DSL SPEC (not against `coordinatorDshParameters`' internals) so
 * a regression in the converter cannot satisfy it by construction: the tree is re-walked here, every key
 * is checked against an independent whitelist, and the same object is fed to the real host module below
 * whenever this machine has one.
 */
function assertDshCompilable(tools) {
  const annotations = ['description', 'title', 'default', 'examples'];
  const bounds = ['minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'exclusiveMinimum', 'exclusiveMaximum'];
  const walk = (node, path, isRequiredEntry) => {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be an object`);
    for (const bound of bounds) assert.equal(Object.hasOwn(node, bound), false, `${path}.${bound} is a JSON-Schema bound`);
    assert.equal(Object.hasOwn(node, 'required') && Array.isArray(node.required), false, `${path}.required must never be an array`);
    if (Object.hasOwn(node, 'required')) {
      assert.equal(node.required, true, `${path}.required must be true when present`);
      assert.equal(isRequiredEntry, true, `${path}.required may only appear on a required property-map entry`);
    }
    // `required: true` is a PROPERTY-MAP annotation, so it is allowed on any node reached as a
    // `properties.<key>` entry (whatever its type), and forbidden everywhere else — including `array.items`.
    const base = [...annotations, ...(isRequiredEntry ? ['required'] : [])];
    const byType = {
      string: [...base, 'type', 'enum', 'const'],
      number: [...base, 'type', 'enum', 'const'],
      integer: [...base, 'type', 'enum', 'const'],
      boolean: [...base, 'type', 'enum', 'const'],
      array: [...base, 'type', 'items'],
      object: [...base, 'type', 'properties', 'additionalProperties'],
    };
    const allowed = new Set(byType[node.type] ?? []);
    assert.ok(allowed.size > 0, `${path}.type "${node.type}" is unsupported`);
    for (const key of Object.keys(node)) assert.ok(allowed.has(key), `${path}.${key} is unsupported by the host DSL`);
    if (node.enum !== undefined) assert.ok(node.type === 'string' || node.type === 'number' || node.type === 'integer' || node.type === 'boolean',
      `${path}.enum is only valid on a scalar node`);
    if (node.type === 'array') walk(node.items, `${path}.items`, false);
    if (node.type === 'object') {
      assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be explicit`);
      for (const [key, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.properties.${key}`, true);
    }
  };
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.ok(tool.description.length > 0, `${tool.name} needs a description`);
    for (const [key, property] of Object.entries(tool.parameters)) walk(property, `${tool.name}.parameters.${key}`, true);
  }
}

test('the offline DSL compiler accepts all 13 tools, and the REAL host defineTool does too when present', async () => {
  const { existsSync } = await import('node:fs');
  const compiled = COORDINATOR_TOOLS.map(spec => ({ name: spec.name, description: spec.description,
    parameters: coordinatorDshParameters(spec), output: { schema: { type: 'object', additionalProperties: false,
      properties: { message: { type: 'string', required: true } } }, render: () => [] } }));
  assertDshCompilable(compiled);

  const candidate = HOST_TOOLS_CANDIDATES.find(path => existsSync(path));
  if (!candidate) {
    // Hermetic CI: the offline compiler above is the regression gate, and its coverage is asserted so a
    // future "skip everything" edit cannot silently disable it.
    assert.ok(compiled.length === 13);
    return;
  }
  const host = await import(candidate);
  const defineTool = host.defineTool ?? host.default?.defineTool;
  assert.equal(typeof defineTool, 'function', 'the host module must export defineTool');
  const activated = compiled.map(tool => defineTool(tool));
  assert.deepEqual(activated.map(tool => tool.name), NAMES);
});
