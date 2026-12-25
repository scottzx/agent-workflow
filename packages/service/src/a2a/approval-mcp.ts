/**
 * Unified A2A Coordinator MCP server (stdio, newline-delimited JSON-RPC 2.0).
 *
 * Exposes ONE clean surface (no legacy 28-tool default profile):
 *   - Layer A (8 session/conversation/room tools for standalone external clients):
 *     `session_identity`, `session_bind`, `conversation_send`, `conversation_inbox`,
 *     `room_create`, `room_members`, `room_post`, `room_history`
 *   - Layer B (5 unified A2A domain tools, 1:1 with DSH `coordinator-spec.ts` / `coordinator-tools.ts`, PM-gated):
 *     `todo`, `task`, `approval`, `discover`, `observe`
 *
 * Security boundary:
 *   - Every write operation is unconditionally stamped as `kind: "coach"`, never `kind: "person"`.
 *   - `originSessionId` is bound to the configured authenticated session and refused in tool arguments.
 *   - `task(action="dispatch")` strictly enforces mandatory Todo binding (4-choose-1: `todoId | todo | todoIds | todos`)
 *     and tier-1 explicit `goal` validation (`validateTodoGoal`).
 */
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { validateTodoGoal } from '../execution/async-todo.js';
import { assertAllowedRoleProjectPath, readRoleRules, resolveProjectRootFromCwd, type RoleRulesPhase } from '../roles/role-rules.js';
import { EXECUTION_QUERY_POLLING_BYPASS_HEADER } from './gateway.js';
import {
  AWAITING_OPTIONS_CONTINUE_NEXT_STEP,
  buildCoordinatorUnknownOutcome,
  clearStableClientRequestId,
  continueClientRequestScope,
  CoordinatorInvokeUnknown,
  dispatchClientRequestScope,
  isAbortLikeError,
  resolveStableClientRequestId,
} from './coordinator-client-request.js';

export const A2A_APPROVAL_MCP_SERVER_NAME = 'a2a-approval';
export const A2A_APPROVAL_MCP_SERVICE_ID = 'mcp-a2a-approval';
export const DEFAULT_A2A_GATEWAY_URL = 'http://127.0.0.1:36814';
export const DEFAULT_COACH_AGENT = 'coordinator';

const id = z.string().trim().min(1).max(512);
const promptText = z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim()), 'text must not be blank');
const sessionDeliveryModeSchema = z.enum(['queue', 'steer']);

const sessionBindArgsSchema = z.object({ host: id.optional() }).strict();
const sessionMessageSendArgsSchema = z.object({
  toSessionId: id.optional(),
  replyToMessageId: id.optional(),
  text: promptText,
  toHost: id.optional(),
  mode: sessionDeliveryModeSchema.optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  messageId: id.optional(),
  expectsReply: z.boolean().optional(),
  traceId: id.optional(),
}).strict().superRefine((value, ctx) => {
  const hasTarget = value.toSessionId !== undefined;
  const hasReply = value.replyToMessageId !== undefined;
  if (hasTarget === hasReply) {
    ctx.addIssue({ code: 'custom', message: 'Provide either toSessionId (new message) or replyToMessageId (reply), not both' });
  }
  if (hasReply && value.toHost !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['toHost'], message: 'toHost is derived from the original message when replying' });
  }
  if (hasReply && value.traceId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['traceId'], message: 'traceId is only accepted when sending a new message' });
  }
});
const sessionMessageInboxArgsSchema = z.object({
  direction: z.enum(['all', 'sent', 'received']).optional(),
  pendingOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();
const roomMemberInputSchema = z.object({ sessionId: id, host: id }).strict();
const roomCreateArgsSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  members: z.array(roomMemberInputSchema).max(15).optional(),
  maxAutoHops: z.union([z.literal(6), z.literal(7), z.literal(8)]).optional(),
  clientRequestId: id.optional(),
}).strict();
const roomMembersArgsSchema = z.object({
  roomId: id,
  action: z.enum(['list', 'add', 'remove']),
  memberSessionId: id.optional(),
  memberHost: id.optional(),
}).strict();
const roomPostArgsSchema = z.object({
  roomId: id,
  text: promptText,
  clientRequestId: id.optional(),
}).strict();
const roomHistoryArgsSchema = z.object({
  roomId: id,
  limit: z.number().int().min(1).max(200).optional(),
  beforeSeq: z.number().int().min(1).optional(),
}).strict();

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CoordinatorProfileProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  enum?: readonly string[];
  minimum?: number; maximum?: number; minLength?: number; maxLength?: number; maxItems?: number; minItems?: number;
  items?: CoordinatorProfileProperty;
  properties?: Record<string, CoordinatorProfileProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}
export interface CoordinatorProfileToolSpec {
  name: string;
  description: string;
  parameters: Record<string, CoordinatorProfileProperty>;
  required: readonly string[];
}

const idProp = (description: string): CoordinatorProfileProperty => ({ type: 'string', description, minLength: 1, maxLength: 512 });
const strProp = (description: string, maxLength: number): CoordinatorProfileProperty => ({ type: 'string', description, maxLength });
const boolProp = (description: string): CoordinatorProfileProperty => ({ type: 'boolean', description });
const strArrayProp = (description: string): CoordinatorProfileProperty => ({
  type: 'array', description, maxItems: 64,
  items: { type: 'string', description: '绝对或仓库内路径。', minLength: 1, maxLength: 4096 },
});
const todoIdsProp = (description: string, minItems?: number, maxItems = 100): CoordinatorProfileProperty => ({
  type: 'array', description, ...(minItems !== undefined ? { minItems } : {}), maxItems,
  items: strProp('一个 Todo ID。', 512),
});

const todoGatesProp: CoordinatorProfileProperty = {
  type: 'object', description: '与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。',
  properties: {
    script: { type: 'object', description: '确定性脚本门禁。', additionalProperties: false, properties: {
      checks: { type: 'array', description: '检查项 ID。', maxItems: 100, items: strProp('检查项。', 512) },
      maxBounces: { type: 'integer', description: '脚本退回上限。', minimum: 0, maximum: 100 },
    } },
    checklist: { type: 'object', description: '独立 checker 复审门禁。', additionalProperties: false, properties: {
      checklistRefs: { type: 'array', description: '清单引用。', maxItems: 100, items: strProp('清单引用。', 4096) },
      maxRevisions: { type: 'integer', description: '清单退回上限。', minimum: 0, maximum: 100 },
    } },
    rubric: { type: 'object', description: '评分门禁。', additionalProperties: false, properties: {
      dimensions: { type: 'array', description: '评分维度。', maxItems: 64, items: strProp('维度名。', 128) },
      enforcement: { type: 'string', description: 'observe 或 block。', enum: ['observe', 'block'] },
      maxBounces: { type: 'integer', description: 'block 模式退回上限。', minimum: 0, maximum: 100 },
      threshold: { type: 'number', description: '0..1 阈值。', minimum: 0, maximum: 1 },
    } },
    humanGate: boolProp('是否要求工作台 person 放行；显式 false 与 person 出口互斥。'),
  },
  additionalProperties: false,
};

const todoAcceptanceProp: CoordinatorProfileProperty = {
  type: 'object', description: '本 Todo 的完成定义；逐项结论只写板内 reviews。', additionalProperties: false,
  properties: {
    criteria: { type: 'array', description: '可核验完成标准。', minItems: 1, maxItems: 50, items: strProp('一条标准。', 2000) },
    requiredArtifacts: { type: 'array', description: '必需产物相对路径。', maxItems: 50, items: strProp('相对路径。', 1024) },
    allowHumanOverride: boolProp('默认 false；显式 true 仅允许工作台 person 凭冻结产物接管，coach 一律 403。'),
  },
  required: ['criteria'],
};

const todoWakePolicyProp: CoordinatorProfileProperty = {
  type: 'object', description: '通知聚合与静默轻推策略。', additionalProperties: false,
  properties: {
    scope: { type: 'string', description: 'on_each/on_wave_all/on_failure_only。', enum: ['on_each', 'on_wave_all', 'on_failure_only'] },
    notifyOnTerminal: boolProp('终态是否附带 Snapshot。'),
    nudgeWhenIdle: boolProp('是否允许 Watchdog 轻推。'),
    quietGraceMs: { type: 'integer', description: '静默宽限毫秒。', minimum: 30000, maximum: 86400000 },
    maxNudges: { type: 'integer', description: '本 epoch 轻推上限。', minimum: 0, maximum: 10 },
  },
};

