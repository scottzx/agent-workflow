/**
 * Unified A2A Coordinator MCP (`acp-service mcp`) tests:
 * - Exposes strictly 8 Layer A + 5 Layer B tools (legacy 28-tool full profile removed)
 * - Enforces mandatory Todo binding (todoId / todo / todoIds / todos) and tier-1 explicit goal checks
 * - Enforces PM gating, coach actor stamping, remote normalization and JSON-RPC stdio transport
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  A2A_APPROVAL_MCP_TOOLS,
  COORDINATOR_LAYER_B_TOOL_NAMES,
  COORDINATOR_PROFILE_TOOLS,
  PM_PROFILE_TOOL_NAMES,
  createA2AApprovalMcpHandler,
  runA2AApprovalMcpStdio,
} from '../src/a2a/approval-mcp.js';
import { validateTodoGoal } from '../src/execution/async-todo.js';

function fakeFetch(handlers: Record<string, (params: Record<string, unknown>) => unknown>) {
  const calls: Array<{ method: string; params: Record<string, unknown>; headers?: Record<string, string> }> = [];
  const fetchFn = async (_url: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Record<string, unknown> };
    calls.push({ ...body, ...(init?.headers ? { headers: init.headers } : {}) });
    const handler = handlers[body.method];
    if (!handler) {
      return new Response(JSON.stringify({ error: `unexpected method ${body.method}` }), { status: 400 });
    }
    const result = handler(body.params);
    return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch: fetchFn as unknown as typeof fetch };
}

test('validateTodoGoal enforces tier-1 explicit goal checks (non-empty, >=8 code points, no placeholders)', () => {
  for (const bad of [undefined, null, 123, '', '   ', '修一下', 'TODO', 'TBD', 'N/A', 'none', '无', '待定', '测试', '---']) {
    const res = validateTodoGoal(bad);
    assert.equal(res.ok, false, `expected invalid goal for ${JSON.stringify(bad)}`);
  }
  const okZh = validateTodoGoal('  实现工作台前端交互改造并通过三视口回归  ');
  assert.deepEqual(okZh, { ok: true, goal: '实现工作台前端交互改造并通过三视口回归' });
  const okEn = validateTodoGoal('Implement 5-tool coordinator surface');
  assert.equal(okEn.ok, true);
});

test('unified MCP exposes 8 Layer A + 5 Layer B + 2 PM tools for PM sessions and hides legacy a2a_* tools', async () => {
  assert.deepEqual(COORDINATOR_LAYER_B_TOOL_NAMES, ['todo', 'task', 'approval', 'discover', 'observe']);
  assert.deepEqual(PM_PROFILE_TOOL_NAMES, ['issue', 'pr']);
  assert.equal(A2A_APPROVAL_MCP_TOOLS, COORDINATOR_PROFILE_TOOLS);
  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local',
    fetch,
  });
  const listed = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
  const names = listed.result.tools.map(t => t.name);
  assert.deepEqual(names, [
    'session_identity', 'session_bind', 'conversation_send', 'conversation_inbox',
    'room_create', 'room_members', 'room_post', 'room_history',
    'todo', 'task', 'approval', 'discover', 'observe',
    'issue', 'pr',
  ]);
  // Legacy tool call is rejected cleanly.
  const legacy = await mcp.handleJsonRpc({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a2a_task_dispatch', arguments: {} },
  });
  assert.equal(legacy?.error?.code, -32602);
});

test('PM tools (issue/pr) are exposed and callable without PM stamp and reject identity spoofing', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: false, roleKind: 'bob' } }),
    pm_issue: p => ({ ok: true, rpc: 'pm_issue', params: p }),
    pm_pr: p => ({ ok: true, rpc: 'pm_pr', params: p }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-bob',
    defaultSessionHost: 'dsh-local',
    fetch,
  });
  const listed = await mcp.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
  const names = listed.result.tools.map(t => t.name);
  assert.equal(names.includes('task'), false, 'Layer B stays PM-gated');
  assert.equal(names.includes('issue'), true, 'issue stays visible for non-PM sessions');
  assert.equal(names.includes('pr'), true, 'pr stays visible for non-PM sessions');

  const issueRes = await mcp.invokeTool('issue', { action: 'list', cwd: '/proj', scopeMode: 'subtree' });
  assert.equal(issueRes.isError, undefined, issueRes.content[0]?.text);
  assert.deepEqual(calls.at(-1)?.params, { action: 'list', cwd: '/proj', scopeMode: 'subtree', originSessionId: 'sess-bob' });

  const prRes = await mcp.invokeTool('pr', { action: 'list', cwd: '/proj', state: 'open' });
  assert.equal(prRes.isError, undefined, prRes.content[0]?.text);
  assert.deepEqual(calls.at(-1)?.params, { action: 'list', cwd: '/proj', state: 'open', originSessionId: 'sess-bob' });

  for (const key of ['originSessionId', 'authorKind', 'authorId', 'roleKind', 'roleId', 'actor', 'author', 'role', 'isA2AWorker', 'sandboxMode']) {
    const forged = await mcp.invokeTool('pr', { action: 'list', [key]: 'spoof' });
    assert.equal(forged.isError, true, `${key} must be rejected`);
    assert.match(forged.content[0]!.text, /not accepted/);
  }
});

test('task(dispatch) enforces mandatory Todo 4-choose-1, goal validation, remote normalization and coach stamping', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
    execution_target_list: () => ({ targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] }),
    async_todo_dispatch: p => ({
      jobId: 'job-1', attemptId: 'att-1', executionStatus: 'submitted', targetId: p.targetId,
      boardRevision: 2, todoBindings: [{ todoId: 'cr-1', jobId: 'job-1' }],
    }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local',
    fetch,
  });

  // Bare prompt without Todo is refused.
  const bare = await mcp.invokeTool('task', { action: 'dispatch', prompt: 'run bare task' });
  assert.equal(bare.isError, true);
  assert.match(bare.content[0]!.text, /必须绑定待办/);

  // Short/placeholder goal is refused.
  const badGoal = await mcp.invokeTool('task', { action: 'dispatch', todo: { todoId: 'cr-1', title: 'CR', goal: 'TODO' } });
  assert.equal(badGoal.isError, true);
  assert.match(badGoal.content[0]!.text, /占位词/);

  // Missing explicit optionMode is refused.
  const noOptionMode = await mcp.invokeTool('task', {
    action: 'dispatch',
    remote: 'scott-mac-dsh',
    todo: { todoId: 'cr-1', title: 'PR CR', goal: '对 PR #155 执行只读代码审查并输出分级结论' },
  });
  assert.equal(noOptionMode.isError, true);
  assert.match(noOptionMode.content[0]!.text, /optionMode/);

  // Valid inline todo + explicit optionMode + remote normalization succeeds.
  const ok = await mcp.invokeTool('task', {
    action: 'dispatch',
    remote: 'scott-mac-dsh',
    optionMode: 'last',
    todo: { todoId: 'cr-1', title: 'PR CR', goal: '对 PR #155 执行只读代码审查并输出分级结论' },
    sandboxMode: 'read-only',
  });
  assert.equal(ok.isError, undefined, ok.content[0]?.text);
  const dispatchCall = calls.find(c => c.method === 'async_todo_dispatch');
  assert.ok(dispatchCall);
  assert.equal(dispatchCall.params.targetId, 'host:scott-mac-dsh');
  assert.equal(dispatchCall.params.optionMode, 'last');
  assert.deepEqual(dispatchCall.params.initiatedBy, { kind: 'coach', agent: 'coordinator', sessionId: 'sess-pm' });
});

test('task(dispatch/continue) adds the compact async nextStep hint without changing old fields', async () => {
  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
    execution_target_list: () => ({ targets: [{ targetId: 'host-1', kind: 'agent_host', enabled: true }] }),
    async_todo_dispatch: p => ({
      jobId: 'job-hint', attemptId: 'att-1', executionStatus: 'submitted', targetId: p.targetId,
      boardRevision: 3, todoBindings: [{ todoId: 'todo-1', jobId: 'job-hint' }],
    }),
    execution_continue: () => ({ jobId: 'job-hint', attemptId: 'att-2', executionStatus: 'submitted', traceId: 'trace-2' }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local', fetch,
  });

  const dispatched = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'last', todoId: 'todo-1', cwd: '/workspace/repo' });
  assert.equal(dispatched.isError, undefined, dispatched.content[0]?.text);
  const dispatchBody = JSON.parse(dispatched.content[0]!.text) as Record<string, unknown>;
  const hint = dispatchBody.nextStep;
  assert.equal(typeof hint, 'string');
  assert.match(hint as string, /任务已异步派发/);
  assert.match(hint as string, /续派/);
  assert.match(hint as string, /立即结束当前 turn/);
  assert.match(hint as string, /等待系统自动推送/);
  assert.match(hint as string, /禁止在同一 turn 内轮询/);
  assert.match(hint as string, /task\(action="query"\)/);
  assert.match(hint as string, /observe\(action="telemetry"\)/);
  assert.match(hint as string, /conversation_inbox/);
  // Additive only: every pre-existing dispatch field stays unchanged.
  assert.equal(dispatchBody.jobId, 'job-hint');
  assert.equal(dispatchBody.attemptId, 'att-1');
  assert.equal(dispatchBody.executionStatus, 'submitted');
  assert.equal(dispatchBody.boardRevision, 3);

  const continued = await mcp.invokeTool('task', { action: 'continue', jobId: 'job-hint', prompt: '继续' });
  assert.equal(continued.isError, undefined, continued.content[0]?.text);
  const continueBody = JSON.parse(continued.content[0]!.text) as Record<string, unknown>;
  assert.equal(continueBody.nextStep, hint, 'continue uses the same compact async hint');
  assert.equal(continueBody.jobId, 'job-hint');
  assert.equal(continueBody.attemptId, 'att-2');
  assert.equal(continueBody.traceId, 'trace-2');
});

test('task tool description carries the short async wake reminder for dispatch/continue', () => {
  const task = COORDINATOR_PROFILE_TOOLS.find(tool => tool.name === 'task');
  assert.ok(task);
  assert.match(task.description, /optionMode="select"/);
  assert.match(task.description, /互斥/);
  assert.match(task.description, /selectedOptions/);
  assert.match(task.description, /input_required/);
  assert.match(task.description, /continue/);
  assert.match(task.description, /dispatch\/continue 成功后立即结束当前 turn/);
  assert.match(task.description, /等待系统自动推送/);
  assert.match(task.description, /禁止同 turn 轮询/);
  // Co-sign wording (acp-dsh-plugin-pm): optionMode is required as a whole; "select" is NOT the only legal value.
  assert.match(task.description, /dispatch 必填 optionMode/);
  assert.doesNotMatch(task.description, /dispatch 必须显式传 optionMode="select"/);
  const optionModeProp = (task.inputSchema.properties as Record<string, { enum?: readonly string[]; description?: string }>).optionMode;
  assert.ok(optionModeProp, 'task tool must still expose an optionMode property');
  assert.deepEqual([...(optionModeProp.enum ?? [])], ['select', 'last']);
  assert.match(optionModeProp.description ?? '', /与 selectedOptions 互斥/);
  assert.match(optionModeProp.description ?? '', /awaitingOptions=true/);
});

test('task(dispatch) multi-host ambiguity lists targetIds and the recommended routingRoleId', async () => {
  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
    execution_target_list: () => ({ targets: [
      // A registrable agent_host carries NO binding.roleId (targets.ts refuses it) and no top-level
      // roleId (the target config schema is strict): metadata.routingRoleId is the only convention.
      { targetId: 'host:alpha', kind: 'agent_host', enabled: true, metadata: { routingRoleId: 'pr-delivery' } },
      { targetId: 'host:beta', kind: 'agent_host', enabled: true, metadata: { routingRoleId: 'qa' } },
      { targetId: 'host:plain', kind: 'agent_host', enabled: true },
    ] }),
  });
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm', defaultSessionHost: 'dsh-local', fetch });
  const result = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', todoId: 'todo-1' });
  assert.equal(result.isError, true);
  const text = result.content[0]!.text;
  assert.match(text, /推荐 routingRoleId/);
  // The pairing is explicit: every targetId carries ITS OWN recommended roleId.
  assert.match(text, /host:alpha（推荐 routingRoleId="pr-delivery"）/);
  assert.match(text, /host:beta（推荐 routingRoleId="qa"）/);
  assert.match(text, /host:plain(?!（推荐 routingRoleId=)/);
  // The recommendation summary names the same values, and the source is documented.
  assert.match(text, /推荐 routingRoleId（取自目标 metadata\.routingRoleId）："pr-delivery"、"qa"/);
});

test('task(dispatch) reports concrete cwd/agentPreset missing or conflicting fields for the selected host', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
    execution_target_list: () => ({ targets: [
      { targetId: 'host:plain', kind: 'agent_host', enabled: true, binding: { allowedPresets: ['standard'] } },
      { targetId: 'path:fixed', kind: 'agent_host', enabled: true, binding: { cwd: '/fixed', agentPreset: 'standard', agentFile: '/fixed/agents/reviewer.md' } },
      { targetId: 'host:restricted', kind: 'agent_host', enabled: true, binding: { allowedPresets: ['standard', 'grok'] } },
    ] }),
    async_todo_dispatch: p => ({ jobId: 'job-ok', attemptId: 'att-ok', executionStatus: 'submitted', targetId: p.targetId, boardRevision: 1, todoBindings: [] }),
  });
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm', defaultSessionHost: 'dsh-local', fetch });

  const missing = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', targetId: 'host:plain', todoId: 'todo-1' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /dispatch\.cwd is required/);

  const unknownPreset = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', targetId: 'host:restricted', todoId: 'todo-1', cwd: '/workspace/repo', agentPreset: 'other' });
  assert.equal(unknownPreset.isError, true);
  assert.match(unknownPreset.content[0]!.text, /dispatch\.agentPreset conflicts/);
  assert.match(unknownPreset.content[0]!.text, /allowedPresets/);

  const fixedConflict = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', targetId: 'path:fixed', todoId: 'todo-1', cwd: '/evil', agentPreset: 'other' });
  assert.equal(fixedConflict.isError, true);
  assert.match(fixedConflict.content[0]!.text, /dispatch\.cwd conflicts/);
  assert.match(fixedConflict.content[0]!.text, /dispatch\.agentPreset conflicts/);

  const ok = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', targetId: 'host:restricted', todoId: 'todo-1', cwd: '/workspace/repo', agentPreset: 'standard' });
  assert.equal(ok.isError, undefined, ok.content[0]?.text);
  assert.equal(calls.filter(call => call.method === 'async_todo_dispatch').length, 1);
});

test('task(dispatch) treats binding.loadRole on an agent_host as non-fixed, matching targets.ts::resolve()', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
    execution_target_list: () => ({ targets: [
      // targets.ts::validateTarget() does NOT reject an agent_host with loadRole:true, and
      // targets.ts::resolve() still takes cwd/preset from the task input for it.
      { targetId: 'host:load-role', kind: 'agent_host', enabled: true, binding: { loadRole: true } },
      { targetId: 'role:fixed', kind: 'resident_agent', enabled: true, binding: { cwd: '/fixed', agentPreset: 'standard', roleId: 'pr-delivery' } },
    ] }),
    async_todo_dispatch: p => ({ jobId: 'job-b', attemptId: 'att-b', executionStatus: 'submitted', targetId: p.targetId, boardRevision: 1, todoBindings: [] }),
  });
  const mcp = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm', defaultSessionHost: 'dsh-local', fetch });

  const missingCwd = await mcp.invokeTool('task', { action: 'dispatch', optionMode: 'select', targetId: 'host:load-role', todoId: 'todo-1' });
  assert.equal(missingCwd.isError, true);
  assert.match(missingCwd.content[0]!.text, /dispatch\.cwd is required/);

  const ok = await mcp.invokeTool('task', {
    action: 'dispatch', optionMode: 'select', targetId: 'host:load-role', todoId: 'todo-1',
    cwd: '/workspace/repo', agentPreset: 'standard',
  });
  assert.equal(ok.isError, undefined, ok.content[0]?.text);
  const submit = calls.find(call => call.method === 'async_todo_dispatch')!.params;
  assert.equal(submit.cwd, '/workspace/repo', 'loadRole must not suppress a task cwd');
  assert.equal(submit.agentPreset, 'standard', 'loadRole must not suppress a task preset');

  const fixedConflict = await mcp.invokeTool('task', {
    action: 'dispatch', optionMode: 'select', targetId: 'role:fixed', todoId: 'todo-1',
    cwd: '/evil', agentPreset: 'other',
  });
  assert.equal(fixedConflict.isError, true);
  assert.match(fixedConflict.content[0]!.text, /dispatch\.cwd conflicts/);
  assert.match(fixedConflict.content[0]!.text, /dispatch\.agentPreset conflicts/);
});

test('task(query/review/cancel/ack) keeps its old shape without nextStep', async () => {
  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    execution_get: () => ({
      jobId: 'job-1', sourceId: 'src-1', title: 'T', targetId: 'host-1', executionStatus: 'completed',
      currentAttemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'a'.repeat(64),
      result: { resultSummary: 'done', resultArtifacts: [] }, attempts: [],
    }),
    execution_review: () => ({ businessAcceptance: { recordedAt: '2026-12-17T00:01:00Z' } }),
    execution_cancel: () => ({ jobId: 'job-1', executionStatus: 'canceled' }),
    remote_agent_ack: () => ({ acknowledged: true }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local', fetch,
  });

  const calls: Array<[string, Record<string, unknown>]> = [
    ['query', { action: 'query', jobId: 'job-1' }],
    ['review', { action: 'review', jobId: 'job-1', reviewStatus: 'accepted', note: 'LGTM' }],
    ['cancel', { action: 'cancel', jobId: 'job-1' }],
    ['ack', { action: 'ack', noticeId: 'notice-1' }],
  ];
  for (const [label, args] of calls) {
    const result = await mcp.invokeTool('task', args);
    assert.equal(result.isError, undefined, `${label}: ${result.content[0]?.text}`);
    const body = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    assert.equal('nextStep' in body, false, `${label} must not gain the dispatch-only nextStep field`);
  }
});

test('discover(role_rules) enforces pinned projectRoot fence against ancestor and forged .git paths, while allowing subdirs', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'mcp-role-fence-'));
  t.after(() => rm(outer, { recursive: true, force: true }));
  // Ancestor repo with a decoy role
  await mkdir(join(outer, '.1agents', 'roles', 'secret-role'), { recursive: true });
  await writeFile(join(outer, '.1agents', 'roles', 'secret-role', 'profile.json'), JSON.stringify({ id: 'secret-role', version: '1.0.0', skills: [{ key: 's1', name: 'demo-skill' }] }));
  await writeFile(join(outer, '.1agents', 'roles', 'secret-role', 'ROLE.md'), '# Secret ancestor role');
  // Pinned project inside outer
  const pinned = join(outer, 'worktree-project');
  await mkdir(join(pinned, '.1agents', 'roles', 'demo-role'), { recursive: true });
  await writeFile(join(pinned, '.1agents', 'roles', 'demo-role', 'profile.json'), JSON.stringify({ id: 'demo-role', version: '1.0.0', skills: [{ key: 's1', name: 'demo-skill' }] }));
  await writeFile(join(pinned, '.1agents', 'roles', 'demo-role', 'ROLE.md'), '# Demo role');
  const sub = join(pinned, 'packages', 'service');
  await mkdir(sub, { recursive: true });
  // Sibling directory with a forged .git file
  const forged = join(outer, 'forged-tree');
  await mkdir(join(forged, '.1agents', 'roles', 'evil-role'), { recursive: true });
  await writeFile(join(forged, '.git'), `gitdir: ${join(pinned, '.git')}\n`);
  await writeFile(join(forged, '.1agents', 'roles', 'evil-role', 'profile.json'), JSON.stringify({ id: 'evil-role', version: '1.0.0', skills: [{ key: 's1', name: 'demo-skill' }] }));

  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-pm',
    projectRoot: pinned,
    fetch,
  });

  // Ancestor directory outside pinned root MUST be refused (MUST-1 regression).
  const ancestorEscape = await mcp.invokeTool('discover', { action: 'role_rules', roleId: 'secret-role', projectRoot: outer });
  assert.equal(ancestorEscape.isError, true);
  assert.match(ancestorEscape.content[0]!.text, /outside the allowed project/);

  // Forged .git directory outside pinned root MUST be refused.
  const forgedEscape = await mcp.invokeTool('discover', { action: 'role_rules', roleId: 'evil-role', projectRoot: forged });
  assert.equal(forgedEscape.isError, true);
  assert.match(forgedEscape.content[0]!.text, /outside the allowed project/);

  // Subdirectory inside pinned root resolves up to pinned root and succeeds.
  const ok = await mcp.invokeTool('discover', { action: 'role_rules', roleId: 'demo-role', projectRoot: sub });
  assert.equal(ok.isError, undefined, ok.content[0]?.text);
  const parsed = JSON.parse(ok.content[0]!.text);
  assert.equal(parsed.roleId, 'demo-role');
});

test('defaultOriginSessionId beats defaultHostSessionId and session_identity works when unconfigured', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    session_bind: p => ({ ok: true, ...p }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'owner-A',
    defaultHostSessionId: 'host-B',
    defaultSessionHost: 'dsh-local',
    fetch,
  });
  const ident = await mcp.invokeTool('session_identity', {});
  assert.equal(ident.isError, undefined);
  assert.deepEqual(JSON.parse(ident.content[0]!.text), {
    sessionId: 'owner-A',
    hostSessionId: 'host-B',
    defaultHost: 'dsh-local',
    origin: 'http://127.0.0.1:36814',
  });
  const bind = await mcp.invokeTool('session_bind', {});
  assert.equal(bind.isError, undefined);
  assert.deepEqual(calls.find(c => c.method === 'session_bind')!.params, {
    originSessionId: 'owner-A',
    host: 'dsh-local',
    sessionId: 'host-B',
  });

  // Unconfigured handler still answers session_identity cleanly instead of throwing.
  const bare = createA2AApprovalMcpHandler({ gatewayUrl: 'http://127.0.0.1:36814', fetch });
  const emptyIdent = await bare.invokeTool('session_identity', {});
  assert.equal(emptyIdent.isError, undefined);
  assert.equal(JSON.parse(emptyIdent.content[0]!.text).sessionId, null);
});

test('stdio JSON-RPC loop answers initialize and ping cleanly', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', chunk => chunks.push(String(chunk)));
  const running = runA2AApprovalMcpStdio({ gatewayUrl: 'http://127.0.0.1:36814' }, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  input.end();
  await running;
  const lines = chunks.join('').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
});

test('task(query) forwards the gateway pollingReminder additively without dropping the current state', async () => {
  const reminder = { throttled: true, windowMs: 30000, retryAfterMs: 25000,
    message: 'A2A 任务可以异步执行，不阻塞调用方；任务完成后系统会主动提醒。' };
  const { fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    execution_get: () => ({
      jobId: 'job-poll', sourceId: 'src-1', title: 'Polling task', targetId: 'host-1',
      executionStatus: 'working', currentAttemptId: 'att-1', updatedAt: '2026-12-17T00:00:00Z',
      resultSummary: 'still working', resultArtifacts: [], attempts: [], pollingReminder: reminder,
    }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local',
    fetch,
  });
  const result = await mcp.invokeTool('task', { action: 'query', jobId: 'job-poll' });
  assert.equal(result.isError, undefined);
  const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  assert.equal(payload.jobId, 'job-poll');
  assert.equal(payload.executionStatus, 'working');
  assert.equal(payload.resultSummary, 'still working');
  assert.deepEqual(payload.pollingReminder, reminder);
});

test('task list/review internal reads opt out of the 30s window while the explicit single query stays guarded', async () => {
  const { calls, fetch } = fakeFetch({
    session_capability_get: () => ({ capabilities: { pm: true } }),
    execution_get: () => ({
      jobId: 'job-1', sourceId: 'src-1', title: 'T', targetId: 'host-1', executionStatus: 'completed',
      currentAttemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'a'.repeat(64), resultSummary: 'done',
      result: { resultSummary: 'done', resultArtifacts: [] }, attempts: [],
    }),
    execution_list: () => ({ total: 1, jobs: [{ jobId: 'job-1', title: 'T', executionStatus: 'completed', targetId: 'host-1', updatedAt: '2026-12-17T00:00:00Z' }] }),
    execution_review: () => ({ businessAcceptance: { recordedAt: '2026-12-17T00:01:00Z' } }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814',
    defaultOriginSessionId: 'sess-pm',
    defaultSessionHost: 'dsh-local',
    fetch,
  });

  const single = await mcp.invokeTool('task', { action: 'query', jobId: 'job-1' });
  assert.equal(single.isError, undefined);
  const list = await mcp.invokeTool('task', { action: 'query', limit: 10 });
  assert.equal(list.isError, undefined);
  const review = await mcp.invokeTool('task', { action: 'review', jobId: 'job-1', reviewStatus: 'accepted', note: 'LGTM' });
  assert.equal(review.isError, undefined);

  const gets = calls.filter(call => call.method === 'execution_get');
  assert.equal(gets.length, 3);
  assert.equal(gets[0]!.headers?.['x-1agents-query-fresh'], undefined, 'the explicit single query stays guardable');
  assert.equal(gets[1]!.headers?.['x-1agents-query-fresh'], '1', 'list detail reads must not consume the window');
  assert.equal(gets[2]!.headers?.['x-1agents-query-fresh'], '1', 'review internal reads must not be short-circuited');
});

test('conversation_send compacts gateway send and reply responses by dropping receipt and redundant fields', async () => {
  const { fetch } = fakeFetch({
    session_message_send: () => ({
      messageId: 'msg-1', fromSessionId: 'sess-pm', toHost: 'dsh-local', toSessionId: 'sess-b',
      mode: 'queue', status: 'accepted', expectsReply: true, threadId: 'thread-1', queuedOn: 'owner',
      receipt: { messageId: 'msg-1', status: 'accepted', attempts: 1, hostReceiptId: 'h-1' },
    }),
    session_message_reply: () => ({
      messageId: 'msg-2', fromSessionId: 'sess-pm', fromHost: 'dsh-local', toHost: 'dsh-local', toSessionId: 'sess-b',
      replyToMessageId: 'msg-1', mode: 'queue', status: 'accepted', expectsReply: false, threadId: 'thread-1', queuedOn: 'owner',
      receipt: { messageId: 'msg-2', status: 'accepted', attempts: 1, hostReceiptId: 'h-2' },
    }),
  });
  const mcp = createA2AApprovalMcpHandler({
    gatewayUrl: 'http://127.0.0.1:36814', defaultOriginSessionId: 'sess-pm', defaultSessionHost: 'dsh-local', fetch,
  });
  const sent = await mcp.invokeTool('conversation_send', { toSessionId: 'sess-b', text: 'hi', expectsReply: true });
  assert.equal(sent.isError, undefined);
  assert.deepEqual(JSON.parse(sent.content[0]!.text), {
    messageId: 'msg-1', threadId: 'thread-1', toSessionId: 'sess-b', status: 'accepted', expectsReply: true,
  });
  const replied = await mcp.invokeTool('conversation_send', { replyToMessageId: 'msg-1', text: 'ok' });
  assert.equal(replied.isError, undefined);
  assert.deepEqual(JSON.parse(replied.content[0]!.text), {
    messageId: 'msg-2', threadId: 'thread-1', toSessionId: 'sess-b', replyToMessageId: 'msg-1', status: 'accepted',
  });
});
