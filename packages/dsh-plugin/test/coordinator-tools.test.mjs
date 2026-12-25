/**
 * The 5 unified Layer B coordinator tools (`todo`, `task`, `approval`, `discover`, `observe`):
 * strict contract, mandatory Todo binding, tier-1 explicit goal validation, security defaults,
 * compact projections, safe atomic-task scan and DSH DSL compilation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COORDINATOR_TOOLS, coordinatorDshParameters, coordinatorMcpTools, validateCoordinatorArguments } from '../dist/coordinator-spec.js';
import { runCoordinatorTool, runCoordinatorToolText, resetCoordinatorBindingCache } from '../dist/coordinator-tools.js';

const NAMES = ['todo', 'task', 'approval', 'discover', 'observe'];

const HOST_TOOLS_CANDIDATES = [
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
];

const ctx = { sessionId: 'coach-session', defaultHost: 'dsh-local', cwd: '/workspace/project',
  workbench: { url: 'http://127.0.0.1:36814', token: 'wb-token' } };
const run = (gateway, name, args, context = ctx) => runCoordinatorTool(gateway, context, name, args);

function fakeGateway(handlers) {
  const calls = [];
  return { calls, invoke: async (method, params, options) => {
    calls.push({ method, params: JSON.parse(JSON.stringify(params ?? {})),
      ...(options !== undefined ? { options: JSON.parse(JSON.stringify(options)) } : {}) });
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`unexpected gateway method: ${method}`);
    return typeof handler === 'function' ? handler(params) : handler;
  } };
}

test('the contract names exactly 5 unified tools; every MCP schema is closed and forbids originSessionId', () => {
  assert.deepEqual(COORDINATOR_TOOLS.map(tool => tool.name), NAMES);
  const mcp = coordinatorMcpTools();
  assert.equal(mcp.length, 5);
  for (const tool of mcp) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal('originSessionId' in tool.inputSchema.properties, false);
  }
});

test('task description front-loads optionMode/selectedOptions exclusivity and the select -> input_required -> continue path', () => {
  const mcp = coordinatorMcpTools();
  const task = mcp.find(tool => tool.name === 'task');
  assert.ok(task);
  assert.match(task.description, /optionMode="select" 与 selectedOptions 互斥/);
  assert.match(task.description, /不得同时传/);
  assert.match(task.description, /input_required/);
  assert.match(task.description, /awaitingOptions=true/);
  assert.match(task.description, /task\(action="continue", jobId=\.\.\., selectedOptions=\.\.\.\)/);
  assert.match(task.description, /省略 selectedOptions 等价于确认当前默认配置/);
  assert.ok(task.description.indexOf('optionMode="select"') < task.description.indexOf('action="dispatch" 派发新任务'));

  const optionMode = task.inputSchema.properties.optionMode.description;
  const selectedOptions = task.inputSchema.properties.selectedOptions.description;
  assert.match(optionMode, /与 selectedOptions 互斥/);
  assert.match(optionMode, /awaitingOptions=true/);
  assert.match(optionMode, /continue \+ selectedOptions/);
  assert.match(selectedOptions, /continue 确认选参结果/);
  assert.match(selectedOptions, /与 dispatch 的 optionMode="select" 互斥/);
});

test('strict validator rejects originSessionId, unknown tools/keys, bare prompt dispatch and invalid goals', () => {
  assert.equal(validateCoordinatorArguments('task_dispatch', {}).ok, false);
  assert.equal(validateCoordinatorArguments('task', { action: 'query', originSessionId: 'victim' }).ok, false);
  assert.equal(validateCoordinatorArguments('task', { action: 'query', bogus: 1 }).ok, false);

  // Mandatory Todo on dispatch: bare prompt without todoId/todo/todoIds/todos is refused.
  const bare = validateCoordinatorArguments('task', { action: 'dispatch', prompt: 'run something without todo' });
  assert.equal(bare.ok, false);
  assert.match(bare.error, /必须绑定待办/);

  // Mutually exclusive shapes refused.
  assert.equal(validateCoordinatorArguments('task', {
    action: 'dispatch', todoId: 'todo-1', todo: { todoId: 'inline-1', title: 'T', goal: '完成完整的集成测试验证任务' },
  }).ok, false);

  // Tier-1 explicit goal checks: empty, whitespace, short (<8 code points), placeholder words refused.
  for (const badGoal of ['', '   ', '修一下', 'TODO', 'TBD', '无', '待定', 'test']) {
    const r1 = validateCoordinatorArguments('task', {
      action: 'dispatch', todo: { todoId: 't-1', title: 'Task', goal: badGoal },
    });
    assert.equal(r1.ok, false, `goal "${badGoal}" must be rejected on task dispatch`);
    const r2 = validateCoordinatorArguments('todo', {
      action: 'update', items: [{ title: 'Task', goal: badGoal }],
    });
    assert.equal(r2.ok, false, `goal "${badGoal}" must be rejected on todo update`);
  }

  // Omitting explicit optionMode on dispatch is refused.
  const noOpt = validateCoordinatorArguments('task', { action: 'dispatch', todoId: 'todo-1' });
  assert.equal(noOpt.ok, false);
  assert.match(noOpt.error, /optionMode/);

  // Valid inline todo + explicit optionMode + optional supplement prompt passes.
  assert.equal(validateCoordinatorArguments('task', {
    action: 'dispatch',
    optionMode: 'last',
    todo: { todoId: 'cr-1', title: '只读审查', goal: '对 PR #154 执行只读代码审查并输出分级结论' },
    prompt: '补充背景上下文',
  }).ok, true);

  // Valid board todoId / todoIds + explicit optionMode passes.
  assert.equal(validateCoordinatorArguments('task', { action: 'dispatch', optionMode: 'last', todoId: 'todo-1' }).ok, true);
  assert.equal(validateCoordinatorArguments('task', { action: 'dispatch', optionMode: 'select', todoIds: ['todo-1', 'todo-2'] }).ok, true);

  // optionMode="select" + selectedOptions is refused; the default-confirm shape still passes.
  const selectWithOptions = validateCoordinatorArguments('task', {
    action: 'dispatch', optionMode: 'select', todoId: 'todo-1', selectedOptions: { kind: 'standard', confirmDefault: true },
  });
  assert.equal(selectWithOptions.ok, false);
  assert.match(selectWithOptions.error, /optionMode="select" cannot be combined with selectedOptions/);
  assert.equal(validateCoordinatorArguments('task', {
    action: 'continue', jobId: 'job-1', selectedOptions: { kind: 'standard', confirmDefault: true },
  }).ok, true);
});

test('todo(list/update) speaks private RPCs and enforces delete-only shape', async () => {
  const gw = fakeGateway({
    async_todo_list: () => ({ boardRevision: 2, total: 1, offset: 0, limit: 20, items: [{ todoId: 'todo-1', title: 'A', lifecycle: 'active', advancePolicy: 'coordinator', submitMode: 'turn_end', dependsOn: [], order: 0, todoRevision: 1, jobs: [], reviews: [] }] }),
    async_todo_upsert: () => ({ boardRevision: 3, replayed: false, items: [{ todoId: 'todo-2', title: 'B', lifecycle: 'active', advancePolicy: 'coordinator', submitMode: 'turn_end', dependsOn: [], order: 1, todoRevision: 1, jobs: [], reviews: [] }] }),
  });
  const listed = await run(gw, 'todo', {});
  assert.equal(listed.boardRevision, 2);
  assert.equal(listed.todos[0].todoId, 'todo-1');
  assert.equal(gw.calls[0].params.originSessionId, 'coach-session');

  assert.equal(validateCoordinatorArguments('todo', { action: 'list', includePrs: true }).ok, true);
  assert.equal(validateCoordinatorArguments('todo', { action: 'list', includePrs: false }).ok, true);
  assert.equal(validateCoordinatorArguments('todo', { action: 'list', includePrs: 'true' }).ok, false);
  assert.equal(validateCoordinatorArguments('todo', {
    action: 'update', items: [{ title: 'Linked', goal: '为待办条目关联跨会话 Issue 标识并验证透传', issueId: 'iss_01j9pm0001' }],
  }).ok, true);

  // todo(list) forwards includePrs and preserves optional issueId / prs only when returned by gateway.
  const prSummary = {
    prId: 'pr_01j9pm0010', shortRef: '!1', scopeRoot: '/workspace/project', revision: 1,
    kind: 'code', state: 'open', summary: '前置契约', filePath: '/workspace/project/.1agents/pm/prs/0001/PR.md',
    updatedAt: '2026-12-25T15:00:00.000Z',
  };
  const gwPrs = fakeGateway({
    async_todo_list: () => ({
      boardRevision: 5, total: 2, offset: 0, limit: 20,
      items: [
        { todoId: 'todo-a', title: 'A', lifecycle: 'active', advancePolicy: 'coordinator', submitMode: 'turn_end', issueId: 'iss_01j9pm0001', prs: [prSummary], dependsOn: [], order: 0, todoRevision: 1, jobs: [], reviews: [] },
        { todoId: 'todo-b', title: 'B', lifecycle: 'active', advancePolicy: 'coordinator', submitMode: 'turn_end', dependsOn: [], order: 1, todoRevision: 1, jobs: [], reviews: [] },
      ],
    }),
  });
  const listedWithPrs = await run(gwPrs, 'todo', { action: 'list', includePrs: false });
  assert.equal(gwPrs.calls[0].params.includePrs, false);
  assert.equal(listedWithPrs.todos[0].issueId, 'iss_01j9pm0001');
  assert.deepEqual(listedWithPrs.todos[0].prs, [prSummary]);
  assert.equal('issueId' in listedWithPrs.todos[1], false);
  assert.equal('prs' in listedWithPrs.todos[1], false);
  assert.equal('prs' in listed.todos[0], false);

  const updated = await run(gw, 'todo', { items: [{ title: 'B', goal: '实现统一的五工具协调者接口并跑通单测' }, { todoId: 'todo-1', delete: true }] });
  assert.equal(updated.boardRevision, 3);
  assert.deepEqual(gw.calls[1].params.items[1], { todoId: 'todo-1', delete: true });
});

test('task(dispatch) binds once, supports todoId/todo/todoIds/todos + remote normalization and fixed-role protection', async () => {
  resetCoordinatorBindingCache();
  const gw = fakeGateway({
    session_bind: { ok: true },
    execution_target_list: { targets: [
      { targetId: 'host-1', kind: 'agent_host', enabled: true },
      { targetId: 'role:fixed', kind: 'resident_agent', roleId: 'pr-delivery', enabled: true, binding: { cwd: '/fixed' } },
    ] },
    async_todo_dispatch: p => ({ jobId: 'job-1', attemptId: 'att-1', executionStatus: 'submitted', targetId: p.targetId, boardRevision: 4, todoBindings: [{ todoId: 'cr-1', jobId: 'job-1' }] }),
  });
  // Auto-select unique agent_host + inline todo + explicit optionMode
  const r1 = await run(gw, 'task', {
    action: 'dispatch',
    optionMode: 'last',
    todo: { todoId: 'cr-1', title: 'CR', goal: '审查工作台前端交互改造并检查安全边界' },
    sandboxMode: 'read-only',
  });
  assert.equal(r1.jobId, 'job-1');
  assert.equal(r1.boardRevision, 4);
  assert.equal(gw.calls.filter(c => c.method === 'session_bind').length, 1);

  // Second dispatch reuses binding; fixed role strips cwd/agentPreset
  await run(gw, 'task', {
    action: 'dispatch', optionMode: 'last', targetId: 'role:fixed', todoId: 'todo-9', cwd: '/evil', agentPreset: 'other',
  });
  assert.equal(gw.calls.filter(c => c.method === 'session_bind').length, 1);
  const fixedCall = gw.calls.at(-1);
  assert.equal(fixedCall.method, 'async_todo_dispatch');
  assert.equal('cwd' in fixedCall.params, false);
  assert.equal('agentPreset' in fixedCall.params, false);

  // remote normalizes to host:<remote>
  await run(gw, 'task', { action: 'dispatch', optionMode: 'select', remote: 'scott-mac-dsh', todoIds: ['todo-1', 'todo-2'] });
  assert.equal(gw.calls.at(-1).params.targetId, 'host:scott-mac-dsh');
  assert.equal(gw.calls.at(-1).params.optionMode, 'select');
  assert.deepEqual(gw.calls.at(-1).params.todoIds, ['todo-1', 'todo-2']);
});

test('task(dispatch/continue) adds the compact async nextStep hint; the description carries the short wake reminder', async () => {
  resetCoordinatorBindingCache();
  const gw = fakeGateway({
    session_bind: { ok: true },
    execution_target_list: { targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] },
    async_todo_dispatch: p => ({ jobId: 'job-hint', attemptId: 'att-1', executionStatus: 'submitted', targetId: p.targetId, boardRevision: 1, todoBindings: [] }),
    execution_continue: () => ({ jobId: 'job-hint', attemptId: 'att-2', executionStatus: 'submitted' }),
    execution_get: () => ({ jobId: 'job-hint', sourceId: 'src-1', executionStatus: 'working', targetId: 'host-1', updatedAt: '2026-12-17T00:00:00Z', result: {}, attempts: [] }),
  });
  const dispatched = await run(gw, 'task', { action: 'dispatch', optionMode: 'last', todoId: 'todo-1' });
  const hint = dispatched.nextStep;
  assert.equal(typeof hint, 'string');
  assert.ok(hint.length <= 160, 'the async hint stays compact');
  assert.match(hint, /任务已异步派发/);
  assert.match(hint, /续派/);
  assert.match(hint, /立即结束当前 turn/);
  assert.match(hint, /等待系统自动推送/);
  assert.match(hint, /禁止在同一 turn 内轮询/);
  assert.match(hint, /task\(action="query"\)/);
  assert.match(hint, /observe\(action="telemetry"\)/);
  assert.match(hint, /conversation_inbox/);
  // Additive only: every pre-existing dispatch field stays unchanged.
  assert.equal(dispatched.jobId, 'job-hint');
  assert.equal(dispatched.attemptId, 'att-1');
  assert.equal(dispatched.executionStatus, 'submitted');
  assert.equal(dispatched.boardRevision, 1);

  const continued = await run(gw, 'task', { action: 'continue', jobId: 'job-hint', prompt: '继续' });
  assert.equal(continued.nextStep, hint, 'continue uses the same compact async hint');
  assert.equal(continued.jobId, 'job-hint');
  assert.equal(continued.attemptId, 'att-2');

  const queried = await run(gw, 'task', { action: 'query', jobId: 'job-hint' });
  assert.equal('nextStep' in queried, false, 'query results keep their old shape');

  const description = COORDINATOR_TOOLS.find(tool => tool.name === 'task').description;
  assert.match(description, /dispatch\/continue 成功后立即结束当前 turn/);
  assert.match(description, /等待系统自动推送/);
  assert.match(description, /禁止同 turn 轮询/);
});

test('task(query / continue / review / cancel / ack) executes compact projections', async () => {
  const gw = fakeGateway({
    execution_get: () => ({
      jobId: 'job-1', sourceId: 'src-1', title: 'T', targetId: 'host-1', executionStatus: 'completed',
      currentAttemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'a'.repeat(64),
      asyncTodoId: 'todo-1', result: { resultSummary: 'done', resultArtifacts: [] }, attempts: [],
    }),
    async_todo_get: () => ({ item: { todoId: 'todo-1', title: 'T', lifecycle: 'active', advancePolicy: 'coordinator', submitMode: 'turn_end', dependsOn: [], order: 0, todoRevision: 1, jobs: [], reviews: [] } }),
    execution_list: () => ({ total: 1, jobs: [{ jobId: 'job-1', title: 'T', executionStatus: 'completed', targetId: 'host-1', updatedAt: '2026-12-17T00:00:00Z' }] }),
    execution_continue: () => ({ jobId: 'job-1', attemptId: 'att-2', executionStatus: 'submitted' }),
    async_todo_review: () => ({ review: { reviewStatus: 'accepted', recordedAt: '2026-12-17T00:01:00Z' }, awaitingPerson: false }),
    execution_cancel: () => ({ jobId: 'job-1', executionStatus: 'canceled' }),
    remote_agent_ack: () => ({ acknowledged: true }),
  });

  const detail = await run(gw, 'task', { action: 'query', jobId: 'job-1' });
  assert.equal(detail.asyncTodo.todoIds[0], 'todo-1');
  const list = await run(gw, 'task', { action: 'query', limit: 10 });
  assert.equal(list.total, 1);
  const cont = await run(gw, 'task', { action: 'continue', jobId: 'job-1', prompt: '补充边界测试' });
  assert.equal(cont.attemptId, 'att-2');
  const rev = await run(gw, 'task', { action: 'review', jobId: 'job-1', reviewStatus: 'accepted', note: 'LGTM' });
  assert.equal(rev.reviewStatus, 'accepted');
  assert.equal(rev.todoId, 'todo-1');
  const can = await run(gw, 'task', { action: 'cancel', jobId: 'job-1', cascade: true });
  assert.equal(can.cancelled, true);
  const ack = await run(gw, 'task', { action: 'ack', noticeId: 'n-1' });
  assert.equal(ack.acknowledged, true);
  // The explicit single-task query is guardable, while the list's per-row detail read and the
  // review's internal current-view read opt out so they never consume/miss the 30s task window.
  const gets = gw.calls.filter(call => call.method === 'execution_get');
  assert.equal(gets[0].options, undefined);
  assert.equal(gets[1].options?.bypassPollingGuard, true);
  assert.equal(gets[2].options?.bypassPollingGuard, true);
});

test('task(query) forwards the gateway pollingReminder additively and keeps the full current view', async () => {
  const reminder = { throttled: true, windowMs: 30000, retryAfterMs: 25000,
    message: 'A2A 任务可以异步执行，不阻塞调用方；任务完成后系统会主动提醒。' };
  const view = {
    jobId: 'job-poll', sourceId: 'src-1', title: 'Polling task', targetId: 'host-1', executionStatus: 'working',
    currentAttemptId: 'att-1', updatedAt: '2026-12-17T00:00:00Z', resultSummary: 'still working', resultArtifacts: [],
    attempts: [], pollingReminder: reminder,
  };
  const gw = fakeGateway({ execution_get: () => view });
  const detail = await run(gw, 'task', { action: 'query', jobId: 'job-poll' });
  assert.equal(detail.jobId, 'job-poll');
  assert.equal(detail.executionStatus, 'working');
  assert.equal(detail.resultSummary, 'still working');
  assert.deepEqual(detail.pollingReminder, reminder);
  assert.equal(gw.calls.length, 1);
  assert.equal(gw.calls[0].method, 'execution_get');

  // Old gateway views without the additive field keep their exact old projection (no undefined leak).
  const legacy = fakeGateway({ execution_get: () => ({ ...view, pollingReminder: undefined }) });
  const oldDetail = await run(legacy, 'task', { action: 'query', jobId: 'job-poll' });
  assert.equal('pollingReminder' in oldDetail, false);
});

test('task(review) auto-routes a single horizontal Todo and refuses to guess queues', async () => {
  const queueView = todoIds => ({ jobId: 'job-1', executionStatus: 'completed', currentAttemptId: 'agg-1',
    asyncTodoQueueId: 'queue-1', steps: todoIds.map(id => ({ stepId: `todo-${id}`, asyncTodoId: id })) });
  const queue = fakeGateway({
    execution_get: queueView(['a', 'b']),
    async_todo_review: { review: { reviewId: 'r', reviewStatus: 'accepted', recordedAt: '2026-12-10T00:00:00.000Z' }, awaitingPerson: false },
  });
  const reviewed = await run(queue, 'task', { action: 'review', jobId: 'job-1', todoId: 'a', reviewStatus: 'accepted', note: 'ok' });
  assert.equal(reviewed.todoId, 'a');
  assert.equal(reviewed.recordedAt, '2026-12-10T00:00:00.000Z');
  const call = queue.calls.find(entry => entry.method === 'async_todo_review').params;
  assert.equal(call.todoId, 'a');
  assert.equal(call.jobId, 'job-1');
  assert.equal(queue.calls.some(entry => entry.method === 'execution_review'), false);
  assert.deepEqual(call.decidedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'coach-session' });

  // No todoId on a multi-item queue: refuse, never pick one.
  await assert.rejects(run(queue, 'task', { action: 'review', jobId: 'job-1', reviewStatus: 'accepted', note: 'ok' }), /todoId/);

  // A horizontal single-Todo job (only `asyncTodoId`) has exactly one unambiguous binding: an omitted
  // todoId auto-routes to async_todo_review, never execution_review.
  const horizontal = fakeGateway({
    execution_get: { jobId: 'job-3', executionStatus: 'completed', currentAttemptId: 'att-3', asyncTodoId: 'h1' },
    async_todo_review: { review: { recordedAt: '2026-12-10T02:00:00.000Z' }, acceptance: { reviewStatus: 'accepted' }, awaitingPerson: false },
  });
  const autoHorizontal = await run(horizontal, 'task', { action: 'review', jobId: 'job-3', reviewStatus: 'accepted', note: 'ok' });
  assert.equal(autoHorizontal.todoId, 'h1');
  assert.equal(autoHorizontal.recordedAt, '2026-12-10T02:00:00.000Z');
  const horizontalCall = horizontal.calls.find(entry => entry.method === 'async_todo_review').params;
  assert.equal(horizontalCall.todoId, 'h1');
  assert.equal(horizontalCall.jobId, 'job-3');
  assert.equal(horizontal.calls.some(entry => entry.method === 'execution_review'), false);

  // A queue (even a one-item legacy queue) still demands an explicit todoId; only a horizontal
  // single-Todo job may fill its unique asyncTodoId automatically.
  const one = fakeGateway({ execution_get: queueView(['a']),
    async_todo_review: { review: { recordedAt: 'r' }, awaitingPerson: true, hint: '等人' } });
  await assert.rejects(run(one, 'task', { action: 'review', jobId: 'job-1', reviewStatus: 'accepted', note: 'ok' }), /todoId/);
  assert.equal(one.calls.some(entry => entry.method === 'execution_review'), false, 'a queue never falls through');

  // A traditional job keeps the ordinary coach acceptance path.
  const traditional = fakeGateway({
    execution_get: { jobId: 'job-2', executionStatus: 'completed', currentAttemptId: 'att-2', resultRevision: 'rev-2', resultDigest: 'a'.repeat(64) },
    execution_review: { businessAcceptance: { reviewStatus: 'accepted', recordedAt: '2026-12-10T01:00:00.000Z' } },
  });
  const plain = await run(traditional, 'task', { action: 'review', jobId: 'job-2', reviewStatus: 'accepted', note: 'ok' });
  assert.equal(plain.recordedAt, '2026-12-10T01:00:00.000Z');
  assert.equal(traditional.calls.some(entry => entry.method === 'async_todo_review'), false);
  const accepted = traditional.calls.find(entry => entry.method === 'execution_review').params;
  assert.equal(accepted.attemptId, 'att-2');
  assert.equal(accepted.resultRevision, 'rev-2');
});

test('approval(list / answer / decide_proposal) stamps coach identity', async () => {
  const gw = fakeGateway({
    execution_pending_approvals: () => ({ processRequests: [{ requestId: 'req-1', jobId: 'job-1', kind: 'permission', status: 'pending', toolTitle: 'run' }] }),
    execution_process_answer: p => ({ requestId: p.requestId, status: 'answered', answer: { outcome: p.outcome, clientRequestId: p.clientRequestId } }),
    ticket_proposal_decide: p => ({ proposalId: p.proposalId, state: p.state }),
  });
  const listed = await run(gw, 'approval', { action: 'list' });
  assert.equal(listed.total, 1);
  const ans = await run(gw, 'approval', { action: 'answer', jobId: 'job-1', requestId: 'req-1', outcome: 'rejected', note: 'stay read-only' });
  assert.equal(ans.outcome, 'rejected');
  assert.equal(gw.calls[1].params.decidedBy.kind, 'coach');
  const dec = await run(gw, 'approval', { action: 'decide_proposal', jobId: 'job-1', proposalId: 'p-1', state: 'accepted', note: 'good' });
  assert.equal(dec.state, 'accepted');
});

test('discover(targets / role_rules) scans atomic tasks safely without following symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coord-discover-'));
  const outside = await mkdtemp(join(tmpdir(), 'coord-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await mkdir(join(root, '.1agents', 'tasks', 'good'), { recursive: true });
  await writeFile(join(root, '.1agents', 'tasks', 'good', 'task.json'), JSON.stringify({ id: 'good', version: '1.0', title: 'Good' }));
  await mkdir(join(root, '.1agents', 'tasks', 'bad'), { recursive: true });
  await writeFile(join(root, '.1agents', 'tasks', 'bad', 'task.json'), '{broken');
  await symlink(outside, join(root, '.1agents', 'tasks', 'escape'));

  const gw = fakeGateway({
    execution_target_list: { targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] },
  });
  const discovered = await run(gw, 'discover', { cwd: root });
  assert.equal(discovered.targets.length, 1);
  assert.deepEqual(discovered.atomicTasks.map(x => x.id), ['good']);
  assert.equal(discovered.invalidTasks.length, 1);

  const seenRules = [];
  const rules = await runCoordinatorTool(gw, {
    ...ctx,
    roleRules: async args => { seenRules.push(args); return { roleId: args.roleId, phase: args.phase ?? 'all', ok: true }; },
  }, 'discover', { action: 'role_rules', roleId: 'pr-delivery', phase: 'review' });
  assert.equal(rules.roleId, 'pr-delivery');
  assert.equal(rules.phase, 'review');
  assert.deepEqual(seenRules, [{ roleId: 'pr-delivery', phase: 'review' }]);
  assert.equal(gw.calls.some(call => call.method === 'role_rules_get'), false, 'never calls nonexistent gateway method role_rules_get');
  await assert.rejects(() => run(gw, 'discover', { action: 'role_rules', roleId: 'pr-delivery' }), /roleRules reader/);
});

test('observe(telemetry / exemplar) forwards bearer token and defaults dsh_session source', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url: String(url), auth: init.headers.Authorization });
    return { ok: true, status: 200, text: async () => '# Handoff Markdown' };
  };
  const gw = fakeGateway({ exemplar_capture: p => ({ ok: true, source: p.source }) });
  const md = await runCoordinatorToolText(gw, { ...ctx, fetch: fakeFetch }, 'observe', { action: 'telemetry', view: 'handoff', format: 'markdown' });
  assert.equal(md, '# Handoff Markdown');
  assert.equal(seen[0].auth, 'Bearer wb-token');

  const ex = await run(gw, 'observe', { action: 'exemplar', source: { kind: 'dsh_session' }, annotation: { whyWorthDistilling: 'clean example' } });
  assert.equal(ex.source.sessionId, 'coach-session');
  assert.equal(ex.source.host, 'dsh-local');
});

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
    if (node.type === 'array') walk(node.items, `${path}.items`, false);
    if (node.type === 'object') {
      assert.equal(typeof node.additionalProperties, 'boolean', `${path}.additionalProperties must be explicit`);
      for (const [key, child] of Object.entries(node.properties ?? {})) walk(child, `${path}.properties.${key}`, true);
    }
  };
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.ok(tool.description.length > 0);
    for (const [key, property] of Object.entries(tool.parameters)) walk(property, `${tool.name}.parameters.${key}`, true);
  }
}

test('the offline DSL compiler accepts all 5 unified tools, and the REAL host defineTool does too when present', async () => {
  const compiled = COORDINATOR_TOOLS.map(spec => ({
    name: spec.name,
    description: spec.description,
    parameters: coordinatorDshParameters(spec),
    output: { schema: { type: 'object', additionalProperties: false, properties: { message: { type: 'string', required: true } } }, render: () => [] },
  }));
  assertDshCompilable(compiled);
  const candidate = HOST_TOOLS_CANDIDATES.find(path => existsSync(path));
  if (!candidate) {
    assert.equal(compiled.length, 5);
    return;
  }
  const host = await import(candidate);
  const defineTool = host.defineTool ?? host.default?.defineTool;
  assert.equal(typeof defineTool, 'function');
  const activated = compiled.map(tool => defineTool(tool));
  assert.deepEqual(activated.map(tool => tool.name), NAMES);
});