const todoCompletionPolicyProp: CoordinatorProfileProperty = {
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

const todoItemProp: CoordinatorProfileProperty = {
  type: 'object', description: '一项动态 Todo；非删除项必须提供明确 goal（≥8 字符，禁止占位词）。', additionalProperties: false,
  properties: {
    todoId: strProp('稳定 Todo ID。', 512), title: strProp('标题。', 200), goal: strProp('目标（≥8 字符，明确要完成什么）。', 4000),
    caseId: strProp('可选 Case 分组。', 512),
    issueId: strProp('可选关联 PM Issue（全局 iss_* 或当前目录 #N）。', 128),
    dependsOn: todoIdsProp('会话层依赖。'),
    waveId: strProp('可选波次 ID。', 512), replacesTodoId: strProp('被替代 Todo；落盘保留历史。', 512),
    advancePolicy: { type: 'string', description: '仅横向派单与整单终验；不控制纵向释放。', enum: ['coordinator', 'auto_advance', 'person'] },
    submitMode: { type: 'string', description: '原生交卷模式。', enum: ['turn_end', 'explicit_submit', 'ticket_submit'] },
    completionPolicy: todoCompletionPolicyProp,
    gates: todoGatesProp, acceptance: todoAcceptanceProp, wakePolicy: todoWakePolicyProp,
    atomicTaskId: strProp('Stage-1 原子任务包 ID。', 128),
    order: { type: 'integer', description: '排序值。', minimum: 0, maximum: 1000000 },
    delete: boolProp('软删除；仅允许 {todoId, delete:true}，不得删除活动 Job 绑定的 Todo。'),
  },
};

const selectedOptionsProp: CoordinatorProfileProperty = {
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
/**
 * Compact next-step hint for a successful async dispatch/continue. Callers must end their turn and
 * wait for the system-pushed completion/approval notice instead of polling in the same turn.
 * Keep verbatim with packages/dsh-plugin/src/coordinator-tools.ts::ASYNC_TASK_NEXT_STEP_HINT.
 */
export const ASYNC_TASK_NEXT_STEP_HINT = '任务已异步派发/续派：请立即结束当前 turn，等待系统自动推送完成/审批通知；禁止在同一 turn 内轮询 task(action="query")、observe(action="telemetry") 或 conversation_inbox。';

function enrichProfileDispatchResult(view: Record<string, unknown>, clientRequestId: string): Record<string, unknown> {
  const jobId = typeof view.jobId === 'string' ? view.jobId : undefined;
  const attemptId = typeof view.attemptId === 'string' ? view.attemptId : undefined;
  const base = { ...view, clientRequestId, ...(view.awaitingOptions === true ? { displayState: 'awaiting_options_confirmation' } : {}) };
  if (view.awaitingOptions === true && jobId) {
    return { ...base, nextStep: { ...AWAITING_OPTIONS_CONTINUE_NEXT_STEP, jobId, ...(attemptId ? { attemptId } : {}) } };
  }
  return { ...base, nextStep: ASYNC_TASK_NEXT_STEP_HINT };
}

/**
 * The `task` tool description below is mirrored in packages/dsh-plugin/src/coordinator-spec.ts.
 * DSH-side schema/description text is owned and landed by acp-dsh-plugin-pm (co-sign); this PR
 * intentionally changes only the service-side wording. Keep both surfaces in sync across PRs.
 */
export const COORDINATOR_TASK_DESCRIPTION = 'A2A 子任务全生命周期唯一入口。dispatch 必填 optionMode（"select"|"last"）或在直传 selectedOptions 时省略 optionMode；optionMode="select" 与 selectedOptions 互斥，不得同时传。select 会停在 executionStatus="input_required"（awaitingOptions=true，displayState=awaiting_options_confirmation）并快速返回；随后用 task(action="continue", jobId=..., selectedOptions=...) 正式启动，省略 selectedOptions 等价于确认当前默认配置。dispatch/continue 可选 clientRequestId 幂等键（省略时同会话同逻辑请求自动生成并复用；网关超时/中断返回 outcome=unknown + reconcile 提示，可按 clientRequestId 反查）。action="dispatch" 派发新任务（必填待办四选一 todoId|todo|todoIds|todos，且每项 goal 必填 ≥8 字符；首次派单自动绑定会话）；"continue" 续派/返工已有 jobId；"query" 查单条（jobId 或 clientRequestId）或分页列表；"review" 记录业务验收；"cancel" 取消任务；"ack" 确认通知。dispatch/continue 成功后立即结束当前 turn，等待系统自动推送完成/审批通知；禁止同 turn 轮询。';

const COORDINATOR_PROFILE_TOOL_SPECS: readonly CoordinatorProfileToolSpec[] = [
  {
    name: 'todo',
    description: '管理当前会话的异步待办板：action="list"（省略且无 items 时默认）列出待办及绑定的原生 Job/Step 状态；action="update"（或传 items 时）批量创建、修改或软删除待办，每条非删除项必填有效 goal（≥8 字符、禁占位词）。',
    parameters: {
      action: { type: 'string', enum: ['list', 'update'], description: 'list（查询）或 update（创建/更新/删除）；省略时有 items 则为 update，否则为 list。' },
      lifecycle: { type: 'string', description: 'list：生命周期过滤。', enum: ['active', 'parked_waiting', 'blocked_human', 'terminal'] },
      caseId: strProp('list：Case 分组过滤。', 512),
      includePrs: boolProp('list：是否附带关联 PR 只读摘要（默认 true，最近最多 3 条）。'),
      limit: { type: 'integer', description: 'list：每页条数 1..100。', minimum: 1, maximum: 100 },
      offset: { type: 'integer', description: 'list：非负偏移。', minimum: 0 },
      items: { type: 'array', description: 'update：1..50 项待办；delete=true 仅允许 {todoId, delete:true}。', minItems: 1, maxItems: 50, items: todoItemProp },
      expectedBoardRevision: { type: 'integer', description: 'update：乐观锁版本，冲突返回 409。', minimum: 0 },
      clientRequestId: strProp('update：幂等键。', 512),
    },
    required: [],
  },
  {
    name: 'task',
    description: COORDINATOR_TASK_DESCRIPTION,
    parameters: {
      action: { type: 'string', enum: ['dispatch', 'continue', 'query', 'review', 'cancel', 'ack'], description: '动作：dispatch / continue / query / review / cancel / ack。' },
      todoId: idProp('dispatch：引用待办板已有单条 todoId；review：Async Todo 的逐项验收目标（未传且 Job 只绑定唯一 asyncTodoId 时自动路由 async_todo_review；多绑定或队列任务必填）。'),
      todo: { ...todoItemProp, description: 'dispatch：内联单条 Todo（需显式 todoId 与有效 goal）。' },
      todoIds: todoIdsProp('dispatch：引用待办板已有 2..50 条 todoId 组成纵向队列。', 2, 50),
      todos: { type: 'array', description: 'dispatch：内联 2..50 条有序渐进式 Todo 队列。', minItems: 2, maxItems: 50, items: todoItemProp },
      expectedBoardRevision: { type: 'integer', description: 'dispatch：待办板乐观锁版本。', minimum: 0 },
      expectedTodoRevision: { type: 'integer', description: 'dispatch：单条 todoId 的乐观锁版本。', minimum: 0 },
      targetId: idProp('dispatch/query：执行目标 ID；dispatch 省略时自动选唯一启用的 agent_host。'),
      remote: idProp('dispatch：兼容远端宿主名，自动归一化为 targetId="host:<remote>"。'),
      title: { type: 'string', description: 'dispatch：任务标题。', maxLength: 512 },
      cwd: { type: 'string', description: 'dispatch：工作目录；固定角色/固定 cwd 目标不要传。', maxLength: 4096 },
      agentPreset: { type: 'string', description: 'dispatch：ACP agent preset；固定角色目标不要传。', maxLength: 512 },
      optionMode: { type: 'string', enum: ['select', 'last'], description: 'dispatch 选参模式，与 selectedOptions 互斥；直传 selectedOptions 时可省略。"select" 停在 input_required（awaitingOptions=true）并快速返回，随后用 continue + selectedOptions 正式启动；"last" 复用本会话上次选择（无则退回 select）。' },
      selectedOptions: selectedOptionsProp,
      sandboxMode: { type: 'string', enum: ['read-only'], description: 'dispatch：只读沙箱。' },
      isolation: { type: 'string', enum: ['worktree'], description: 'dispatch：声明式隔离 git worktree。' },
      isolationMerge: { type: 'string', enum: ['ff-only'], description: 'dispatch：仅显式指定时允许验收后快进合并。' },
      atomicTaskId: { type: 'string', description: 'dispatch：Stage-1 原子任务包 ID（仅单条内联 todo 可传）。', maxLength: 512 },
      readOnlyPaths: strArrayProp('dispatch：额外只读宿主路径。'),
      deliveryMode: { type: 'string', enum: ['none', 'artifacts', 'workspace_files', 'workspace_git'], description: 'dispatch/continue：交付方式。' },
      routingRoleId: { type: 'string', description: 'dispatch：路由角色 ID（读取 routing.json）。', maxLength: 512 },
      routingSlot: { type: 'string', enum: ['worker', 'reviewer'], description: 'dispatch：路由槽位。' },
      peerJobId: idProp('dispatch：异模型同族约束校验用的对端任务 ID。'),
      replacesJobId: idProp('dispatch：被本任务替换的任务 ID。'),
      purpose: { type: 'string', description: 'dispatch：任务用途。', maxLength: 512 },
      prompt: { type: 'string', description: 'continue 常规返工必填（处于 awaiting_options 选参态时可省略，自动复用首轮冻结提示词）；dispatch 可选（≤4000 字符批次补充上下文，不替代 todo.goal）。', minLength: 1, maxLength: 262144 },
      clientRequestId: { type: 'string', description: 'dispatch/continue/query：幂等键或反查键；省略时同会话同逻辑请求自动生成并复用。', maxLength: 512 },
      jobId: idProp('continue/review/cancel 必填；query 传入查单条详情，省略查分页列表。'),
      includeAttempts: { type: 'boolean', description: 'query(单条)：是否返回执行轮次历史。' },
      includePrompt: { type: 'boolean', description: 'query(单条)：是否返回首轮提示词。' },
      executionStatus: { type: 'string', description: 'query(列表)：执行状态过滤。', maxLength: 64 },
      limit: { type: 'integer', description: 'query(列表)：每页条数 1..100，默认 20。', minimum: 1, maximum: 100 },
      offset: { type: 'integer', description: 'query(列表)：分页偏移 ≥0，默认 0。', minimum: 0 },
      reviewStatus: { type: 'string', enum: ['accepted', 'changes_requested', 'rejected'], description: 'review：验收结论。' },
      note: { type: 'string', description: 'review：验收说明。', maxLength: 4000 },
      attemptId: { type: 'string', description: 'review：轮次 ID；省略自动补齐。', maxLength: 512 },
      resultRevision: { type: 'string', description: 'review：结果版本；省略自动补齐。', maxLength: 512 },
      resultDigest: { type: 'string', description: 'review：64 位 SHA256 结果摘要；省略自动补齐。', maxLength: 64 },
      cascade: { type: 'boolean', description: 'cancel：是否级联取消子任务。' },
      noticeId: idProp('ack：待确认的通知 ID。'),
      kind: { type: 'string', enum: ['remote', 'execution'], description: 'ack：通知类型；省略自动匹配。' },
    },
    required: ['action'],
  },
  {
    name: 'approval',
    description: '处理 A2A 过程审批与任务单提议：action="list" 列出待处理请求；action="answer" 批准/拒绝过程请求（question 与提权由网关硬拒 403）；action="decide_proposal" 裁决任务单改进提议。',
    parameters: {
      action: { type: 'string', enum: ['list', 'answer', 'decide_proposal'], description: '动作：list / answer / decide_proposal。' },
      jobId: idProp('answer/decide_proposal 必填；list 可选（仅看该任务委派子树）。'),
      requestId: idProp('answer：过程请求 ID。'),
      outcome: { type: 'string', enum: ['approved', 'rejected'], description: 'answer：批准或拒绝。' },
      note: { type: 'string', description: 'answer/decide_proposal：决策理由。', maxLength: 2000 },
      stopTask: { type: 'boolean', description: 'answer：拒绝并立即终止整个子任务。' },
      proposalId: idProp('decide_proposal：提议 ID。'),
      state: { type: 'string', enum: ['accepted', 'rejected', 'done'], description: 'decide_proposal：裁决状态。' },
      expectedAttemptId: idProp('decide_proposal：可选乐观锁轮次 ID。'),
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
      roleId: idProp('role_rules：要读取规则的角色 ID。'),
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
      view: { type: 'string', enum: ['trace', 'timeline', 'handoff', 'distill'], description: 'telemetry：视图类型。' },
      traceId: { type: 'string', description: 'telemetry(trace)：traceId；省略列出近期 trace。', maxLength: 512 },
      sessionId: { type: 'string', description: 'telemetry：会话 ID；省略取当前会话。', maxLength: 128 },
      format: { type: 'string', enum: ['json', 'markdown'], description: 'telemetry：输出格式。' },
      limit: { type: 'integer', description: 'telemetry(trace)：列表条数上限。', minimum: 1, maximum: 200 },
      recentTurns: { type: 'integer', description: 'telemetry(handoff)：近轮次数。', minimum: 1, maximum: 10 },
      recentJobs: { type: 'integer', description: 'telemetry(handoff)：近期任务数。', minimum: 0, maximum: 20 },
      includeTrajectory: { type: 'boolean', description: 'telemetry(distill)：是否带轨迹。' },
      trajectoryView: { type: 'string', enum: ['brief', 'full'], description: 'telemetry/exemplar：轨迹视图。' },
      source: {
        type: 'object', description: 'exemplar：样板来源。', additionalProperties: false,
        properties: {
          kind: { type: 'string', description: '来源类型。', enum: ['job', 'dsh_session'] },
          jobId: idProp('任务来源时的任务 ID。'),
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
      artifactPaths: strArrayProp('exemplar：样板产物路径。'),
      businessLine: { type: 'string', description: 'exemplar：业务线标识。', maxLength: 128 },
      targetRoleId: { type: 'string', description: 'exemplar：目标角色 ID。', maxLength: 128 },
      exemplarId: { type: 'string', description: 'exemplar：样板 ID；省略自动生成。', maxLength: 128 },
      requireTrajectory: { type: 'boolean', description: 'exemplar：是否要求轨迹。' },
    },
    required: ['action'],
  },
];

const ROOM_LAYER_A_TOOLS: readonly McpToolDefinition[] = [
  { name: 'room_create', description: '创建小型多会话群聊（≤16 人，默认 2 秒防抖，agent 连续唤醒上限 8 跳）。',
    inputSchema: z.toJSONSchema(roomCreateArgsSchema) as Record<string, unknown> },
  { name: 'room_members', description: '查看群成员或增删成员（成员硬上限 16）。',
    inputSchema: z.toJSONSchema(roomMembersArgsSchema) as Record<string, unknown> },
  { name: 'room_post', description: '向群聊发消息。只有 @sessionId 提及的成员被唤醒；发件人绝不回投。',
    inputSchema: z.toJSONSchema(roomPostArgsSchema) as Record<string, unknown> },
  { name: 'room_history', description: '读取群聊最近消息（仅成员可调用）。',
    inputSchema: z.toJSONSchema(roomHistoryArgsSchema) as Record<string, unknown> },
];

const COORDINATOR_LAYER_A_TOOLS: readonly McpToolDefinition[] = [
  { name: 'session_identity', description: '只读返回当前 ACP 会话身份：sessionId、默认宿主 defaultHost、以及网关 origin。不返回任何凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'session_bind', description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } }, required: [], additionalProperties: false } },
  { name: 'conversation_send', description: '跨对话统一入口：传 toSessionId 发送新消息，或传 replyToMessageId 回复。发件方身份由当前会话自动锁定。',
    inputSchema: { type: 'object', properties: {
      toSessionId: { type: 'string', description: '接收消息的会话 ID。' }, replyToMessageId: { type: 'string', description: '要回复的留言 ID。' },
      text: { type: 'string', description: '正文。' }, toHost: { type: 'string', description: '目标宿主。' }, summary: { type: 'string', description: '摘要。' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' }, messageId: { type: 'string', description: '幂等键。' },
      expectsReply: { type: 'boolean', description: '是否希望回复。' }, traceId: { type: 'string', description: '因果 traceId（仅新消息）。' },
    }, required: ['text'], additionalProperties: false } },
  { name: 'conversation_inbox', description: '读取当前会话的跨会话收件箱，可按方向、待处理状态与分页筛选。',
    inputSchema: { type: 'object', properties: {
      direction: { type: 'string', enum: ['all', 'sent', 'received'], description: '方向。' }, pendingOnly: { type: 'boolean', description: '仅待处理。' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '条数。' }, offset: { type: 'integer', minimum: 0, description: '偏移。' },
    }, required: [], additionalProperties: false } },
  ...ROOM_LAYER_A_TOOLS,
];

export const COORDINATOR_LAYER_B_TOOL_NAMES: readonly string[] = COORDINATOR_PROFILE_TOOL_SPECS.map(tool => tool.name);

export const PM_PROFILE_TOOL_NAMES = ['issue', 'pr'] as const;
export type PmProfileToolName = typeof PM_PROFILE_TOOL_NAMES[number];

const PM_PROFILE_MAX_SUMMARY_CODE_POINTS = 400;
const PM_PROFILE_MAX_BODY_BYTES = 8192;
const PM_PROFILE_FORBIDDEN_IDENTITY_KEYS = new Set<string>([
  'authorKind',
  'authorId',
  'authorSessionId',
  'originSessionId',
  'jobId',
  'attemptId',
  'actor',
  'author',
  'role',
  'roleKind',
  'roleId',
  'isA2AWorker',
  'sandboxMode',
]);
const PM_SHA256_RE = /^[a-f0-9]{64}$/;

interface PmProfileProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  nullable?: boolean;
  enum?: readonly string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  maxItems?: number;
  minItems?: number;
  items?: PmProfileProperty;
  properties?: Record<string, PmProfileProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

interface PmProfileToolSpec {
  name: PmProfileToolName;
  description: string;
  parameters: Record<string, PmProfileProperty>;
  required: readonly string[];
}

const pmStr = (description: string, minLength: number, maxLength: number): PmProfileProperty => ({
  type: 'string', description, minLength, maxLength,
});
const pmStrList = (description: string, maxItems: number, minLength: number, maxLength: number): PmProfileProperty => ({
  type: 'array', description, maxItems, items: pmStr('字符串项。', minLength, maxLength),
});

/** Mirrored 1:1 with packages/dsh-plugin/src/pm-spec.ts::PM_TOOL_SPECS. */
const PM_PROFILE_TOOL_SPECS: readonly PmProfileToolSpec[] = [
  {
    name: 'issue',
    description: '在已登记白名单 PM Scope 内管理跨会话 Issue（Markdown SSOT）：支持 action="list" | "get" | "create" | "update" | "comment" | "close" | "reopen"。支持根 PM 通过 scopeMode="subtree" 穿透检索子级；summary ≤400 字符、body ≤8192 字节，超限硬拒。严禁传入身份字段（由服务端从已鉴权会话注入）。动作级权限由服务端按 roleKind/roleId/Scope 归属硬拦截。',
    parameters: {
      action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'comment', 'close', 'reopen'], description: '动作：list / get / create / update / comment / close / reopen。' },
      cwd: pmStr('目标工作目录（绝对路径）；省略时使用当前会话 cwd。', 1, 4096),
      issueId: pmStr('目标 Issue ID（全局 iss_* 或当前 Scope 相对短号如 #1 / frontend#1）。', 1, 128),
      scopeMode: { type: 'string', enum: ['self', 'children', 'subtree'], default: 'self', description: 'list：作用域查询模式（默认 self）。' },
      maxDepth: { type: 'integer', minimum: 1, maximum: 16, default: 8, description: 'list：子树检索最大深度（1..16，默认 8）。' },
      includeArchived: { type: 'boolean', default: false, description: 'list：是否包含已归档 Scope（默认 false）。' },
      groupBy: { type: 'string', enum: ['none', 'scope', 'state'], default: 'none', description: 'list：分组方式（none / scope / state，默认 none）。' },
      state: { type: 'string', enum: ['open', 'closed', 'all'], default: 'open', description: 'list：状态过滤（open / closed / all，默认 open）。' },
      kind: { type: 'string', enum: ['task', 'requirement', 'bug', 'discussion'], description: 'Issue 类型（task / requirement / bug / discussion）。' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 30, description: 'list：分页条数（1..100，默认 30）。' },
      offset: { type: 'integer', minimum: 0, default: 0, description: 'list：分页偏移（≥0，默认 0）。' },
      title: pmStr('create/update：Issue 标题（1..200 字符）。', 1, 200),
      summary: { type: 'string', minLength: 1, maxLength: PM_PROFILE_MAX_SUMMARY_CODE_POINTS, description: 'comment 等动作必填的精炼摘要（≤400 Unicode 码点，超限硬拒）。' },
      body: { type: 'string', maxLength: PM_PROFILE_MAX_BODY_BYTES, description: '精炼正文（≤8192 UTF-8 字节，超限硬拒；长报告请外链本地文件）。' },
      labels: pmStrList('标签列表（最多 20 项，每项 1..64 字符）。', 20, 1, 64),
      acceptanceCriteria: pmStrList('验收标准列表（最多 50 项，每项 1..500 字符）。', 50, 1, 500),
      parentIssueId: { type: 'string', nullable: true, minLength: 1, maxLength: 128, description: '可选父 Issue ID（传 null 可解除关联）。' },
      links: {
        type: 'array', maxItems: 32, description: '关联 Issue 边（最多 32 项）。',
        items: {
          type: 'object', description: '单条 Issue 关联。', additionalProperties: false, required: ['toId', 'relation'],
          properties: {
            toId: pmStr('目标 Issue ID 或短引用。', 1, 128),
            relation: { type: 'string', enum: ['relates', 'sub_issue', 'depends_on'], description: '关系类型（relates / sub_issue / depends_on）。' },
          },
        },
      },
      refs: pmStrList('comment：引用短号或全局 ID 列表（最多 20 项）。', 20, 1, 128),
      idempotencyKey: pmStr('写操作可选幂等键（1..128 字符）。', 1, 128),
    },
    required: ['action'],
  },
  {
    name: 'pr',
    description: '在已登记白名单 PM Scope 内管理泛化 PR（code / artifacts / report 三态合一，Markdown SSOT）：支持 action="list" | "get" | "open" | "update" | "comment" | "review" | "merge" | "close"。提交/更新/评价/合并会自动向关联 Issue 追加精炼联动记录；MVP 不改写 AsyncTodo 终态。summary ≤400 字符、body ≤8192 字节，超限硬拒。严禁传入身份字段（由服务端注入）。动作级权限（如 Worker 禁 approve/merge/close、禁跨级代合）由服务端硬拦截。',
    parameters: {
      action: { type: 'string', enum: ['list', 'get', 'open', 'update', 'comment', 'review', 'merge', 'close'], description: '动作：list / get / open / update / comment / review / merge / close。' },
      cwd: pmStr('目标工作目录（绝对路径）；省略时使用当前会话 cwd。', 1, 4096),
      prId: pmStr('目标 PR ID（全局 pr_* 或当前 Scope 相对短号如 !1 / backend!1）。', 1, 128),
      scopeMode: { type: 'string', enum: ['self', 'children', 'subtree'], default: 'self', description: 'list：作用域查询模式（默认 self）。' },
      maxDepth: { type: 'integer', minimum: 1, maximum: 16, default: 8, description: 'list：子树检索最大深度（1..16，默认 8）。' },
      includeArchived: { type: 'boolean', default: false, description: 'list：是否包含已归档 Scope（默认 false）。' },
      state: { type: 'string', enum: ['draft', 'open', 'changes_requested', 'approved', 'merged', 'closed', 'all'], default: 'open', description: 'list：状态过滤（默认 open）。' },
      kind: { type: 'string', enum: ['code', 'artifacts', 'report'], description: 'PR 载体类型（code / artifacts / report）。' },
      todoId: pmStr('可选关联 AsyncTodo ID（用于 todo(list) 只读投影）。', 1, 512),
      draft: { type: 'boolean', default: false, description: 'open/update：是否为草稿状态（默认 false）。' },
      title: pmStr('open/update：PR 标题（1..200 字符）。', 1, 200),
      summary: { type: 'string', minLength: 1, maxLength: PM_PROFILE_MAX_SUMMARY_CODE_POINTS, description: '精炼交付/评审摘要（≤400 Unicode 码点，超限硬拒）。' },
      body: { type: 'string', maxLength: PM_PROFILE_MAX_BODY_BYTES, description: '精炼正文（≤8192 UTF-8 字节，超限硬拒；长报告请外链本地文件）。' },
      labels: pmStrList('标签列表（最多 20 项，每项 1..64 字符）。', 20, 1, 64),
      keyChanges: pmStrList('关键变更要点（最多 30 项，每项 1..400 字符）。', 30, 1, 400),
      verification: pmStrList('验证结果摘要（最多 30 项，每项 1..400 字符）。', 30, 1, 400),
      openQuestions: pmStrList('待确认问题列表（最多 20 项，每项 1..400 字符）。', 20, 1, 400),
      closesIssues: pmStrList('合并时关联关闭（closes）的 Issue ID 或短号列表（最多 20 项）。', 20, 1, 128),
      relatesIssues: pmStrList('关联（relates）的 Issue ID 或短号列表（最多 20 项）。', 20, 1, 128),
      payload: { type: 'object', additionalProperties: true, description: '按 kind 校验的载体载荷：{code:{branch,baseBranch,commitSha?,worktreePath?,diffStat?}} | {artifacts:{files:[{path,sha256,sizeBytes,mediaType?}]}} | {report:{reportPaths?}}。' },
      verdict: { type: 'string', enum: ['comment', 'request_changes', 'approve'], description: 'review：评审结论（comment / request_changes / approve）。' },
      expectedRevision: { type: 'integer', minimum: 1, description: 'review(approve)/merge：乐观锁修订号。' },
      expectedDeliveryDigest: { type: 'string', minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$', description: 'review(approve)/merge：artifacts 载体的 64 位小写 hex SHA-256 交付摘要。' },
      autoCloseIssues: { type: 'boolean', default: false, description: 'merge：是否自动关闭 closes 关联 Issue（默认 false）。' },
      linkIssue: { type: 'boolean', default: true, description: 'comment：是否同步向关联 Issue 追加精炼联动评论（默认 true）。' },
      refs: pmStrList('comment/review：引用短号或全局 ID 列表（最多 20 项）。', 20, 1, 128),
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 30, description: 'list：分页条数（1..100，默认 30）。' },
      offset: { type: 'integer', minimum: 0, default: 0, description: 'list：分页偏移（≥0，默认 0）。' },
      idempotencyKey: pmStr('写操作可选幂等键（1..128 字符）。', 1, 128),
    },
    required: ['action'],
  },
];

function pmPropertyToJsonSchema(property: PmProfileProperty): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: property.nullable ? [property.type, 'null'] : property.type,
    description: property.description,
  };
  if (property.enum) schema.enum = [...property.enum];
  if (property.default !== undefined) schema.default = property.default;
  if (property.minimum !== undefined) schema.minimum = property.minimum;
  if (property.maximum !== undefined) schema.maximum = property.maximum;
  if (property.minLength !== undefined) schema.minLength = property.minLength;
  if (property.maxLength !== undefined) schema.maxLength = property.maxLength;
  if (property.pattern !== undefined) schema.pattern = property.pattern;
  if (property.minItems !== undefined) schema.minItems = property.minItems;
  if (property.maxItems !== undefined) schema.maxItems = property.maxItems;
  if (property.items) schema.items = pmPropertyToJsonSchema(property.items);
  if (property.type === 'object') {
    if (property.properties) {
      schema.properties = Object.fromEntries(
        Object.entries(property.properties).map(([key, value]) => [key, pmPropertyToJsonSchema(value)]),
      );
    }
    if (property.required) schema.required = [...property.required];
    schema.additionalProperties = typeof property.additionalProperties === 'boolean'
      ? property.additionalProperties
      : !property.properties;
  }
  return schema;
}

const PM_PROFILE_TOOLS: readonly McpToolDefinition[] = PM_PROFILE_TOOL_SPECS.map(spec => ({
  name: spec.name,
  description: spec.description,
  inputSchema: {
    type: 'object',
    properties: Object.fromEntries(Object.entries(spec.parameters).map(([key, value]) => [key, pmPropertyToJsonSchema(value)])),
    required: [...spec.required],
    additionalProperties: false,
  },
}));

export const COORDINATOR_PROFILE_TOOL_NAMES: readonly string[] = [
  ...COORDINATOR_LAYER_A_TOOLS.map(tool => tool.name),
  ...COORDINATOR_LAYER_B_TOOL_NAMES,
  ...PM_PROFILE_TOOL_NAMES,
];

/** The unified `tools/list` catalogue: 8 Layer A + 5 Layer B + 2 PM tools = 15 tools. */
export const COORDINATOR_PROFILE_TOOLS: readonly McpToolDefinition[] = [
  ...COORDINATOR_LAYER_A_TOOLS,
  ...COORDINATOR_PROFILE_TOOL_SPECS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: [...spec.required], additionalProperties: false } as Record<string, unknown>,
  })),
  ...PM_PROFILE_TOOLS,
];

