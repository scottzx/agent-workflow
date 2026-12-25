/**
 * The Layer B coordinator tool contract: 5 unified domain tools an external or in-process main
 * agent (a "coach") uses to run the whole A2A loop:
 *
 *   1. `todo`     — list / update the session's Async Todo board (with explicit tier-1 goal check)
 *   2. `task`     — dispatch (mandatory Todo 4-choose-1) / continue / query / review / cancel / ack
 *   3. `approval` — list / answer process requests / decide ticket proposals
 *   4. `discover` — list targets + atomic tasks / load role rules
 *   5. `observe`  — read workbench telemetry (trace / timeline / handoff / distill) / capture exemplar
 *
 * This file is the single source of truth for the names, the descriptions and the STRICT argument
 * shapes. It is shared by DSH native tools (`index.ts`), the in-process HTTP MCP (`review.ts`),
 * and the lightweight stdio MCP (`review-mcp.ts`).
 *
 * Security: every tool refuses a caller-supplied `originSessionId` (it is bound to the authenticated
 * session, never asserted by the caller) and every argument object is `additionalProperties: false`.
 */

export const COORDINATOR_TOOL_NAMES = [
  'todo', 'task', 'approval', 'discover', 'observe',
] as const;

export type CoordinatorToolName = typeof COORDINATOR_TOOL_NAMES[number];

/** Minimum meaningful code-point length for a sub-task Todo goal (tier-1 explicit goal check). */
export const TODO_GOAL_MIN_CODEPOINTS = 8;
const PLACEHOLDER_GOAL_RE = /^(todo|tbd|n\/a|none|pending|test|待定|无|测试|待补充|\.+|-+)$/i;

/** Explicit sub-task goal check (tier 1): non-empty trimmed string, >= 8 code points, no placeholders. */
export function validateCoordinatorTodoGoal(goal: unknown): { ok: true; goal: string } | { ok: false; message: string } {
  if (typeof goal !== 'string') return { ok: false, message: '子任务 goal 必填且必须是字符串' };
  const trimmed = goal.trim();
  if (!trimmed) return { ok: false, message: '子任务 goal 不能为空白' };
  if (PLACEHOLDER_GOAL_RE.test(trimmed)) {
    return { ok: false, message: `子任务 goal 不能使用占位词 "${trimmed}"，请写明具体目标与交付物` };
  }
  if (Array.from(trimmed).length < TODO_GOAL_MIN_CODEPOINTS) {
    return { ok: false, message: `子任务 goal 过短（至少 ${TODO_GOAL_MIN_CODEPOINTS} 个字符），请明确要完成的具体目标` };
  }
  return { ok: true, goal: trimmed };
}

/** A JSON-Schema-shaped property; the same object feeds the MCP schema and the DSH tool parameters. */
export interface CoordinatorProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  maxItems?: number;
  /** Array lower bound; a JSON-Schema bound for MCP + `validateCoordinatorArguments()`, never a DSH key. */
  minItems?: number;
  items?: CoordinatorProperty;
  properties?: Record<string, CoordinatorProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface CoordinatorToolSpec {
  name: CoordinatorToolName;
  description: string;
  parameters: Record<string, CoordinatorProperty>;
  required: readonly string[];
}

const idStr = (description: string): CoordinatorProperty => ({ type: 'string', description, minLength: 1, maxLength: 512 });
const todoStr = (description: string, maxLength: number): CoordinatorProperty => ({ type: 'string', description, maxLength });
const todoBool = (description: string): CoordinatorProperty => ({ type: 'boolean', description });
const stringArray = (description: string): CoordinatorProperty => ({
  type: 'array', description, maxItems: 64,
  items: { type: 'string', description: '绝对或仓库内路径。', minLength: 1, maxLength: 4096 },
});
const todoIdsArray = (description: string, minItems?: number, maxItems = 100): CoordinatorProperty => ({
  type: 'array', description, ...(minItems !== undefined ? { minItems } : {}), maxItems,
  items: todoStr('一个 Todo ID。', 512),
});