function validatePmProfileProperty(property: PmProfileProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (raw === null) {
    if (property.nullable) return { value: null };
    return fail(`must be a ${property.type}`);
  }
  if (property.type === 'object') {
    if (typeof raw !== 'object' || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>;
    const allowed = property.properties ?? {};
    const open = property.additionalProperties ?? !property.properties;
    if (open && !property.properties) return { value: { ...record } };
    const extra = open ? [] : Object.keys(record).filter(key => !(key in allowed));
    if (extra.length > 0) return fail(`unexpected argument: ${extra.join(', ')}`);
    const value: Record<string, unknown> = open ? { ...record } : {};
    for (const [key, child] of Object.entries(allowed)) {
      const item = record[key];
      if (item === undefined) {
        if (property.required?.includes(key)) return fail(`${key} is required`);
        continue;
      }
      const normalized = validatePmProfileProperty(child, item, `${path}.${key}`);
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
      const normalized = validatePmProfileProperty(property.items!, raw[index], `${path}[${index}]`);
      if ('error' in normalized) return normalized;
      value.push(normalized.value);
    }
    return { value };
  }
  if (property.type === 'string') {
    if (typeof raw !== 'string') return fail('must be a string');
    if (property.minLength !== undefined && raw.length < property.minLength) return fail(`must be at least ${property.minLength} characters`);
    if (property.maxLength !== undefined && raw.length > property.maxLength) return fail(`must be at most ${property.maxLength} characters`);
    if (property.pattern !== undefined) {
      const re = property.pattern === '^[a-f0-9]{64}$' ? PM_SHA256_RE : new RegExp(property.pattern);
      if (!re.test(raw)) return fail(`must match pattern ${property.pattern}`);
    }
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

export function validatePmProfileArguments(
  name: string,
  raw: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const spec = PM_PROFILE_TOOL_SPECS.find(item => item.name === name);
  if (!spec) return { ok: false, error: `Unknown PM tool: ${name}` };
  const record = raw === undefined ? {} : raw;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, error: 'arguments must be an object' };
  }
  const input = record as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (PM_PROFILE_FORBIDDEN_IDENTITY_KEYS.has(key) && input[key] !== undefined) {
      return { ok: false, error: `${key} is not accepted; caller identity and authority are server-injected` };
    }
  }
  const unknown = Object.keys(input).filter(key => !(key in spec.parameters));
  if (unknown.length > 0) return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };
  const value: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(spec.parameters)) {
    const item = input[key];
    if (item === undefined) {
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      continue;
    }
    if (item === null) {
      if (property.nullable) { value[key] = null; continue; }
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      return { ok: false, error: `${key}: must be a ${property.type}` };
    }
    if (key === 'summary') {
      if (typeof item !== 'string') return { ok: false, error: 'summary: must be a string' };
      if (item.length < 1) return { ok: false, error: 'summary: must be at least 1 characters' };
      const cp = Array.from(item).length;
      if (cp > PM_PROFILE_MAX_SUMMARY_CODE_POINTS) {
        return { ok: false, error: `PM_SUMMARY_TOO_LARGE: summary exceeds hard limit of ${PM_PROFILE_MAX_SUMMARY_CODE_POINTS} Unicode code points (got ${cp})` };
      }
      value[key] = item;
      continue;
    }
    if (key === 'body') {
      if (typeof item !== 'string') return { ok: false, error: 'body: must be a string' };
      const bytes = Buffer.byteLength(item, 'utf8');
      if (bytes > PM_PROFILE_MAX_BODY_BYTES) {
        return { ok: false, error: `PM_BODY_TOO_LARGE: body exceeds hard limit of ${PM_PROFILE_MAX_BODY_BYTES} UTF-8 bytes (got ${bytes})` };
      }
      value[key] = item;
      continue;
    }
    const normalized = validatePmProfileProperty(property, item, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }
  return { ok: true, value };
}