export const todoGatesProperty: CoordinatorProperty = {
  type: 'object', description: '与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。',
  properties: {
    script: { type: 'object', description: '确定性脚本门禁。', additionalProperties: false, properties: {
      checks: { type: 'array', description: '检查项 ID。', maxItems: 100, items: todoStr('检查项。', 512) },
      maxBounces: { type: 'integer', description: '脚本退回上限。', minimum: 0, maximum: 100 },
    } },
    checklist: { type: 'object', description: '独立 checker 复审门禁。', additionalProperties: false, properties: {
      checklistRefs: { type: 'array', description: '清单引用。', maxItems: 100, items: todoStr('清单引用。', 4096) },
      maxRevisions: { type: 'integer', description: '清单退回上限。', minimum: 0, maximum: 100 },
    } },
    rubric: { type: 'object', description: '评分门禁。', additionalProperties: false, properties: {
      dimensions: { type: 'array', description: '评分维度。', maxItems: 64, items: todoStr('维度名。', 128) },
      enforcement: { type: 'string', description: 'observe 或 block。', enum: ['observe', 'block'] },
      maxBounces: { type: 'integer', description: 'block 模式退回上限。', minimum: 0, maximum: 100 },
      threshold: { type: 'number', description: '0..1 阈值。', minimum: 0, maximum: 1 },
    } },
    humanGate: todoBool('是否要求工作台 person 放行；显式 false 与 person 出口互斥。'),
  },
  additionalProperties: false,
};

export const todoAcceptanceProperty: CoordinatorProperty = {
  type: 'object', description: '本 Todo 的完成定义；逐项结论只写板内 reviews。', additionalProperties: false,
  properties: {
    criteria: { type: 'array', description: '可核验完成标准。', minItems: 1, maxItems: 50, items: todoStr('一条标准。', 2000) },
    requiredArtifacts: { type: 'array', description: '必需产物相对路径。', maxItems: 50, items: todoStr('相对路径。', 1024) },
    allowHumanOverride: todoBool('默认 false；显式 true 仅允许工作台 person 凭冻结产物接管，coach 一律 403。'),
  },
  required: ['criteria'],
};

export const todoWakePolicyProperty: CoordinatorProperty = {
  type: 'object', description: '通知聚合与静默轻推策略。', additionalProperties: false,
  properties: {
    scope: { type: 'string', description: 'on_each/on_wave_all/on_failure_only。', enum: ['on_each', 'on_wave_all', 'on_failure_only'] },
    notifyOnTerminal: todoBool('终态是否附带 Snapshot。'),
    nudgeWhenIdle: todoBool('是否允许 Watchdog 轻推。'),
    quietGraceMs: { type: 'integer', description: '静默宽限毫秒。', minimum: 30000, maximum: 86400000 },
    maxNudges: { type: 'integer', description: '本 epoch 轻推上限。', minimum: 0, maximum: 10 },
  },
};

const todoCompletionPolicyProperty: CoordinatorProperty = {
  type: 'object', description: '分层收尾策略补丁（默认继承角色/派单/步骤默认值）。', additionalProperties: false,
  properties: {
    onBackgroundPending: { type: 'string', description: '后台任务未完成时的策略。', enum: ['keep_running', 'wait_then_nudge', 'fail'] },
    backgroundIdleTimeoutMs: { type: 'integer', description: '后台等待超时轻推阈值毫秒。', minimum: 30000, maximum: 86400000 },
    onMissingSubmit: { type: 'string', description: '未显式交卷时的策略。', enum: ['nudge_then_block', 'nudge_then_accept', 'nudge_then_fail', 'accept', 'fail'] },
    missingSubmitMaxNudges: { type: 'integer', description: '缺交卷最大轻推次数。', minimum: 0, maximum: 5 },
    onProviderError: { type: 'string', description: '模型错误横幅时的策略。', enum: ['fallback_model', 'retry', 'fail', 'block'] },
    providerErrorMaxRetries: { type: 'integer', description: '模型错误最大重试次数。', minimum: 0, maximum: 3 },
    onEmptyTurn: { type: 'string', description: '空轮次/截断时的策略。', enum: ['nudge_then_fail', 'retry', 'fail'] },
    emptyTurnMaxNudges: { type: 'integer', description: '空轮次最大轻推次数。', minimum: 0, maximum: 3 },
  },
};