/** Exported alias kept for package consumers; points to the unified coordinator surface. */
export const A2A_APPROVAL_MCP_TOOLS: readonly McpToolDefinition[] = COORDINATOR_PROFILE_TOOLS;

export function isCoordinatorProfileTool(name: string): boolean {
  return COORDINATOR_PROFILE_TOOL_NAMES.includes(name);
}

export function validateCoordinatorProfileArguments(
  name: string,
  args: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const spec = COORDINATOR_PROFILE_TOOL_SPECS.find(tool => tool.name === name);
  if (!spec) return { ok: false, error: `Unknown coordinator tool: ${name}` };
  const record = args === undefined ? {} : args;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return { ok: false, error: 'arguments must be an object' };
  const input = record as Record<string, unknown>;
  if ('originSessionId' in input) return { ok: false, error: 'originSessionId is not accepted; it is bound to the authenticated session' };
  const unknown = Object.keys(input).filter(key => !(key in spec.parameters));
  if (unknown.length) return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };
  const value: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(spec.parameters)) {
    const raw = input[key];
    if (raw === undefined || raw === null) {
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      continue;
    }
    const normalized = validateProfileProperty(property, raw, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }
  return profileContextualValidation(name, value) ?? { ok: true, value };
}

function profileContextualValidation(
  name: string,
  value: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } | undefined {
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
        const checked = validateTodoGoal(item.goal);
        if (!checked.ok) return { ok: false, error: `items[${index}].goal: ${checked.message}` };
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
        const checked = validateTodoGoal(todo.goal);
        if (!checked.ok) return { ok: false, error: `todo.goal: ${checked.message}` };
      }
      const todos = value.todos as Record<string, unknown>[] | undefined;
      if (todos !== undefined) {
        for (const [index, item] of todos.entries()) {
          const checked = validateTodoGoal(item.goal);
          if (!checked.ok) return { ok: false, error: `todos[${index}].goal: ${checked.message}` };
        }
      }
      if (value.selectedOptions !== undefined) {
        if (value.optionMode === 'select') return { ok: false, error: 'optionMode="select" cannot be combined with selectedOptions' };
      } else if (value.optionMode !== 'select' && value.optionMode !== 'last') {
        return { ok: false, error: 'task(action="dispatch") requires optionMode ("select" | "last") or selectedOptions' };
      }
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

function validateProfileProperty(property: CoordinatorProfileProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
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
      const normalized = validateProfileProperty(child, item, `${path}.${key}`);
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
      const normalized = validateProfileProperty(property.items!, raw[index], `${path}[${index}]`);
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

export interface A2AApprovalMcpOptions {
  gatewayUrl?: string;
  /** Kept optional for backwards CLI flag compatibility; only `'coordinator'` is supported. */
  profile?: 'coordinator';
  coachAgent?: string;
  coachSessionId?: string;
  defaultOriginSessionId?: string;
  defaultSessionHost?: string;
  defaultHostSessionId?: string;
  autoBindDefaultSession?: boolean;
  timeoutMs?: number;
  version?: string;
  fetch?: typeof globalThis.fetch;
  projectRoot?: string;
  workbenchToken?: string;
}

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function normalizeGatewayUrl(raw?: string): string {
  const value = (raw ?? process.env.A2A_GATEWAY_URL ?? DEFAULT_A2A_GATEWAY_URL).trim();
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('gatewayUrl must be an HTTP(S) URL without credentials');
  }
  return parsed.origin;
}

function formatError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map(issue => `${issue.path.join('.') || 'params'}: ${issue.message}`).join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

function envFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(value.trim())) return true;
  if (/^(0|false|no|off)$/i.test(value.trim())) return false;
  return fallback;
}

const ORIGIN_REQUIRED = 'originSessionId is required: set defaultOriginSessionId or A2A_DEFAULT_ORIGIN_SESSION_ID';

function compactRow(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The binding facts that decide whether a dispatch may carry `cwd` / `agentPreset`. This mirrors
 * packages/service/src/execution/targets.ts::resolve() EXACTLY:
 *   - ONLY `kind === 'resident_agent'` or a path agent (`binding.agentFile`) fixes cwd AND preset;
 *   - `binding.loadRole: true` merely asks the host to load a role — `resolve()` still takes cwd and
 *     preset from the task input — so it must NOT be treated as a fixed binding;
 *   - a plain agent_host takes cwd and preset per task, and a host that declares `allowedPresets`
 *     demands an explicit preset from that allowed set.
 * One helper serves both the validation and the forwarding, so the two can never disagree.
 */
interface TargetBindingFacts {
  fixedRole: boolean;
  fixedCwd: boolean;
  fixedPreset: boolean;
  allowedPresets: string[];
}
function targetBindingFacts(target: Record<string, unknown> | undefined): TargetBindingFacts {
  const binding = compactRow(target?.binding);
  const fixedRole = target?.kind === 'resident_agent' || typeof binding.agentFile === 'string';
  const allowedPresets = Array.isArray(binding.allowedPresets)
    ? binding.allowedPresets.filter((value): value is string => typeof value === 'string') : [];
  return {
    fixedRole,
    // targets.ts::resolve() reads cwd/preset from the binding ONLY on the fixed-role branch.
    fixedCwd: fixedRole,
    fixedPreset: fixedRole,
    allowedPresets,
  };
}

function profileTodoRow(raw: unknown): Record<string, unknown> {
  const todo = compactRow(raw);
  const jobs = Array.isArray(todo.jobs) ? todo.jobs.map(compactRow) : [];
  const reviews = Array.isArray(todo.reviews) ? todo.reviews.map(compactRow) : [];
  const latestReview = reviews[reviews.length - 1];
  return {
    todoId: todo.todoId, title: todo.title ?? '', lifecycle: todo.lifecycle,
    ...(todo.terminalReason !== undefined ? { terminalReason: todo.terminalReason } : {}),
    advancePolicy: todo.advancePolicy, submitMode: todo.submitMode,
    ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}),
    ...(todo.issueId !== undefined ? { issueId: todo.issueId } : {}),
    dependsOn: Array.isArray(todo.dependsOn) ? todo.dependsOn : [],
    order: todo.order, todoRevision: todo.todoRevision,
    jobs: jobs.map(job => ({
      jobId: job.jobId, active: job.active === true,
      ...(job.stepId !== undefined ? { stepId: job.stepId } : {}),
      ...(job.executionStatus !== undefined ? { executionStatus: job.executionStatus } : {}),
      ...(job.currentStepId !== undefined ? { currentStepId: job.currentStepId } : {}),
      ...(Array.isArray(job.steps) ? { stepCount: job.steps.length } : {}),
      ...(job.latestAcceptance !== undefined ? { latestAcceptance: job.latestAcceptance } : {}),
      ...(job.queueDelivery !== undefined ? { queueDelivery: job.queueDelivery } : {}),
    })),
    reviewCount: reviews.length,
    ...(latestReview ? { latestReview } : {}),
    ...(todo.prs !== undefined ? { prs: todo.prs } : {}),
    updatedAt: todo.updatedAt,
    // S1: the READ-ONLY derived relation projection of this todo. It adds fields only and it is
    // absent when the derivation has no row — the tool never invents a relation.
    ...(todo.derivedRelations !== undefined ? { derivedRelations: compactDerivedRelationRow(todo.derivedRelations) } : {}),
  };
}