export const todoItemProperty: CoordinatorProperty = {
  type: 'object', description: '一项动态 Todo；非删除项必须提供明确 goal（≥8 字符，禁止占位词）。', additionalProperties: false,
  properties: {
    todoId: todoStr('稳定 Todo ID。', 512), title: todoStr('标题。', 200), goal: todoStr('目标（≥8 字符，明确要完成什么）。', 4000),
    caseId: todoStr('可选 Case 分组。', 512),
    issueId: todoStr('可选关联 PM Issue（全局 iss_* 或当前目录 #N）。', 128),
    dependsOn: todoIdsArray('会话层依赖。'),
    waveId: todoStr('可选波次 ID。', 512), replacesTodoId: todoStr('被替代 Todo；落盘保留历史。', 512),
    advancePolicy: { type: 'string', description: '仅横向派单与整单终验；不控制纵向释放。', enum: ['coordinator', 'auto_advance', 'person'] },
    submitMode: { type: 'string', description: '原生交卷模式。', enum: ['turn_end', 'explicit_submit', 'ticket_submit'] },
    completionPolicy: todoCompletionPolicyProperty,
    gates: todoGatesProperty, acceptance: todoAcceptanceProperty, wakePolicy: todoWakePolicyProperty,
    atomicTaskId: todoStr('Stage-1 原子任务包 ID。', 128),
    order: { type: 'integer', description: '排序值。', minimum: 0, maximum: 1000000 },
    delete: todoBool('软删除；仅允许 {todoId, delete:true}，不得删除活动 Job 绑定的 Todo。'),
  },
};

const selectedOptionsProperty: CoordinatorProperty = {
  type: 'object',
  description: 'continue 确认选参结果；与 dispatch 的 optionMode="select" 互斥，不要同传。standard 传 {kind:"standard", provider, model, reasoning?} 或 {kind:"standard", confirmDefault:true}；ACP 传 {kind:"acp", modeId?, options:[{id,value}]} 或 {kind:"acp", confirmDefault:true}。',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['standard', 'acp'], description: '预设类别：standard 或 acp。' },
    confirmDefault: { type: 'boolean', description: 'true 表示接受当前默认配置（不得与其他选项同传）。' },
    provider: { type: 'string', description: 'standard：模型提供方 ID。', maxLength: 256 },
    model: { type: 'string', description: 'standard：模型 ID。', maxLength: 512 },
    reasoning: { type: 'string', description: 'standard：思考深度 ID。', maxLength: 64 },
    modeId: { type: 'string', description: 'acp：可选 ACP 模式 ID。', maxLength: 128 },
    options: {
      type: 'array',
      description: 'acp：ACP session/set_config_option 选项列表（如 model、thought_level）。',
      maxItems: 32,
      items: {
        type: 'object',
        description: '单个 ACP 选项键值。',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '选项 ID。', minLength: 1, maxLength: 128 },
          value: { type: 'string', description: '选项值。', minLength: 1, maxLength: 256 },
        },
        required: ['id', 'value'],
      },
    },
  },
  required: ['kind'],
};

/** Keep byte-identical to packages/service/src/a2a/approval-mcp.ts::COORDINATOR_TASK_DESCRIPTION. */
export const COORDINATOR_TASK_DESCRIPTION = 'A2A 子任务全生命周期唯一入口。dispatch 必填 optionMode（"select"|"last"）或在直传 selectedOptions 时省略 optionMode；optionMode="select" 与 selectedOptions 互斥，不得同时传。select 会停在 executionStatus="input_required"（awaitingOptions=true，displayState=awaiting_options_confirmation）并快速返回；随后用 task(action="continue", jobId=..., selectedOptions=...) 正式启动，省略 selectedOptions 等价于确认当前默认配置。dispatch/continue 可选 clientRequestId 幂等键（省略时同会话同逻辑请求自动生成并复用；网关超时/中断返回 outcome=unknown + reconcile 提示，可按 clientRequestId 反查）。action="dispatch" 派发新任务（必填待办四选一 todoId|todo|todoIds|todos，且每项 goal 必填 ≥8 字符；首次派单自动绑定会话）；"continue" 续派/返工已有 jobId；"query" 查单条（jobId 或 clientRequestId）或分页列表；"review" 记录业务验收；"cancel" 取消任务；"ack" 确认通知。dispatch/continue 成功后立即结束当前 turn，等待系统自动推送完成/审批通知；禁止同 turn 轮询。';