/**
 * S1: the Tool-facing form of one derived relation row. It is FIELD-FAITHFUL to the shared DTO
 * (`TodoDerivedRelationRow`) — including `hints`, `edges`, `originSessionId` and `caseId` — so a tool
 * caller sees the SAME projection the A2A Todo API and the workbench route see.
 *
 * The fence fields (`authoritative`/`contractEligible`/`gateEligible`) are carried verbatim, so a
 * tool caller can see at a glance that these values are NOT admissible to a contract, a gate or an
 * acceptance decision.
 */
function compactDerivedRelationRow(raw: unknown): Record<string, unknown> {
  const row = compactRow(raw);
  return {
    relationSource: row.relationSource,
    readOnly: row.readOnly,
    authoritative: row.authoritative,
    contractEligible: row.contractEligible,
    gateEligible: row.gateEligible,
    description: row.description,
    todoId: row.todoId,
    originSessionId: row.originSessionId,
    ...(row.caseId !== undefined ? { caseId: row.caseId } : {}),
    ...(row.derivedParentTodoId !== undefined ? { derivedParentTodoId: row.derivedParentTodoId } : {}),
    childTodoIds: Array.isArray(row.childTodoIds) ? row.childTodoIds : [],
    dependsOn: Array.isArray(row.dependsOn) ? row.dependsOn : [],
    successors: Array.isArray(row.successors) ? row.successors : [],
    rootTodoIds: Array.isArray(row.rootTodoIds) ? row.rootTodoIds : [],
    rootTodoId: row.rootTodoId ?? null,
    depth: typeof row.depth === 'number' ? row.depth : 0,
    blockedBy: Array.isArray(row.blockedBy) ? row.blockedBy : [],
    hints: compactRow(row.hints),
    edges: Array.isArray(row.edges) ? row.edges : [],
  };
}

/**
 * S1: the Tool-facing SCOPE projection. Also FIELD-FAITHFUL to the shared DTO
 * (`TodoDerivedRelationScope`): the page `items` and the scope `relations` are present, next to the
 * aggregates, so the tool cannot silently disagree with the A2A/workbench reads.
 *
 * `aggregate` describes the whole scope (origin + case) and never the current page, while
 * `pagination` describes the page slice — the two must not be read as the same number.
 */
function compactDerivedRelationScope(raw: unknown): Record<string, unknown> {
  const scope = compactRow(raw);
  return {
    relationSource: scope.relationSource,
    readOnly: scope.readOnly,
    authoritative: scope.authoritative,
    contractEligible: scope.contractEligible,
    gateEligible: scope.gateEligible,
    description: scope.description,
    rootTodoIds: Array.isArray(scope.rootTodoIds) ? scope.rootTodoIds : [],
    rootTodoId: scope.rootTodoId ?? null,
    items: Array.isArray(scope.items) ? scope.items.map(compactDerivedRelationRow) : [],
    relations: Array.isArray(scope.relations) ? scope.relations : [],
    aggregate: compactRow(scope.aggregate),
    diagnostics: Array.isArray(scope.diagnostics) ? scope.diagnostics : [],
    pagination: compactRow(scope.pagination),
  };
}

function profileBoundTodoIds(view: Record<string, unknown>): string[] {
  const ids = [
    ...(typeof view.asyncTodoId === 'string' ? [view.asyncTodoId] : []),
    ...(Array.isArray(view.steps) ? view.steps.map(step => compactRow(step).asyncTodoId) : []),
  ].filter((item): item is string => typeof item === 'string' && item.length > 0);
  return [...new Set(ids)];
}