export const COORDINATOR_TOOLS: readonly CoordinatorToolSpec[] = [
  {
    name: 'todo',
    description: '管理当前会话的异步待办板：action="list"（省略且无 items 时默认）列出待办及绑定的原生 Job/Step 状态；action="update"（或传 items 时）批量创建、修改或软删除待办，每条非删除项必填有效 goal（≥8 字符、禁占位词）。',
    parameters: {
      action: { type: 'string', enum: ['list', 'update'], description: 'list（查询）或 update（创建/更新/删除）；省略时有 items 则为 update，否则为 list。' },
      lifecycle: { type: 'string', description: 'list：生命周期过滤。', enum: ['active', 'parked_waiting', 'blocked_human', 'terminal'] },
      caseId: todoStr('list：Case 分组过滤。', 512),
      includePrs: todoBool('list：是否附带关联 PR 只读摘要（默认 true，最近最多 3 条）。'),
      limit: { type: 'integer', description: 'list：每页条数 1..100。', minimum: 1, maximum: 100 },
      offset: { type: 'integer', description: 'list：非负偏移。', minimum: 0 },
      items: { type: 'array', description: 'update：1..50 项待办；delete=true 仅允许 {todoId, delete:true}。', minItems: 1, maxItems: 50, items: todoItemProperty },
      expectedBoardRevision: { type: 'integer', description: 'update：乐观锁版本，冲突返回 409。', minimum: 0 },
      clientRequestId: todoStr('update：幂等键。', 512),
    },
    required: [],
  },
  {
    name: 'task',
    // The description prefix is co-signed with acp-gateway-pm; keep it byte-identical to
    // packages/service/src/a2a/approval-mcp.ts::COORDINATOR_TASK_DESCRIPTION.
    description: COORDINATOR_TASK_DESCRIPTION,
    parameters: {
      action: { type: 'string', enum: ['dispatch', 'continue', 'query', 'review', 'cancel', 'ack'], description: '动作：dispatch / continue / query / review / cancel / ack。' },
      // dispatch: mandatory Todo 4-choose-1
      todoId: idStr('dispatch：引用待办板已有单条 todoId；review：Async Todo 的逐项验收目标（未传且 Job 只绑定唯一 asyncTodoId 时自动路由 async_todo_review；多绑定或队列任务必填）。'),
      todo: { ...todoItemProperty, description: 'dispatch：内联单条 Todo（需显式 todoId 与有效 goal）。' },
      todoIds: todoIdsArray('dispatch：引用待办板已有 2..50 条 todoId 组成纵向队列。', 2, 50),
      todos: { type: 'array', description: 'dispatch：内联 2..50 条有序渐进式 Todo 队列。', minItems: 2, maxItems: 50, items: todoItemProperty },
      expectedBoardRevision: { type: 'integer', description: 'dispatch：待办板乐观锁版本。', minimum: 0 },
      expectedTodoRevision: { type: 'integer', description: 'dispatch：单条 todoId 的乐观锁版本。', minimum: 0 },
      // dispatch target & execution options
      targetId: idStr('dispatch/query：执行目标 ID；dispatch 省略时自动选唯一启用的 agent_host。'),
      remote: idStr('dispatch：兼容远端宿主名，自动归一化为 targetId="host:<remote>"。'),
      title: { type: 'string', description: 'dispatch：任务标题。', maxLength: 512 },
      cwd: { type: 'string', description: 'dispatch：工作目录；固定角色/固定 cwd 目标不要传。', maxLength: 4096 },
      agentPreset: { type: 'string', description: 'dispatch：ACP agent preset；固定角色目标不要传。', maxLength: 512 },
      optionMode: { type: 'string', enum: ['select', 'last'], description: 'dispatch 选参模式，与 selectedOptions 互斥；直传 selectedOptions 时可省略。"select" 停在 input_required（awaitingOptions=true）并快速返回，随后用 continue + selectedOptions 正式启动；"last" 复用本会话上次选择（无则退回 select）。' },
      selectedOptions: selectedOptionsProperty,
      sandboxMode: { type: 'string', enum: ['read-only'], description: 'dispatch：只读沙箱。' },
      isolation: { type: 'string', enum: ['worktree'], description: 'dispatch：声明式隔离 git worktree。' },
      isolationMerge: { type: 'string', enum: ['ff-only'], description: 'dispatch：仅显式指定时允许验收后快进合并。' },
      atomicTaskId: { type: 'string', description: 'dispatch：Stage-1 原子任务包 ID（仅单条内联 todo 可传）。', maxLength: 512 },
      readOnlyPaths: stringArray('dispatch：额外只读宿主路径。'),
      deliveryMode: { type: 'string', enum: ['none', 'artifacts', 'workspace_files', 'workspace_git'], description: 'dispatch/continue：交付方式。' },
      routingRoleId: { type: 'string', description: 'dispatch：路由角色 ID（读取 routing.json）。', maxLength: 512 },
      routingSlot: { type: 'string', enum: ['worker', 'reviewer'], description: 'dispatch：路由槽位。' },
      peerJobId: idStr('dispatch：异模型同族约束校验用的对端任务 ID。'),
      replacesJobId: idStr('dispatch：被本任务替换的任务 ID。'),
      purpose: { type: 'string', description: 'dispatch：任务用途。', maxLength: 512 },
      prompt: { type: 'string', description: 'continue 常规返工必填（处于 awaiting_options 选参态时可省略，自动复用首轮冻结提示词）；dispatch 可选（≤4000 字符批次补充上下文，不替代 todo.goal）。', minLength: 1, maxLength: 262144 },
      clientRequestId: { type: 'string', description: 'dispatch/continue/query：幂等键或反查键；省略时同会话同逻辑请求自动生成并复用。', maxLength: 512 },
      // continue / query / review / cancel
      jobId: idStr('continue/review/cancel 必填；query 传入查单条详情，省略查分页列表。'),
      includeAttempts: { type: 'boolean', description: 'query(单条)：是否返回执行轮次历史。' },
      includePrompt: { type: 'boolean', description: 'query(单条)：是否返回首轮提示词。' },
      executionStatus: { type: 'string', description: 'query(列表)：执行状态过滤。', maxLength: 64 },
      limit: { type: 'integer', description: 'query(列表)：每页条数 1..100，默认 20。', minimum: 1, maximum: 100 },
      offset: { type: 'integer', description: 'query(列表)：分页偏移 ≥0，默认 0。', minimum: 0 },
      // review
      reviewStatus: { type: 'string', enum: ['accepted', 'changes_requested', 'rejected'], description: 'review：验收结论。' },
      note: { type: 'string', description: 'review：验收说明。', maxLength: 4000 },
      attemptId: { type: 'string', description: 'review：轮次 ID；省略自动补齐。', maxLength: 512 },
      resultRevision: { type: 'string', description: 'review：结果版本；省略自动补齐。', maxLength: 512 },
      resultDigest: { type: 'string', description: 'review：64 位 SHA256 结果摘要；省略自动补齐。', maxLength: 64 },
      // cancel
      cascade: { type: 'boolean', description: 'cancel：是否级联取消子任务。' },
      // ack
      noticeId: idStr('ack：待确认的通知 ID。'),
      kind: { type: 'string', enum: ['remote', 'execution'], description: 'ack：通知类型；省略自动匹配。' },
    },
    required: ['action'],
  },
  {
    name: 'approval',
    description: '处理 A2A 过程审批与任务单提议：action="list" 列出待处理请求；action="answer" 批准/拒绝过程请求（question 与提权由网关硬拒 403）；action="decide_proposal" 裁决任务单改进提议。',
    parameters: {
      action: { type: 'string', enum: ['list', 'answer', 'decide_proposal'], description: '动作：list / answer / decide_proposal。' },
      jobId: idStr('answer/decide_proposal 必填；list 可选（仅看该任务委派子树）。'),
      requestId: idStr('answer：过程请求 ID。'),
      outcome: { type: 'string', enum: ['approved', 'rejected'], description: 'answer：批准或拒绝。' },
      note: { type: 'string', description: 'answer/decide_proposal：决策理由。', maxLength: 2000 },
      stopTask: { type: 'boolean', description: 'answer：拒绝并立即终止整个子任务。' },
      proposalId: idStr('decide_proposal：提议 ID。'),
      state: { type: 'string', enum: ['accepted', 'rejected', 'done'], description: 'decide_proposal：裁决状态。' },
      expectedAttemptId: idStr('decide_proposal：可选乐观锁轮次 ID。'),
      expectedRound: { type: 'integer', description: 'decide_proposal：可选乐观锁轮次号。', minimum: 0 },
    },
    required: ['action'],
  },
  {
    name: 'discover',
    description: '只读探查执行环境：action="targets"（默认）返回已登记执行目标与 <cwd>/.1agents/tasks/* 原子任务包摘要；action="role_rules" 只读加载角色规则。',
    parameters: {
      action: { type: 'string', enum: ['targets', 'role_rules'], description: 'targets（默认）或 role_rules。' },
      cwd: { type: 'string', description: 'targets：扫描目录；省略取当前会话 cwd。', maxLength: 4096 },
      includeDisabled: { type: 'boolean', description: 'targets：是否包含已停用目标。' },
      roleId: idStr('role_rules：要读取规则的角色 ID。'),
      phase: { type: 'string', enum: ['all', 'implement', 'review', 'gate', 'coach'], description: 'role_rules：规则阶段过滤（默认 all）。' },
      projectRoot: { type: 'string', description: 'role_rules：可选项目根目录（受围栏约束）。', maxLength: 4096 },
    },
    required: [],
  },
  {
    name: 'observe',
    description: '只读观测与蒸馏沉淀：action="telemetry" 读取工作台 /workbench/telemetry/*（trace/timeline/handoff/distill）；action="exemplar" 收藏样板用于双源蒸馏。',
    parameters: {
      action: { type: 'string', enum: ['telemetry', 'exemplar'], description: '动作：telemetry 或 exemplar。' },
      // telemetry
      view: { type: 'string', enum: ['trace', 'timeline', 'handoff', 'distill'], description: 'telemetry：视图类型。' },
      traceId: { type: 'string', description: 'telemetry(trace)：traceId；省略列出近期 trace。', maxLength: 512 },
      sessionId: { type: 'string', description: 'telemetry：会话 ID；省略取当前会话。', maxLength: 128 },
      format: { type: 'string', enum: ['json', 'markdown'], description: 'telemetry：输出格式。' },
      limit: { type: 'integer', description: 'telemetry(trace)：列表条数上限。', minimum: 1, maximum: 200 },
      recentTurns: { type: 'integer', description: 'telemetry(handoff)：近轮次数。', minimum: 1, maximum: 10 },
      recentJobs: { type: 'integer', description: 'telemetry(handoff)：近期任务数。', minimum: 0, maximum: 20 },
      includeTrajectory: { type: 'boolean', description: 'telemetry(distill)：是否带轨迹。' },
      trajectoryView: { type: 'string', enum: ['brief', 'full'], description: 'telemetry/exemplar：轨迹视图。' },
      // exemplar
      source: {
        type: 'object', description: 'exemplar：样板来源。', additionalProperties: false,
        properties: {
          kind: { type: 'string', description: '来源类型。', enum: ['job', 'dsh_session'] },
          jobId: idStr('任务来源时的任务 ID。'),
          sessionId: { type: 'string', description: 'DSH 会话 ID。', maxLength: 128 },
          host: { type: 'string', description: '会话所在宿主。', maxLength: 128 },
          cwd: { type: 'string', description: '会话工作目录。', maxLength: 4096 },
        },
        required: ['kind'],
      },
      annotation: {
        type: 'object', description: 'exemplar：为什么值得蒸馏。', additionalProperties: false,
        properties: {
          whyWorthDistilling: { type: 'string', description: '蒸馏价值说明。', minLength: 1, maxLength: 4000 },
          humanRedlines: { type: 'array', description: '人工红线。', maxItems: 32, items: { type: 'string', description: '红线。', maxLength: 1000 } },
        },
        required: ['whyWorthDistilling'],
      },
      artifactPaths: stringArray('exemplar：样板产物路径。'),
      businessLine: { type: 'string', description: 'exemplar：业务线标识。', maxLength: 128 },
      targetRoleId: { type: 'string', description: 'exemplar：目标角色 ID。', maxLength: 128 },
      exemplarId: { type: 'string', description: 'exemplar：样板 ID；省略自动生成。', maxLength: 128 },
      requireTrajectory: { type: 'boolean', description: 'exemplar：是否要求轨迹。' },
    },
    required: ['action'],
  },
];

/** One MCP `tools/list` entry per tool; nested object schemas are preserved verbatim. */
export function coordinatorMcpTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return COORDINATOR_TOOLS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: [...spec.required], additionalProperties: false },
  }));
}

/** DSH native `@deepseek-ai/dsh-tools` parameter DSL converter. */
export function coordinatorDshParameters(spec: CoordinatorToolSpec): Record<string, unknown> {
  const scalar = new Set<CoordinatorProperty['type']>(['string', 'number', 'integer', 'boolean']);
  const convert = (property: CoordinatorProperty, isRequired?: boolean): Record<string, unknown> => {
    const { description, type, enum: values, items, properties, required } = property;
    const node: Record<string, unknown> = { type, description };
    if (values && scalar.has(type)) node.enum = [...values];
    if (items) node.items = convert(items);
    if (type === 'object') {
      if (properties) {
        node.properties = Object.fromEntries(
          Object.entries(properties).map(([key, value]) => [key, convert(value, Boolean(required?.includes(key)))]),
        );
      }
      node.additionalProperties = typeof property.additionalProperties === 'boolean'
        ? property.additionalProperties
        : !properties;
    }
    if (isRequired === true) node.required = true;
    return node;
  };
  return Object.fromEntries(Object.entries(spec.parameters).map(([key, value]) => [key, convert(value, spec.required.includes(key))]));
}