async function scanProfileAtomicTasks(cwd: string | undefined): Promise<{
  atomicTasks: Array<{ id: string; version: string; title?: string; summary?: string; taskDir: string; hasScriptGate: boolean; suggestedNextStepCount: number }>;
  invalidTasks: Array<{ taskDir: string; error: string }>;
}> {
  const atomicTasks: Array<{ id: string; version: string; title?: string; summary?: string; taskDir: string; hasScriptGate: boolean; suggestedNextStepCount: number }> = [];
  const invalidTasks: Array<{ taskDir: string; error: string }> = [];
  if (!cwd) return { atomicTasks, invalidTasks };
  let base: string;
  try {
    const root = await realpath(cwd);
    if (!root) return { atomicTasks, invalidTasks };
    base = await realpath(join(root, '.1agents', 'tasks'));
    if (!(base === root || base.startsWith(`${root}${sep}`))) return { atomicTasks, invalidTasks };
  } catch { return { atomicTasks, invalidTasks }; }
  let entries;
  try { entries = await readdir(base, { withFileTypes: true }); }
  catch { return { atomicTasks, invalidTasks }; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const taskDir = join(base, entry.name);
    try {
      const real = await realpath(taskDir);
      if (!(real === base || real.startsWith(`${base}${sep}`))) throw new Error('task dir escapes .1agents/tasks');
      const stat = await lstat(real);
      if (!stat.isDirectory()) throw new Error('task dir is not a directory');
      const spec = JSON.parse(await readFile(join(real, 'task.json'), 'utf8')) as Record<string, unknown>;
      const taskId = typeof spec.id === 'string' ? spec.id.trim() : '';
      const version = typeof spec.version === 'string' ? spec.version : (typeof spec.version === 'number' ? String(spec.version) : '');
      if (!taskId) throw new Error('task.json has no id');
      if (!version) throw new Error('task.json has no version');
      const gates = compactRow(spec.gates);
      const steps = Array.isArray(spec.suggestedNextSteps) ? spec.suggestedNextSteps : (Array.isArray(spec.nextSteps) ? spec.nextSteps : []);
      atomicTasks.push({
        id: taskId, version,
        ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
        ...(typeof spec.summary === 'string' ? { summary: spec.summary } : {}),
        taskDir: real, hasScriptGate: Boolean(gates.script), suggestedNextStepCount: steps.length,
      });
    } catch (error) {
      invalidTasks.push({ taskDir, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { atomicTasks, invalidTasks };
}

function compactConversationSendResult(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const row = raw as Record<string, unknown>;
  if (!('receipt' in row) || typeof row.messageId !== 'string') return raw;
  return {
    messageId: row.messageId,
    ...(typeof row.threadId === 'string' ? { threadId: row.threadId } : {}),
    ...(typeof row.toSessionId === 'string' ? { toSessionId: row.toSessionId } : {}),
    ...(typeof row.replyToMessageId === 'string' ? { replyToMessageId: row.replyToMessageId } : {}),
    status: row.status,
    ...(row.expectsReply === true ? { expectsReply: true } : {}),
  };
}

export function createA2AApprovalMcpHandler(options: A2AApprovalMcpOptions = {}) {
  const gatewayOrigin = normalizeGatewayUrl(options.gatewayUrl);
  const invokeEndpoint = new URL('/invoke', gatewayOrigin).href;
  const defaultCoachAgent = (options.coachAgent ?? process.env.A2A_MCP_COACH_AGENT ?? DEFAULT_COACH_AGENT).trim() || DEFAULT_COACH_AGENT;
  const defaultCoachSessionId = (options.coachSessionId ?? process.env.A2A_MCP_COACH_SESSION_ID ?? '').trim() || undefined;
  const defaultOriginSessionId = (options.defaultOriginSessionId ?? process.env.A2A_DEFAULT_ORIGIN_SESSION_ID ?? '').trim() || undefined;
  const defaultSessionHost = (options.defaultSessionHost ?? process.env.A2A_DEFAULT_SESSION_HOST ?? '').trim() || undefined;
  const defaultHostSessionId = (options.defaultHostSessionId ?? process.env.A2A_DEFAULT_HOST_SESSION_ID ?? '').trim() || undefined;
  const autoBindDefaultSession = options.autoBindDefaultSession ?? envFlag(process.env.A2A_AUTO_BIND_DEFAULT_SESSION, true);
  const configuredProjectRoot = (options.projectRoot ?? process.env.A2A_PROJECT_ROOT ?? '').trim() || undefined;
  const workbenchToken = (options.workbenchToken ?? process.env.A2A_WORKBENCH_TOKEN ?? '').trim() || undefined;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const version = options.version ?? '2.0.0';
  const fetchFn = options.fetch ?? globalThis.fetch;

  const resolveAuthenticatedOrigin = (): string | undefined => defaultOriginSessionId ?? defaultHostSessionId;

  const requireAuthenticatedSession = (): string => {
    const bound = resolveAuthenticatedOrigin();
    if (!bound) throw new Error(ORIGIN_REQUIRED);
    return bound;
  };

  async function invokeGateway(method: string, params: Record<string, unknown>, options?: { bypassPollingGuard?: boolean }): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(invokeEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json',
          ...(options?.bypassPollingGuard ? { [EXECUTION_QUERY_POLLING_BYPASS_HEADER]: '1' } : {}) },
        body: JSON.stringify({ method, params }),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown;
      try { parsed = text ? JSON.parse(text) : undefined; }
      catch { parsed = undefined; }
      if (!response.ok) {
        const bodyObj = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
        const message = bodyObj && typeof bodyObj.message === 'string' && bodyObj.message.trim()
          ? bodyObj.message
          : bodyObj && typeof bodyObj.error === 'string'
            ? bodyObj.error
            : `Gateway returned HTTP ${response.status}: ${text || response.statusText}`;
        const err = new Error(message) as Error & { code?: string; status?: number };
        const rawCode = bodyObj && typeof bodyObj.error === 'string'
          ? bodyObj.error
          : bodyObj && typeof bodyObj.code === 'string'
            ? bodyObj.code
            : undefined;
        if (rawCode && rawCode.startsWith('PM_')) {
          err.code = rawCode;
        }
        err.status = response.status;
        throw err;
      }
      return parsed;
    } catch (error) {
      if (isAbortLikeError(error)) throw new CoordinatorInvokeUnknown(buildCoordinatorUnknownOutcome({
        clientRequestId: typeof params.clientRequestId === 'string' ? params.clientRequestId : 'unknown',
        scope: method,
        ...(typeof params.jobId === 'string' ? { jobId: params.jobId } : {}),
      }), error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  let coordinatorBound = false;
  const ensureCoordinatorBound = async (sessionId: string): Promise<void> => {
    if (coordinatorBound || !autoBindDefaultSession || !defaultSessionHost) return;
    await invokeGateway('session_bind', { originSessionId: sessionId, host: defaultSessionHost, sessionId: defaultHostSessionId ?? sessionId });
    coordinatorBound = true;
  };

  const coordinatorIsPm = async (): Promise<boolean> => {
    const sessionId = resolveAuthenticatedOrigin();
    if (!sessionId) return false;
    try {
      const view = compactRow(await invokeGateway('session_capability_get', { originSessionId: sessionId }));
      return compactRow(view.capabilities).pm === true;
    } catch {
      return false;
    }
  };

  const listCoordinatorTargets = async () => {
    const listed = compactRow(await invokeGateway('execution_target_list', {}));
    return (Array.isArray(listed.targets) ? listed.targets : []).map(compactRow);
  };

  /**
   * The recommended routingRoleId of a target. Only a REACHABLE source counts: an `agent_host`
   * target can never carry `binding.roleId` (packages/service/src/execution/targets.ts refuses it:
   * "agent_host takes cwd and preset per task, not a fixed role binding") and the target config
   * schema is strict, so there is no top-level `roleId` either. `metadata.routingRoleId` is the one
   * free-form, registrable convention, so it is the only thing read here.
   */
  const recommendedRoleIdOf = (target: Record<string, unknown>): string | undefined => {
    const candidate = compactRow(target.metadata).routingRoleId;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  };

  const resolveCoordinatorTarget = async (requestedTargetId: string | undefined) => {
    const targets = await listCoordinatorTargets();
    if (requestedTargetId) {
      return { target: targets.find(item => item.targetId === requestedTargetId), targetId: requestedTargetId };
    }
    const hosts = targets.filter(item => item.kind === 'agent_host' && item.enabled !== false);
    if (hosts.length !== 1) {
      if (hosts.length === 0) {
        throw new Error('无法自动选择执行目标：当前没有启用的 agent_host 目标。请先调用 discover(action="targets") 核对目标登记与启用状态，再显式传 targetId。');
      }
      const available = hosts.map(item => {
        const id = String(item.targetId ?? '<unknown>');
        const roleId = recommendedRoleIdOf(item);
        return roleId ? `${id}（推荐 routingRoleId="${roleId}"）` : id;
      });
      const roleIds = [...new Set(hosts.map(recommendedRoleIdOf).filter((value): value is string => Boolean(value)))];
      const recommendation = roleIds.length
        ? roleIds.map(value => `"${value}"`).join('、')
        : '已登记目标未声明 metadata.routingRoleId；请按项目 .1agents/roles/<roleId>/routing.json 选择';
      throw new Error(`无法自动选择执行目标：当前有 ${hosts.length} 个启用的 agent_host 目标，必须显式传 targetId。可用 targetId：${available.join('、')}。推荐 routingRoleId（取自目标 metadata.routingRoleId）：${recommendation}。可先调用 discover(action="targets") 查看详情。`);
    }
    return { target: hosts[0], targetId: String(hosts[0]!.targetId) };
  };

  /** Check cwd/agentPreset against the target's ACTUAL binding instead of blanket-requiring both. */
  const validateDispatchTargetInputs = (target: Record<string, unknown> | undefined, args: Record<string, unknown>): void => {
    if (!target) return; // An explicitly requested unknown target is reported by the gateway itself.
    const { fixedCwd, fixedPreset, allowedPresets } = targetBindingFacts(target);
    const problems: string[] = [];
    if (args.cwd !== undefined && fixedCwd) {
      problems.push(`dispatch.cwd conflicts with target "${String(target.targetId)}": its binding.cwd is fixed (fixed role / path agent); omit cwd`);
    } else if (args.cwd === undefined && target.kind === 'agent_host' && !fixedCwd) {
      problems.push(`dispatch.cwd is required for target "${String(target.targetId)}": an agent_host without fixed binding.cwd needs an absolute remote cwd`);
    }
    if (args.agentPreset !== undefined && fixedPreset) {
      problems.push(`dispatch.agentPreset conflicts with target "${String(target.targetId)}": its preset is fixed; omit agentPreset`);
    } else if (args.agentPreset !== undefined && allowedPresets.length && !allowedPresets.includes(String(args.agentPreset))) {
      problems.push(`dispatch.agentPreset conflicts with target "${String(target.targetId)}": allowedPresets=[${allowedPresets.join(', ')}]`);
    } else if (args.agentPreset === undefined && allowedPresets.length && !fixedPreset) {
      problems.push(`dispatch.agentPreset is required for target "${String(target.targetId)}": restricted host allowedPresets=[${allowedPresets.join(', ')}]`);
    }
    if (problems.length) throw new Error(problems.join('；'));
  };

  async function invokeLayerA(name: string, rawArgs: unknown): Promise<unknown> {
    if (name === 'session_identity') {
      z.object({}).strict().parse(rawArgs ?? {});
      return {
        sessionId: resolveAuthenticatedOrigin() ?? null,
        hostSessionId: defaultHostSessionId ?? null,
        defaultHost: defaultSessionHost ?? null,
        origin: gatewayOrigin,
      };
    }
    const sessionId = requireAuthenticatedSession();
    if (name === 'session_bind') {
      const input = sessionBindArgsSchema.parse(rawArgs ?? {});
      const host = input.host ?? defaultSessionHost;
      if (!host) throw new Error('host is required: pass host or set A2A_DEFAULT_SESSION_HOST');
      const res = await invokeGateway('session_bind', { originSessionId: sessionId, host, sessionId: defaultHostSessionId ?? sessionId });
      coordinatorBound = true;
      return res;
    }
    if (name === 'conversation_send') {
      const input = sessionMessageSendArgsSchema.parse(rawArgs);
      if (input.replyToMessageId !== undefined) {
        return compactConversationSendResult(await invokeGateway('session_message_reply', {
          fromSessionId: sessionId,
          ...(defaultSessionHost ? { fromHost: defaultSessionHost } : {}),
          replyToMessageId: input.replyToMessageId,
          text: input.text,
          ...(input.mode ? { mode: input.mode } : {}),
          ...(input.summary ? { summary: input.summary } : {}),
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
        }));
      }
      return compactConversationSendResult(await invokeGateway('session_message_send', {
        fromSessionId: sessionId,
        ...(defaultSessionHost ? { fromHost: defaultSessionHost } : {}),
        toSessionId: input.toSessionId!,
        text: input.text,
        ...(input.toHost ? { toHost: input.toHost } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
        ...(input.traceId ? { traceId: input.traceId } : {}),
      }));
    }
    if (name === 'conversation_inbox') {
      const input = sessionMessageInboxArgsSchema.parse(rawArgs ?? {});
      return invokeGateway('session_message_inbox', {
        sessionId,
        ...(defaultSessionHost ? { host: defaultSessionHost } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
        ...(input.pendingOnly !== undefined ? { pendingOnly: input.pendingOnly } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
      });
    }
    if (name === 'room_create' || name === 'room_members' || name === 'room_post' || name === 'room_history') {
      const rawRecord = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
      for (const forbidden of ['sessionId', 'host', 'authorKind', 'fromSessionId', 'fromHost']) {
        if (forbidden in rawRecord) {
          throw new Error(`${forbidden} is not accepted; identity is locked to the authenticated session`);
        }
      }
    }
    if (name === 'room_create') {
      const input = roomCreateArgsSchema.parse(rawArgs ?? {});
      if (!defaultSessionHost) throw new Error('defaultSessionHost is required for room tools');
      return invokeGateway('room_create', {
        sessionId,
        host: defaultSessionHost,
        ...(input.title ? { title: input.title } : {}),
        ...(input.members ? { members: input.members } : {}),
        ...(input.maxAutoHops !== undefined ? { maxAutoHops: input.maxAutoHops } : {}),
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      });
    }
    if (name === 'room_members') {
      const input = roomMembersArgsSchema.parse(rawArgs);
      if (!defaultSessionHost) throw new Error('defaultSessionHost is required for room tools');
      return invokeGateway('room_members', {
        sessionId,
        host: defaultSessionHost,
        roomId: input.roomId,
        action: input.action,
        ...(input.memberSessionId ? { memberSessionId: input.memberSessionId } : {}),
        ...(input.memberHost ? { memberHost: input.memberHost } : {}),
      });
    }
    if (name === 'room_post') {
      const input = roomPostArgsSchema.parse(rawArgs);
      if (!defaultSessionHost) throw new Error('defaultSessionHost is required for room tools');
      return invokeGateway('room_post', {
        sessionId,
        host: defaultSessionHost,
        roomId: input.roomId,
        text: input.text,
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      });
    }
    if (name === 'room_history') {
      const input = roomHistoryArgsSchema.parse(rawArgs);
      if (!defaultSessionHost) throw new Error('defaultSessionHost is required for room tools');
      return invokeGateway('room_history', {
        sessionId,
        host: defaultSessionHost,
        roomId: input.roomId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
      });
    }
    throw new Error(`Unknown Layer A tool: ${name}`);
  }

  async function invokeLayerB(name: string, rawArgs: unknown): Promise<unknown> {
    const sessionId = requireAuthenticatedSession();
    const validated = validateCoordinatorProfileArguments(name, rawArgs);
    if (!validated.ok) throw new Error(validated.error);
    if (!(await coordinatorIsPm())) {
      throw new Error('PM stamp required: Layer B coordinator tools are only available to declared PM sessions');
    }
    const args = validated.value;
    const coach = { kind: 'coach' as const, agent: defaultCoachAgent, sessionId: defaultCoachSessionId ?? sessionId };

    if (name === 'todo') {
      if (args.action === 'update') {
        const scope = 'todo:update';
        const clientRequestId = resolveStableClientRequestId(sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
        const items = (Array.isArray(args.items) ? args.items : []).map(raw => {
          const item = compactRow(raw);
          return item.delete === true ? { todoId: item.todoId, delete: true } : item;
        });
        const result = compactRow(await invokeGateway('async_todo_upsert', {
          originSessionId: sessionId, items,
          ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
          clientRequestId,
          decidedBy: coach,
        }));
        clearStableClientRequestId(sessionId, scope);
        return {
          clientRequestId,
          boardRevision: result.boardRevision ?? 0,
          replayed: result.replayed === true,
          todos: (Array.isArray(result.items) ? result.items : []).map(profileTodoRow),
        };
      }
      const listed = compactRow(await invokeGateway('async_todo_list', {
        originSessionId: sessionId,
        ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
        ...(args.caseId !== undefined ? { caseId: args.caseId } : {}),
        ...(args.includePrs !== undefined ? { includePrs: args.includePrs } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
      }));
      const items = Array.isArray(listed.items) ? listed.items : [];
      return {
        boardRevision: listed.boardRevision ?? 0,
        total: typeof listed.total === 'number' ? listed.total : items.length,
        offset: typeof listed.offset === 'number' ? listed.offset : 0,
        limit: typeof listed.limit === 'number' ? listed.limit : items.length,
        todos: items.map(profileTodoRow),
        // S1: the scope-level derived relation summary. It is present only when the gateway returned
        // one, and it is never authoritative — it may not decide a contract, a gate or an acceptance.
        ...(listed.derivedRelationsScope !== undefined
          ? { derivedRelationsScope: compactDerivedRelationScope(listed.derivedRelationsScope) }
          : {}),
      };
    }

    if (name === 'task') {
      const action = String(args.action);
      if (action === 'dispatch') {
        await ensureCoordinatorBound(sessionId);
        const requestedTargetId = typeof args.targetId === 'string'
          ? args.targetId
          : (typeof args.remote === 'string' ? `host:${args.remote}` : undefined);
        const { target, targetId } = await resolveCoordinatorTarget(requestedTargetId);
        validateDispatchTargetInputs(target, args);
        const { fixedCwd, fixedPreset } = targetBindingFacts(target);
        const scope = dispatchClientRequestScope(args);
        const clientRequestId = resolveStableClientRequestId(sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
        const params: Record<string, unknown> = {
          originSessionId: sessionId,
          targetId,
          initiatedBy: coach,
          clientRequestId,
          ...(args.todoId !== undefined ? { todoId: args.todoId } : {}),
          ...(args.todo !== undefined ? { todo: args.todo } : {}),
          ...(args.todoIds !== undefined ? { todoIds: args.todoIds } : {}),
          ...(args.todos !== undefined ? { todos: args.todos } : {}),
          ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
          ...(args.expectedTodoRevision !== undefined ? { expectedTodoRevision: args.expectedTodoRevision } : {}),
        };
        if (args.cwd !== undefined && !fixedCwd) params.cwd = args.cwd;
        if (args.agentPreset !== undefined && !fixedPreset) params.agentPreset = args.agentPreset;
        for (const key of ['optionMode', 'selectedOptions', 'sandboxMode', 'isolation', 'isolationMerge', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId', 'purpose'] as const) {
          if (args[key] !== undefined) params[key] = args[key];
        }
        if (typeof args.prompt === 'string' && args.prompt.trim()) params.prompt = args.prompt.trim();
        if (typeof args.atomicTaskId === 'string' && args.todo !== undefined) params.atomicTaskId = args.atomicTaskId;
        if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
        if (typeof args.replacesJobId === 'string') params.replacesJobId = args.replacesJobId;
        const view = compactRow(await invokeGateway('async_todo_dispatch', params));
        clearStableClientRequestId(sessionId, scope);
        return enrichProfileDispatchResult({
          jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? targetId,
          traceId: view.traceId ?? view.jobId, boardRevision: view.boardRevision ?? 0,
          todoBindings: Array.isArray(view.todoBindings) ? view.todoBindings : [],
          ...(view.awaitingOptions === true ? { awaitingOptions: true } : {}),
          ...(view.optionSelection ? { optionSelection: view.optionSelection } : {}),
          ...(view.started === true ? { started: true } : {}),
          ...(view.optionSource ? { optionSource: view.optionSource } : {}),
          ...(view.appliedOptions ? { appliedOptions: view.appliedOptions } : {}),
          ...(view.notice ? { notice: view.notice } : {}),
          ...(view.isolation ? { isolation: view.isolation } : {}),
          ...(view.taskId ? { taskId: view.taskId } : {}),
          ...(view.sessionId ? { sessionId: view.sessionId } : {}),
          ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
          ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
          ...(args.isolation !== undefined ? { isolationMode: args.isolation } : {}),
          ...(args.isolationMerge !== undefined ? { isolationMergeMode: args.isolationMerge } : {}),
          ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}),
        }, clientRequestId);
      }
      if (action === 'continue') {
        const scope = continueClientRequestScope(String(args.jobId));
        const clientRequestId = resolveStableClientRequestId(sessionId, scope, typeof args.clientRequestId === 'string' ? args.clientRequestId : undefined);
        const continueInput: Record<string, unknown> = {
          ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
          ...(args.selectedOptions !== undefined ? { selectedOptions: args.selectedOptions } : {}),
        };
        const view = compactRow(await invokeGateway('execution_continue', {
          originSessionId: sessionId, jobId: args.jobId, input: continueInput,
          clientRequestId,
          initiatedBy: coach, ...(args.deliveryMode !== undefined ? { deliveryMode: args.deliveryMode } : {}),
        }));
        clearStableClientRequestId(sessionId, scope);
        return {
          clientRequestId,
          jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, traceId: view.traceId ?? view.jobId,
          ...(view.started === true ? { started: true } : {}),
          ...(view.optionSource ? { optionSource: view.optionSource } : {}),
          ...(view.appliedOptions ? { appliedOptions: view.appliedOptions } : {}),
          ...(view.notice ? { notice: view.notice } : {}),
          nextStep: ASYNC_TASK_NEXT_STEP_HINT,
        };
      }
      if (action === 'query') {
        if (typeof args.jobId === 'string' || typeof args.clientRequestId === 'string') {
          const includeAttempts = args.includeAttempts === true, includePrompt = args.includePrompt === true;
          const view = compactRow(await invokeGateway('execution_get', {
            originSessionId: sessionId,
            ...(typeof args.jobId === 'string' ? { jobId: args.jobId } : {}),
            ...(typeof args.clientRequestId === 'string' ? { clientRequestId: args.clientRequestId } : {}),
          }));
          const result = compactRow(view.result), acceptance = compactRow(view.businessAcceptance);
          const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
          const latestAcceptance = Object.keys(acceptance).length ? acceptance : (history.at(-1) as Record<string, unknown> | undefined);
          const metadata = compactRow(view.resultMetadata), attempts = Array.isArray(view.attempts) ? view.attempts : [];
          const boundTodoIds = profileBoundTodoIds(view);
          let asyncTodo: Record<string, unknown> | undefined;
          if (boundTodoIds.length) {
            const todos: Record<string, unknown>[] = [];
            for (const todoId of boundTodoIds.slice(0, 5)) {
              try { todos.push(profileTodoRow(compactRow(await invokeGateway('async_todo_get', { originSessionId: sessionId, todoId })).item)); }
              catch { /* best-effort */ }
            }
            asyncTodo = { todoIds: boundTodoIds, ...(typeof view.asyncTodoQueueId === 'string' ? { queueId: view.asyncTodoQueueId } : {}), ...(todos.length ? { todos } : {}) };
          }
          return {
            jobId: view.jobId, sourceId: view.sourceId, title: view.title ?? '', targetId: view.targetId,
            executionStatus: view.executionStatus, currentAttemptId: view.currentAttemptId, traceId: view.traceId ?? view.jobId,
            updatedAt: view.updatedAt, resultSummary: view.resultSummary ?? result.resultSummary ?? '',
            resultArtifacts: Array.isArray(result.resultArtifacts) ? result.resultArtifacts : (Array.isArray(view.artifactLinks) ? view.artifactLinks : []),
            ...(view.isolation ? { isolation: view.isolation } : {}),
            ...(view.awaitingOptions === true ? {
              awaitingOptions: true,
              displayState: view.displayState ?? 'awaiting_options_confirmation',
              ...(view.nextStep ? { nextStep: view.nextStep } : {}),
            } : {}),
            ...(view.optionSelection ? { optionSelection: view.optionSelection } : {}),
            ...(view.atomicTaskReceipt ? { atomicTaskReceipt: view.atomicTaskReceipt } : {}),
            ...(view.atomicTaskGate ? { atomicTaskGate: view.atomicTaskGate } : {}),
            ...(Array.isArray(view.suggestedNextSteps) ? { suggestedNextSteps: view.suggestedNextSteps } : {}),
            ...(metadata.validation ? { validation: metadata.validation } : {}),
            pendingProcessRequestCount: typeof view.pendingProcessRequestCount === 'number' ? view.pendingProcessRequestCount : 0,
            ...(view.pendingApprovalId ? { pendingApprovalId: view.pendingApprovalId } : {}),
            ...(view.pendingProcessRequest ? { pendingProcessRequest: view.pendingProcessRequest } : {}),
            ...(latestAcceptance ? { latestAcceptance } : {}),
            ...(asyncTodo ? { asyncTodo } : {}),
            ...(view.error ? { error: view.error } : {}),
            ...(view.pollingReminder !== undefined ? { pollingReminder: view.pollingReminder } : {}),
            ...(includeAttempts ? { attempts: attempts.map(item => {
              const row = compactRow(item);
              return { attemptId: row.attemptId, executionStatus: row.executionStatus, submissionStatus: row.submissionStatus, phase: row.phase,
                createdAt: row.createdAt, updatedAt: row.updatedAt, resultSummary: compactRow(row.result).resultSummary,
                resultRevision: row.resultRevision, resultDigest: row.resultDigest, ...(includePrompt ? { input: row.input } : {}) };
            }) } : {}),
          };
        }
        const limit = typeof args.limit === 'number' ? args.limit : 20, offset = typeof args.offset === 'number' ? args.offset : 0;
        const listed = compactRow(await invokeGateway('execution_list', {
          originSessionId: sessionId,
          ...(args.executionStatus !== undefined ? { executionStatus: args.executionStatus } : {}),
          ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
          limit, offset,
        }));
        const jobs = Array.isArray(listed.jobs) ? listed.jobs : [];
        const rows = await Promise.all(jobs.map(async raw => {
          const job = compactRow(raw);
          let detail: Record<string, unknown> = {};
          try { detail = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: job.jobId }, { bypassPollingGuard: true })); }
          catch { detail = {}; }
          return {
            jobId: job.jobId, title: job.title ?? '', executionStatus: job.executionStatus, targetId: job.targetId, updatedAt: job.updatedAt,
            pendingProcessRequestCount: typeof detail.pendingProcessRequestCount === 'number' ? detail.pendingProcessRequestCount : 0,
            ...(detail.pendingApprovalId ? { pendingApprovalId: detail.pendingApprovalId } : {}),
            ...(typeof detail.atomicTaskId === 'string' ? { atomicTaskId: detail.atomicTaskId } : {}),
            ...(detail.atomicTaskReceipt ? { hasReceipt: true } : {}),
            ...(Array.isArray(detail.suggestedNextSteps) ? { suggestedNextStepCount: detail.suggestedNextSteps.length } : {}),
          };
        }));
        return { total: typeof listed.total === 'number' ? listed.total : rows.length, offset, limit, jobs: rows };
      }
      if (action === 'cancel') {
        const view = compactRow(await invokeGateway('execution_cancel', {
          originSessionId: sessionId, jobId: args.jobId, ...(args.cascade !== undefined ? { cascade: args.cascade } : {}),
        }));
        return { jobId: view.jobId ?? args.jobId, executionStatus: view.executionStatus, cancelled: view.executionStatus === 'canceled' };
      }
      if (action === 'review') {
        const requested = String(args.reviewStatus);
        const recorded = requested === 'rejected' ? 'changes_requested' : requested;
        const note = typeof args.note === 'string' ? args.note : '';
        const explicitTodoId = typeof args.todoId === 'string' ? args.todoId : undefined;
        // Review is a write path that only needs the current persisted revision/digest; never let a
        // courtesy task-query window make this internal read see an older snapshot.
        const jobView = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: args.jobId }, { bypassPollingGuard: true }));
        const boundTodoIds = profileBoundTodoIds(jobView);
        const queueJob = typeof jobView.asyncTodoQueueId === 'string';
        const hasBoundAsyncTodo = typeof jobView.asyncTodoId === 'string';
        if (queueJob || explicitTodoId !== undefined || hasBoundAsyncTodo) {
          let todoId = explicitTodoId;
          if (todoId === undefined) {
            // Queues and multiple bindings always demand an explicit todoId; only one bound asyncTodoId
            // on a non-queue job is unambiguous enough to fill in automatically.
            if (queueJob || !hasBoundAsyncTodo || boundTodoIds.length !== 1) {
              throw new Error(`任务 ${String(args.jobId)} 绑定了 ${boundTodoIds.length} 个 Todo；请显式传 todoId（不猜选）`);
            }
            todoId = boundTodoIds[0]!;
          }
          const reviewed = compactRow(await invokeGateway('async_todo_review', {
            originSessionId: sessionId, todoId, jobId: args.jobId, reviewStatus: recorded,
            ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}),
            decidedBy: coach,
          }));
          const review = compactRow(reviewed.review);
          return {
            jobId: args.jobId, todoId, reviewStatus: requested,
            ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}),
            recordedAt: typeof review.recordedAt === 'string' ? review.recordedAt : new Date().toISOString(),
            ...(reviewed.acceptance ? { businessAcceptance: reviewed.acceptance } : {}),
            ...(reviewed.awaitingPerson === true ? { awaitingPerson: true, blockedHuman: true,
              ...(typeof reviewed.hint === 'string' ? { hint: reviewed.hint } : {}) } : {}),
          };
        }
        let attemptId = typeof args.attemptId === 'string' ? args.attemptId : undefined;
        let resultRevision = typeof args.resultRevision === 'string' ? args.resultRevision : undefined;
        let resultDigest = typeof args.resultDigest === 'string' ? args.resultDigest : undefined;
        if (!attemptId || !resultRevision || !resultDigest) {
          const result = compactRow(jobView.result);
          attemptId ??= typeof jobView.currentAttemptId === 'string' ? jobView.currentAttemptId : undefined;
          resultRevision ??= typeof jobView.resultRevision === 'string' ? jobView.resultRevision : (typeof result.resultRevision === 'string' ? result.resultRevision : undefined);
          resultDigest ??= typeof jobView.resultDigest === 'string' ? jobView.resultDigest : (typeof result.resultDigest === 'string' ? result.resultDigest : undefined);
        }
        if (!attemptId || !resultRevision || !resultDigest) throw new Error('无法从当前轮次补齐 attemptId/resultRevision/resultDigest，请显式传入');
        const view = compactRow(await invokeGateway('execution_review', {
          originSessionId: sessionId, jobId: args.jobId, attemptId, resultRevision, resultDigest,
          reviewStatus: recorded, ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}),
          decidedBy: coach,
        }));
        const acceptance = compactRow(view.businessAcceptance);
        const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
        const recordedAt = (typeof acceptance.recordedAt === 'string' ? acceptance.recordedAt : undefined)
          ?? (typeof (history.at(-1) as Record<string, unknown> | undefined)?.recordedAt === 'string' ? String((history.at(-1) as Record<string, unknown>).recordedAt) : new Date().toISOString());
        return { jobId: args.jobId, attemptId, reviewStatus: requested, ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}), recordedAt };
      }
      if (action === 'ack') {
        const noticeId = String(args.noticeId);
        if (args.kind === 'execution') return invokeGateway('execution_ack', { originSessionId: sessionId, noticeId });
        if (args.kind === 'remote') return invokeGateway('remote_agent_ack', { originSessionId: sessionId, noticeId });
        const remoteRes = compactRow(await invokeGateway('remote_agent_ack', { originSessionId: sessionId, noticeId }));
        if (remoteRes.acknowledged) return remoteRes;
        return invokeGateway('execution_ack', { originSessionId: sessionId, noticeId });
      }
      throw new Error(`Unknown task action: ${action}`);
    }

    if (name === 'approval') {
      const action = String(args.action);
      if (action === 'list') {
        const response = typeof args.jobId === 'string'
          ? compactRow(await invokeGateway('execution_process_requests', { originSessionId: sessionId, jobId: args.jobId }))
          : compactRow(await invokeGateway('execution_pending_approvals', { originSessionId: sessionId }));
        const candidate = typeof args.jobId === 'string' ? response.requests : response.processRequests;
        const rows = Array.isArray(candidate) ? candidate : [];
        const items = rows.map(raw => {
          const req = compactRow(raw), questions = Array.isArray(req.questions) ? req.questions : [], first = compactRow(questions[0]);
          const opts = Array.isArray(first.options) ? first.options : undefined;
          return {
            requestId: req.requestId, sourceJobId: req.sourceJobId ?? req.jobId, jobId: req.jobId,
            kind: req.kind, status: req.status, escalation: req.escalation === true,
            toolTitle: req.toolTitle ?? '', ...(req.toolDetail ? { toolDetail: req.toolDetail } : {}),
            ...(first.question ? { question: first.question } : {}), ...(opts ? { options: opts } : {}),
            createdAt: req.createdAt, deadlineAt: req.deadlineAt,
            canAnswer: typeof req.canAnswer === 'boolean' ? req.canAnswer : req.status === 'pending',
          };
        });
        return { total: items.length, items };
      }
      if (action === 'answer') {
        const clientRequestId = `coordinator:${randomUUID()}`;
        const result = compactRow(await invokeGateway('execution_process_answer', {
          originSessionId: sessionId, jobId: args.jobId, requestId: args.requestId, clientRequestId,
          outcome: args.outcome, decidedBy: coach,
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.stopTask === true ? { stopTask: true } : {}),
        }));
        const answer = compactRow(result.answer);
        return {
          requestId: result.requestId ?? args.requestId, status: result.status, outcome: answer.outcome ?? args.outcome,
          ...(answer.clientRequestId !== undefined && answer.clientRequestId !== clientRequestId ? { alreadyDecided: true } : {}),
        };
      }
      if (action === 'decide_proposal') {
        return invokeGateway('ticket_proposal_decide', {
          originSessionId: sessionId, jobId: args.jobId, proposalId: args.proposalId, state: args.state,
          decidedBy: coach,
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.expectedAttemptId !== undefined ? { expectedAttemptId: args.expectedAttemptId } : {}),
          ...(args.expectedRound !== undefined ? { expectedRound: args.expectedRound } : {}),
        });
      }
      throw new Error(`Unknown approval action: ${action}`);
    }

    if (name === 'discover') {
      if (args.action === 'role_rules') {
        const explicit = typeof args.projectRoot === 'string' && args.projectRoot.trim() ? args.projectRoot.trim() : undefined;
        let targetRoot: string;
        if (configuredProjectRoot) {
          if (explicit) {
            const explicitAllowed = await assertAllowedRoleProjectPath(explicit, configuredProjectRoot);
            const resolved = (await resolveProjectRootFromCwd(explicitAllowed)) ?? explicitAllowed;
            targetRoot = await assertAllowedRoleProjectPath(resolved, configuredProjectRoot);
          } else {
            targetRoot = (await resolveProjectRootFromCwd(configuredProjectRoot)) ?? configuredProjectRoot;
          }
        } else {
          targetRoot = explicit
            ? ((await resolveProjectRootFromCwd(explicit)) ?? explicit)
            : ((await resolveProjectRootFromCwd(process.cwd())) ?? process.cwd());
        }
        return readRoleRules({
          projectRoot: targetRoot,
          roleId: String(args.roleId),
          phase: (args.phase as RoleRulesPhase | undefined) ?? 'all',
        });
      }
      const includeDisabled = args.includeDisabled === true;
      const targets = (await listCoordinatorTargets())
        .filter(target => includeDisabled || target.enabled !== false)
        .map(target => {
          const binding = compactRow(target.binding);
          return {
            targetId: target.targetId, targetKind: target.kind ?? 'agent_host', name: target.name ?? target.targetId,
            enabled: target.enabled !== false,
            ...(target.roleId ?? binding.roleId ? { roleId: target.roleId ?? binding.roleId } : {}),
            ...(binding.cwd ? { cwd: binding.cwd } : {}),
            ...(binding.agentPreset ? { agentPreset: binding.agentPreset } : {}),
          };
        });
      const cwd = typeof args.cwd === 'string' ? args.cwd : configuredProjectRoot ?? process.cwd();
      const scanned = await scanProfileAtomicTasks(cwd);
      return { targets, atomicTasks: scanned.atomicTasks, ...(scanned.invalidTasks.length ? { invalidTasks: scanned.invalidTasks } : {}) };
    }

    if (name === 'observe') {
      if (args.action === 'exemplar') {
        const source = { ...compactRow(args.source) };
        if (source.kind === 'dsh_session') {
          if (source.sessionId === undefined) source.sessionId = sessionId;
          if (source.host === undefined && defaultSessionHost) source.host = defaultSessionHost;
        }
        return invokeGateway('exemplar_capture', {
          originSessionId: sessionId, source, annotation: args.annotation,
          ...(args.artifactPaths !== undefined ? { artifactPaths: args.artifactPaths } : {}),
          ...(args.businessLine !== undefined ? { businessLine: args.businessLine } : {}),
          ...(args.targetRoleId !== undefined ? { targetRoleId: args.targetRoleId } : {}),
          ...(args.exemplarId !== undefined ? { exemplarId: args.exemplarId } : {}),
          ...(args.requireTrajectory !== undefined ? { requireTrajectory: args.requireTrajectory } : {}),
          ...(args.trajectoryView !== undefined ? { trajectoryView: args.trajectoryView } : {}),
        });
      }
      const view = String(args.view);
      const targetSession = typeof args.sessionId === 'string' ? args.sessionId : sessionId;
      const format = args.format === 'markdown' ? 'markdown' : 'json';
      const build = (path: string, query: Record<string, string | number | boolean | undefined> = {}) => {
        const url = new URL(path, gatewayOrigin);
        for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
        return url;
      };
      const headers: Record<string, string> = workbenchToken ? { Authorization: `Bearer ${workbenchToken}` } : {};
      let url: URL;
      if (view === 'trace') {
        url = typeof args.traceId === 'string'
          ? build(`/workbench/telemetry/traces/${encodeURIComponent(args.traceId)}`)
          : build('/workbench/telemetry/traces', { ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) });
      } else if (view === 'timeline') {
        if (format === 'markdown') throw new Error('timeline 视图只返回 JSON，不支持 markdown');
        url = build(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/timeline`);
      } else if (view === 'handoff') {
        url = build(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/handoff`, {
          ...(typeof args.recentTurns === 'number' ? { recentTurns: args.recentTurns } : {}),
          ...(typeof args.recentJobs === 'number' ? { recentJobs: args.recentJobs } : {}),
          ...(format === 'markdown' ? { format: 'markdown' } : {}),
        });
      } else {
        url = build(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/distill-evidence`, {
          ...(typeof args.includeTrajectory === 'boolean' ? { includeTrajectory: args.includeTrajectory ? '1' : '0' } : {}),
          ...(args.trajectoryView !== undefined ? { trajectoryView: String(args.trajectoryView) } : {}),
          ...(format === 'markdown' ? { format: 'markdown' } : {}),
        });
      }
      const response = await fetchFn(url.href, { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(timeoutMs) });
      const text = await response.text();
      if (!response.ok) {
        let message = `工作台返回 ${response.status}`;
        try {
          const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
          if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message;
          else if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error;
        } catch { /* keep status line */ }
        throw new Error(message);
      }
      if (format === 'markdown') return text;
      return text ? JSON.parse(text) as Record<string, unknown> : {};
    }

    throw new Error(`Unknown coordinator tool: ${name}`);
  }

  const layerBSet = new Set(COORDINATOR_LAYER_B_TOOL_NAMES);
  const pmSet = new Set<string>(PM_PROFILE_TOOL_NAMES);

  async function invokePm(name: string, rawArgs: unknown): Promise<unknown> {
    const sessionId = requireAuthenticatedSession();
    const validated = validatePmProfileArguments(name, rawArgs);
    if (!validated.ok) throw new Error(validated.error);
    return invokeGateway(name === 'issue' ? 'pm_issue' : 'pm_pr', {
      ...validated.value,
      originSessionId: sessionId,
    });
  }

  async function invokeTool(name: string, args: unknown): Promise<McpToolCallResult> {
    try {
      const data = pmSet.has(name)
        ? await invokePm(name, args)
        : layerBSet.has(name)
          ? await invokeLayerB(name, args)
          : await invokeLayerA(name, args);
      if (typeof data === 'string') return { content: [{ type: 'text', text: data }] };
      const structured = data && typeof data === 'object' && !Array.isArray(data)
        ? data as Record<string, unknown>
        : { result: data };
      return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: structured };
    } catch (error) {
      if (error instanceof CoordinatorInvokeUnknown) {
        return { content: [{ type: 'text', text: JSON.stringify(error.outcome) }], structuredContent: error.outcome };
      }
      const message = formatError(error);
      const code = (error as { code?: unknown } | null)?.code;
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: { error: message, ...(typeof code === 'string' ? { code } : {}) },
        isError: true,
      };
    }
  }

  async function handleJsonRpc(message: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const { id: reqId, method, params } = message;
    if (reqId === undefined) return undefined;
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: A2A_APPROVAL_MCP_SERVER_NAME, version },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id: reqId, result: {} };
    if (method === 'tools/list') {
      const tools = (await coordinatorIsPm())
        ? COORDINATOR_PROFILE_TOOLS
        : COORDINATOR_PROFILE_TOOLS.filter(tool => !layerBSet.has(tool.name));
      return { jsonrpc: '2.0', id: reqId, result: { tools } };
    }
    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!COORDINATOR_PROFILE_TOOLS.some(tool => tool.name === toolName)) {
        return { jsonrpc: '2.0', id: reqId, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      const result = await invokeTool(toolName, params?.arguments);
      return { jsonrpc: '2.0', id: reqId, result };
    }
    return { jsonrpc: '2.0', id: reqId, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } };
  }

  return { tools: COORDINATOR_PROFILE_TOOLS, invokeTool, handleJsonRpc };
}

/** Runs the unified A2A Coordinator MCP server on stdio (newline-delimited JSON-RPC 2.0). Never writes logs to stdout. */
export async function runA2AApprovalMcpStdio(
  options: A2AApprovalMcpOptions = {},
  io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<void> {
  const handler = createA2AApprovalMcpHandler(options);
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const write = (response: JsonRpcResponse) => {
    output.write(`${JSON.stringify(response)}\n`);
  };
  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();
  await new Promise<void>(resolve => {
    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message: JsonRpcRequest;
      try { message = JSON.parse(trimmed) as JsonRpcRequest; }
      catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const task = handler.handleJsonRpc(message)
        .then(reply => { if (reply) write(reply); })
        .catch(error => {
          if (message.id !== undefined) {
            write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: formatError(error) } });
          }
        })
        .finally(() => { inFlight.delete(task); });
      inFlight.add(task);
    });
    rl.once('close', () => {
      void Promise.allSettled([...inFlight]).then(() => resolve());
    });
  });
}