export type CoordinatorValidation = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

/** Strict, schema-driven validation. Unknown keys (including `originSessionId`) are a hard error. */
export function validateCoordinatorArguments(name: string, args: unknown): CoordinatorValidation {
  const spec = COORDINATOR_TOOLS.find(item => item.name === name);
  if (!spec) return { ok: false, error: `Unknown coordinator tool: ${name}` };
  const record = args === undefined ? {} : args;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return { ok: false, error: 'arguments must be an object' };
  const input = record as Record<string, unknown>;
  if ('originSessionId' in input) {
    return { ok: false, error: 'originSessionId is not accepted; it is bound to the authenticated session' };
  }
  const unknown = Object.keys(input).filter(key => !(key in spec.parameters));
  if (unknown.length) return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };
  const value: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(spec.parameters)) {
    const raw = input[key];
    if (raw === undefined || raw === null) {
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      continue;
    }
    const normalized = validateProperty(property, raw, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }
  return contextualValidation(name as CoordinatorToolName, value) ?? { ok: true, value };
}

function contextualValidation(name: CoordinatorToolName, value: Record<string, unknown>): CoordinatorValidation | undefined {
  if (name === 'todo') {
    const action = (value.action as string | undefined) ?? (value.items !== undefined ? 'update' : 'list');
    value.action = action;
    if (action === 'update') {
      const items = value.items as Record<string, unknown>[] | undefined;
      if (!items || items.length === 0) return { ok: false, error: 'todo(action="update") requires non-empty items' };
      for (const [index, item] of items.entries()) {
        if (item.delete === true) {
          const extra = Object.keys(item).filter(key => key !== 'todoId' && key !== 'delete');
          if (item.todoId === undefined) return { ok: false, error: `items[${index}].todoId is required for delete` };
          if (extra.length) return { ok: false, error: `items[${index}]: a delete item accepts only todoId and delete (got ${extra.join(', ')})` };
          continue;
        }
        const checked = validateCoordinatorTodoGoal(item.goal);
        if ('message' in checked) return { ok: false, error: `items[${index}].goal: ${checked.message}` };
      }
    }
    return undefined;
  }

  if (name === 'task') {
    const action = String(value.action);
    if (action === 'dispatch') {
      if (value.jobId !== undefined) return { ok: false, error: 'task(action="dispatch") creates a new task; use action="continue" for jobId' };
      if (value.targetId !== undefined && value.remote !== undefined) return { ok: false, error: 'pass either targetId or remote, not both' };
      if (value.isolationMerge !== undefined && value.isolation === undefined) return { ok: false, error: 'isolationMerge requires isolation="worktree"' };
      const shapes = [value.todoId, value.todo, value.todoIds, value.todos].filter(item => item !== undefined).length;
      if (shapes !== 1) {
        return { ok: false, error: '新建子任务必须绑定待办条目：todoId / todo / todoIds / todos 四选一（禁止无待办裸派单）' };
      }
      if (value.expectedTodoRevision !== undefined && value.todoId === undefined) {
        return { ok: false, error: 'expectedTodoRevision is only valid with todoId' };
      }
      if (value.prompt !== undefined && Array.from(String(value.prompt)).length > 4000) {
        return { ok: false, error: 'dispatch prompt supplement must be <= 4000 code points' };
      }
      const todo = value.todo as Record<string, unknown> | undefined;
      if (todo !== undefined) {
        if (typeof todo.todoId !== 'string' || !todo.todoId.trim()) return { ok: false, error: 'todo.todoId is required for inline todo dispatch' };
        const checked = validateCoordinatorTodoGoal(todo.goal);
        if ('message' in checked) return { ok: false, error: `todo.goal: ${checked.message}` };
      }
      const todos = value.todos as Record<string, unknown>[] | undefined;
      if (todos !== undefined) {
        for (const [index, item] of todos.entries()) {
          const checked = validateCoordinatorTodoGoal(item.goal);
          if ('message' in checked) return { ok: false, error: `todos[${index}].goal: ${checked.message}` };
        }
      }
      if (value.selectedOptions !== undefined) {
        if (value.optionMode === 'select') return { ok: false, error: 'optionMode="select" cannot be combined with selectedOptions' };
      } else if (value.optionMode !== 'select' && value.optionMode !== 'last') {
        return { ok: false, error: 'task(action="dispatch") requires optionMode ("select" | "last") or selectedOptions' };
      }
      return undefined;
    }
    if (action === 'query') {
      if (value.jobId !== undefined || value.clientRequestId !== undefined) return undefined;
      return undefined;
    }
    if (action === 'continue') {
      if (!value.jobId) return { ok: false, error: 'task(action="continue") requires jobId' };
      return undefined;
    }
    if (action === 'review') {
      if (!value.jobId) return { ok: false, error: 'task(action="review") requires jobId' };
      if (!value.reviewStatus) return { ok: false, error: 'task(action="review") requires reviewStatus' };
      if (typeof value.note !== 'string') return { ok: false, error: 'task(action="review") requires note' };
      return undefined;
    }
    if (action === 'cancel') {
      if (!value.jobId) return { ok: false, error: 'task(action="cancel") requires jobId' };
      return undefined;
    }
    if (action === 'ack') {
      if (!value.noticeId) return { ok: false, error: 'task(action="ack") requires noticeId' };
      return undefined;
    }
    return undefined;
  }

  if (name === 'approval') {
    const action = String(value.action);
    if (action === 'answer') {
      if (!value.jobId) return { ok: false, error: 'approval(action="answer") requires jobId' };
      if (!value.requestId) return { ok: false, error: 'approval(action="answer") requires requestId' };
      if (!value.outcome) return { ok: false, error: 'approval(action="answer") requires outcome' };
    } else if (action === 'decide_proposal') {
      if (!value.jobId) return { ok: false, error: 'approval(action="decide_proposal") requires jobId' };
      if (!value.proposalId) return { ok: false, error: 'approval(action="decide_proposal") requires proposalId' };
      if (!value.state) return { ok: false, error: 'approval(action="decide_proposal") requires state' };
    }
    return undefined;
  }

  if (name === 'discover') {
    const action = (value.action as string | undefined) ?? (value.roleId !== undefined ? 'role_rules' : 'targets');
    value.action = action;
    if (action === 'role_rules' && !value.roleId) return { ok: false, error: 'discover(action="role_rules") requires roleId' };
    return undefined;
  }

  if (name === 'observe') {
    const action = String(value.action);
    if (action === 'telemetry' && !value.view) return { ok: false, error: 'observe(action="telemetry") requires view' };
    if (action === 'exemplar') {
      if (!value.source) return { ok: false, error: 'observe(action="exemplar") requires source' };
      if (!value.annotation) return { ok: false, error: 'observe(action="exemplar") requires annotation' };
    }
    return undefined;
  }

  return undefined;
}

function validateProperty(property: CoordinatorProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (property.type === 'object') {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>;
    const allowed = property.properties ?? {};
    const open = property.additionalProperties ?? !property.properties;
    const extra = open ? [] : Object.keys(record).filter(key => !(key in allowed));
    if (extra.length) return fail(`unexpected argument: ${extra.join(', ')}`);
    const value: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(allowed)) {
      const item = record[key];
      if (item === undefined || item === null) {
        if (property.required?.includes(key)) return fail(`${key} is required`);
        continue;
      }
      const normalized = validateProperty(child, item, `${path}.${key}`);
      if ('error' in normalized) return normalized;
      value[key] = normalized.value;
    }
    return { value };
  }
  if (property.type === 'array') {
    if (!Array.isArray(raw)) return fail('must be an array');
    if (property.minItems !== undefined && raw.length < property.minItems) return fail(`must have at least ${property.minItems} items`);
    if (property.maxItems !== undefined && raw.length > property.maxItems) return fail(`must have at most ${property.maxItems} items`);
    const value: unknown[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const normalized = validateProperty(property.items!, raw[index], `${path}[${index}]`);
      if ('error' in normalized) return normalized;
      value.push(normalized.value);
    }
    return { value };
  }
  if (property.type === 'string') {
    if (typeof raw !== 'string') return fail('must be a string');
    if (property.minLength !== undefined && raw.length < property.minLength) return fail(`must be at least ${property.minLength} characters`);
    if (property.maxLength !== undefined && raw.length > property.maxLength) return fail(`must be at most ${property.maxLength} characters`);
    if (property.enum && !property.enum.includes(raw)) return fail(`must be one of ${property.enum.join(', ')}`);
    return { value: raw };
  }
  if (property.type === 'integer') {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return fail('must be an integer');
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (property.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail('must be a number');
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (typeof raw !== 'boolean') return fail('must be a boolean');
  return { value: raw };
}
