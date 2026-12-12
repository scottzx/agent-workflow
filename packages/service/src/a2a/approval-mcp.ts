/**
 * Lightweight MCP server (stdio, newline-delimited JSON-RPC 2.0) for A2A task dispatch, approvals
 * and task tickets. Proxies to a running local a2a-gateway (/invoke) and exposes a compact,
 * first-class MCP tool surface so agents (via DreamMate MCP or standalone stdio MCP clients) can
 * dispatch tasks, bind sessions, inspect pending approvals, answer process requests, settle ticket
 * proposals and submit coach-level reviews without calling raw HTTP ports or search/inspect loops.
 *
 * Security boundary: all write operations through this MCP server are unconditionally stamped as
 * `kind: "coach"` and never impersonate `kind: "person"` or bypass PAGE_ONLY_ROUTES.
 */
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { processRequestAnswerSchema } from '../execution/process-request.js';
import { deliveryModeSchema } from './job-directory.js';
import { notifySubscriptionInputSchema, notifyTargetSchema, subscriptionEventSchema, subscriptionModeSchema, subscriptionRoleSchema } from './notifications.js';
import { sessionLifecycleSchema } from './session-lifecycle.js';
import { telemetryTraceIdSchema } from '../execution/topology-telemetry.js';
import { buildSessionHandoffPacket, emptySessionHandoffFacts, formatSessionHandoffMarkdown } from '../execution/session-handoff.js';
import { assertAllowedRoleProjectPath, readRoleRules, resolveProjectRootFromCwd, type RoleRulesPhase } from '../roles/role-rules.js';

export const A2A_APPROVAL_MCP_SERVER_NAME = 'a2a-approval';
export const A2A_APPROVAL_MCP_SERVICE_ID = 'mcp-a2a-approval';
export const DEFAULT_A2A_GATEWAY_URL = 'http://127.0.0.1:36814';
export const DEFAULT_COACH_AGENT = 'dreammate-mcp';

const id = z.string().trim().min(1).max(512);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const promptText = z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim()), 'prompt must contain text');
const coachOverrides = {
  coachAgent: id.optional(),
  coachSessionId: id.optional(),
};

const emptyArgsSchema = z.object({}).strict();

const sessionBindArgsSchema = z.object({
  originSessionId: id.optional(),
  host: id.optional(),
  sessionId: id.optional(),
}).strict();

const sessionBindingGetArgsSchema = z.object({
  originSessionId: id.optional(),
}).strict();

/** Sender identity is never a caller argument: the MCP process's bound session owns it. */
const sessionDeliveryModeSchema = z.enum(['queue', 'steer']);
/**
 * The unified conversation entry (PR-T6). `toSessionId` names a new target; `replyToMessageId`
 * instead replies on an existing thread and derives the target from that message. Exactly one is
 * required, and the handler routes to `session_message_send` / `session_message_reply` accordingly —
 * both gateway methods are unchanged, so older callers keep working.
 */
const sessionMessageSendArgsSchema = z.object({
  toSessionId: id.optional(),
  replyToMessageId: id.optional(),
  text: promptText,
  toHost: id.optional(),
  mode: sessionDeliveryModeSchema.optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  messageId: id.optional(),
  expectsReply: z.boolean().optional(),
  /** PR-T1 causal tag, only meaningful when starting a new message (the reply path derives its thread). */
  traceId: telemetryTraceIdSchema.optional(),
}).strict();
const sessionMessageReplyArgsSchema = z.object({
  replyToMessageId: id,
  text: promptText,
  mode: sessionDeliveryModeSchema.optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  messageId: id.optional(),
  expectsReply: z.boolean().optional(),
}).strict();
const sessionMessageInboxArgsSchema = z.object({
  direction: z.enum(['all', 'sent', 'received']).optional(),
  pendingOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();

const taskDispatchArgsSchema = z.object({
  originSessionId: id.optional(),
  /** PR-T6: when present, this is a continue/rework of an existing job, not a new dispatch. */
  jobId: id.optional(),
  targetId: id.optional(),
  remote: id.optional(),
  cwd: id.optional(),
  prompt: promptText.optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  agentPreset: id.optional(),
  title: id.optional(),
  /**
   * Two different things share this name in the gateway, so say which one this is. As a top-level
   * argument it is the ROUTING role: it selects `.1agents/roles/<roleId>/routing.json` (and, with
   * `input.routingSlot`, the worker/reviewer slot). It does NOT load role instructions. To actually run
   * a fixed role's prompts, dispatch to that role's registered `targetId` instead.
   */
  roleId: id.optional().describe(
    '路由角色 ID。优先级：input.routingRoleId 高于顶层 roleId；顶层 roleId 只是没有绑定角色时的 agent_host 兜底。'
    + '它仅用于读取 .1agents/roles/<roleId>/routing.json 选路（配合 input.routingSlot("worker"|"reviewer")），'
    + '不会加载该角色的提示词。注意 lifecycle="formal" 时该 roleId 会进入 verifyRoleFormalLifecycle() 校验：'
    + '若 cwd 下存在 .1agents/roles/<roleId>/asset-lifecycle.json，必须通过只读 formal 快照核验才放行，'
    + '否则按目标登记的 development.channel 判定。要按固定角色执行，请派发到该角色登记的 targetId。'),
  provider: id.optional(),
  model: id.optional(),
  lifecycle: sessionLifecycleSchema.optional(),
  notificationTarget: id.optional(),
  deliveryMode: deliveryModeSchema.optional(),
  caseId: id.optional(),
  handoffId: id.optional(),
  purpose: id.optional(),
  resultRevision: id.optional(),
  parentJobRef: z.object({ sourceId: id, jobId: id }).strict().optional(),
  parentAttemptId: id.optional(),
  replacesJobRef: z.object({ sourceId: id, jobId: id }).strict().optional(),
  clientRequestId: id.optional(),
  notifySessions: z.array(notifySubscriptionInputSchema).max(32).optional(),
  ...coachOverrides,
}).strict();

const taskGetArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id.optional(),
  remote: id.optional(),
  taskId: id.optional(),
}).strict();

const taskListArgsSchema = z.object({
  originSessionId: id.optional(),
  targetId: id.optional(),
  executionStatus: id.optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();

const taskContinueArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
  prompt: promptText.optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  clientRequestId: id.optional(),
  deliveryMode: deliveryModeSchema.optional(),
  ...coachOverrides,
}).strict();

const taskCancelArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
  cascade: z.boolean().optional(),
}).strict();

const noticeAckArgsSchema = z.object({
  originSessionId: id.optional(),
  noticeId: id,
  kind: z.enum(['remote', 'execution']).optional(),
}).strict();

const pendingApprovalsArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id.optional(),
  includeResolved: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

const scopedJobArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
}).strict();

const processAnswerArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
  requestId: id,
  outcome: z.enum(['approved', 'rejected', 'accepted', 'cancelled', 'abandoned']),
  note: z.string().trim().min(1).max(2000).optional(),
  stopTask: z.boolean().optional(),
  answers: processRequestAnswerSchema.shape.answers,
  clientRequestId: id.optional(),
  ...coachOverrides,
}).strict();

const ticketProposalArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
  proposalId: id,
  state: z.enum(['accepted', 'rejected', 'done']),
  note: z.string().trim().max(2000).optional(),
  ...coachOverrides,
}).strict();

const subscriptionFilterArgsSchema = z.object({ purpose: id.optional(), targetId: id.optional() }).strict();
const notificationSubscribeArgsSchema = z.object({
  originSessionId: id.optional(),
  scope: z.enum(['job', 'case']),
  jobId: id.optional(),
  caseId: id.optional(),
  target: notifyTargetSchema,
  role: subscriptionRoleSchema,
  events: z.array(subscriptionEventSchema).min(1).max(4).optional(),
  mode: subscriptionModeSchema.optional(),
  filter: subscriptionFilterArgsSchema.optional(),
}).strict();
const notificationUnsubscribeArgsSchema = z.object({
  originSessionId: id.optional(),
  subscriptionId: id,
}).strict();
const notificationListArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id.optional(),
  caseId: id.optional(),
}).strict();

const roleRulesPhaseArg = z.enum(['all', 'implement', 'review', 'gate', 'coach']);
const roleRulesArgsSchema = z.object({
  roleId: id,
  phase: roleRulesPhaseArg.optional(),
  projectRoot: id.optional(),
}).strict();

/**
 * PR-T19: the mid-flight handoff packet. Read-only by construction — the gateway method behind it is a
 * projection over in-memory state plus one bounded journal read, and this schema has no field that could
 * change anything.
 */
const sessionHandoffArgsSchema = z.object({
  originSessionId: id.optional(),
  sessionId: id.optional(),
  recentTurns: z.number().int().min(1).max(10).optional(),
  recentJobs: z.number().int().min(0).max(20).optional(),
  includeWorkspace: z.boolean().optional(),
  format: z.enum(['json', 'markdown']).optional(),
}).strict();

const executionReviewArgsSchema = z.object({
  originSessionId: id.optional(),
  jobId: id,
  attemptId: id,
  resultRevision: id,
  resultDigest: sha256,
  reviewStatus: z.enum(['accepted', 'changes_requested', 'pending']),
  note: z.string().trim().max(4000).optional(),
  ...coachOverrides,
}).strict();

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Step 2 Layer A rooms. These schemas are duplicated (not imported from the plugin) to keep packages independent. */
const ROOM_LAYER_A_TOOLS: readonly McpToolDefinition[] = [
  { name: 'room_create', description: '创建小型多会话群聊（≤16 人，默认 2 秒防抖，agent 连续唤醒上限 8 跳）。创建者自动加入；返回 roomId。',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', description: '可选群名。' },
      members: { type: 'array', description: '可选初始成员（不含创建者），最多 15 项。', maxItems: 15,
        items: { type: 'object', properties: { sessionId: { type: 'string' }, host: { type: 'string' } }, required: ['sessionId', 'host'], additionalProperties: false } },
      maxAutoHops: { type: 'integer', enum: [6, 7, 8], description: '连续 agent 唤醒上限，默认 8。' },
      clientRequestId: { type: 'string', description: '可选幂等键。' },
    }, required: [], additionalProperties: false } },
  { name: 'room_members', description: '查看群成员或增删成员。成员硬上限 16；只有本人或创建者可移除成员。',
    inputSchema: { type: 'object', properties: {
      roomId: { type: 'string', description: '房间 ID（room_create 返回）。' },
      action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'list 只读；add 加成员；remove 移出成员（仅自己或创建者）。' },
      memberSessionId: { type: 'string', description: 'add/remove 的成员会话 ID。' },
      memberHost: { type: 'string', description: 'add 时必填：成员所在宿主。' },
    }, required: ['roomId', 'action'], additionalProperties: false } },
  { name: 'room_post', description: '向群聊发消息。只有 @sessionId 提及的成员被唤醒；发件人绝不回投；同窗多条消息合并为紧凑 Markdown。',
    inputSchema: { type: 'object', properties: {
      roomId: { type: 'string', description: '房间 ID。' }, text: { type: 'string', description: '正文，最多 16 KiB。' },
      messageId: { type: 'string', description: '可选幂等键。' },
    }, required: ['roomId', 'text'], additionalProperties: false } },
  { name: 'room_history', description: '读取群聊最近消息（仅成员可调用）。返回最近 50 条，可分页。',
    inputSchema: { type: 'object', properties: {
      roomId: { type: 'string', description: '房间 ID。' }, limit: { type: 'integer', minimum: 1, maximum: 100, description: '条数，默认 50。' },
      before: { type: 'integer', minimum: 1, description: '只返回 seq 小于此值的消息。' },
    }, required: ['roomId'], additionalProperties: false } },
];

export const A2A_APPROVAL_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'a2a_target_list',
    description: '列出已登记的 A2A 执行目标（固定角色 resident_agent、通用宿主 agent_host、路径智能体及健康状态），不派单。',
    inputSchema: z.toJSONSchema(emptyArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_bind',
    description: '将发起方 originSessionId 绑定到已配置的宿主会话（如 host="dsh-local" 或 "codex-local"），用于自动接收过程审批 steer 提醒与任务完成通知。省略 originSessionId、host 或 sessionId 时回填默认总会话；显式传入的字段按原值执行。',
    inputSchema: z.toJSONSchema(sessionBindArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_identity',
    description: '只读返回审批 MCP 配置的默认总会话：是否已配置、originSessionId、host、sessionId，以及是否会在派单前自动绑定。不返回任何凭据。',
    inputSchema: z.toJSONSchema(emptyArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_binding_get',
    description: '只读查询主会话绑定与投递计数。省略 originSessionId 时使用默认总会话。不返回宿主凭据、hostFingerprint 或消息正文。',
    inputSchema: z.toJSONSchema(sessionBindingGetArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_message_send',
    description: '跨会话对话统一入口：发件方身份由本 MCP 进程已绑定的当前会话自动决定（A2A_DEFAULT_HOST_SESSION_ID，回退 A2A_DEFAULT_ORIGIN_SESSION_ID），不接受调用方传 fromSessionId/fromHost，未配置默认会话身份时直接失败。传 toSessionId 时转发网关 session_message_send（可带 expectsReply 与 traceId，后者进入遥测 DAG 做跨会话因果归因）；传 replyToMessageId 时自动路由到 session_message_reply，由网关校验接收方并解析原发件人、宿主与 threadId，无需再传 toSessionId。messageId 可省略，网关生成 session-msg:<uuid>。',
    inputSchema: z.toJSONSchema(sessionMessageSendArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_message_reply',
    description: '按公开消息 ID 回复（向后兼容别名，已并入 a2a_session_message_send({ replyToMessageId })）：只需 replyToMessageId 和正文，发件方身份由 MCP 默认会话注入；网关校验当前会话确是接收方并自动解析原发件人、宿主与 threadId。不接受 toSessionId/toHost/fromSessionId。',
    inputSchema: z.toJSONSchema(sessionMessageReplyArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_message_inbox',
    description: '查询当前 MCP 会话发出或收到的跨会话消息线程。pendingOnly=true 只返回已投递、expectsReply=true 且尚无已接受回复的线程；回复统计只计 status=accepted 的回复。',
    inputSchema: z.toJSONSchema(sessionMessageInboxArgsSchema) as Record<string, unknown>,
  },
  ...ROOM_LAYER_A_TOOLS,
  {
    name: 'a2a_task_dispatch',
    description: '通过 MCP 发起或继续 A2A 子任务（无需直连 HTTP 端口）：① 传 targetId + (prompt 或 input) 向已登记目标/固定角色提交（execution_submit）；② 传 remote + cwd + prompt 直接向远端宿主派发（remote_agent_spawn）；③ 传 jobId + (prompt 或 input) 对已有任务继续做/打回返工（execution_continue，即原 a2a_task_continue）。自动补齐幂等 clientRequestId 并强制记录 initiatedBy 为 coach。派单后立即返回 taskId/jobId，不阻塞等待完成。',
    inputSchema: z.toJSONSchema(taskDispatchArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_task_get',
    description: '单次查询 A2A 任务当前状态、执行轮次与结果：传 jobId 查询统一账本（execution_get），或传 remote + taskId 查询远端任务（remote_agent_get）。禁止循环轮询。',
    inputSchema: z.toJSONSchema(taskGetArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_task_list',
    description: '按 originSessionId 分页列出该主会话发起的 A2A 任务，可按 targetId 或 executionStatus 过滤。',
    inputSchema: z.toJSONSchema(taskListArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_task_continue',
    description: '对已有 A2A 任务显式继续或返工（向后兼容别名，已并入 a2a_task_dispatch({ jobId })）：新建执行轮次，传 prompt 或 input；自动补齐 clientRequestId 并记录 initiatedBy 为 coach。',
    inputSchema: z.toJSONSchema(taskContinueArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_task_cancel',
    description: '取消并持久关闭指定 A2A 任务；可选 cascade=true 级联取消子任务。',
    inputSchema: z.toJSONSchema(taskCancelArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_notice_ack',
    description: '确认已处理 A2A 任务通知（支持 remote_agent_ack 与 execution_ack；省略 kind 时自动匹配）。',
    inputSchema: z.toJSONSchema(noticeAckArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_pending_approvals',
    description: '列出当前待审批的 A2A 过程请求（工具权限 permission、计划审批 plan、提问 question）以及待裁决的任务单改进提议与活跃任务单。可按 originSessionId 或 jobId 过滤；省略参数返回全部待处理项。',
    inputSchema: z.toJSONSchema(pendingApprovalsArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_process_requests',
    description: '查询指定 A2A 任务上的全部过程请求（含待处理、已回答、已取消、已过期及审批人与理由）。',
    inputSchema: z.toJSONSchema(scopedJobArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_process_answer',
    description: '审批或答复 A2A 子任务的过程请求（permission 用 approved/rejected/cancelled；plan 用 approved/rejected/abandoned；question 用 accepted+answers 或 cancelled）。拒绝有两种模式：① 传 outcome="rejected" 并提供 note="<理由与替代约束>"（不传 stopTask）：只拒绝本次工具调用，并把 note 注入子会话，让子会话据此调整方案继续执行当前任务；② 传 outcome="rejected" 且 stopTask=true：拒绝并立即终止整个子任务（仅在高危或明确要求终止时使用）。自动生成幂等 clientRequestId，强制以教练身份（coach）落盘，不冒充页面人类审批。',
    inputSchema: z.toJSONSchema(processAnswerArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_ticket_get',
    description: '读取指定 A2A 任务的任务单详情（状态、轮次、程序检查/质检意见 items、改进提议 proposals 与历史）。',
    inputSchema: z.toJSONSchema(scopedJobArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_ticket_proposal_decide',
    description: '裁决任务单上的一条改进提议（state: accepted/rejected/done，可选 note），运行结束后也可操作。强制以教练身份（coach）落盘。',
    inputSchema: z.toJSONSchema(ticketProposalArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_execution_review',
    description: '为已完成结果的 A2A 任务记录版本绑定业务验收结论（reviewStatus: accepted/changes_requested/pending），必须绑定 attemptId、resultRevision 与 64 位 SHA256 resultDigest。强制以教练身份（coach）落盘；不替代页面强人工审核关口。省略 originSessionId 时使用默认总会话。',
    inputSchema: z.toJSONSchema(executionReviewArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_notification_subscribe',
    description: '为主归属登记任务级或 case 级只读订阅。省略 originSessionId 时使用默认总会话。省略 events 时按角色使用默认事件；process_request 必须显式列入。默认 mode 为 queue。',
    inputSchema: z.toJSONSchema(notificationSubscribeArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_notification_unsubscribe',
    description: '按 subscriptionId 取消本主归属的一条订阅。省略 originSessionId 时使用默认总会话。',
    inputSchema: z.toJSONSchema(notificationUnsubscribeArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_notification_subscriptions',
    description: '只读列出本主归属的订阅，可按 jobId 或 caseId 过滤。省略 originSessionId 时使用默认总会话。不返回凭据。',
    inputSchema: z.toJSONSchema(notificationListArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_role_rules_get',
    description: '只读热加载项目 `.1agents/roles/<roleId>/`（每次调用直接读盘并返回内容 digest，不访问 a2a-gateway）。phase 省略为 all；implement 不含审查提示词，review 不含实施提示词。若服务通过 --project-root 或 A2A_PROJECT_ROOT 固定了项目根，显式 projectRoot 不得越出该根或其同仓真实 worktree；未固定时从显式 projectRoot 或当前工作目录解析。',
    inputSchema: z.toJSONSchema(roleRulesArgsSchema) as Record<string, unknown>,
  },
  {
    name: 'a2a_session_handoff',
    description: '中途接力交接单（只读聚合）：一次拿到「前任停在哪、还有哪些 A2A 任务在飞、哪些审批等人、工作区哪些 worktree 有未提交改动」，用于接手被配额/中断打断的会话，避免重读整份 transcript。返回 session（含 endState、journalAvailable）、recentTurns（默认 3，上限 10，userText/assistantTail 各截断 400 字并已脱敏）、a2aLedger（activeJobs、pendingApprovals、recentTerminalJobs、pendingInboxMessages）、workspaceLiveState（只跑 git worktree list / status --porcelain）与 takeoverGuidance。严格只读：不写账本、不追加遥测、不 flush、不返回任何凭据或 token。format="markdown" 返回可直接粘进上下文的紧凑文本。已配置 A2A_WORKBENCH_TOKEN 时经网关读全量（含账本）；未配置时本地只读会话日志与工作区，并在 a2aLedger.available=false 中明确说明账本未读取。',
    inputSchema: z.toJSONSchema(sessionHandoffArgsSchema) as Record<string, unknown>,
  },
];


// ================================================================================================
// Layer B coordinator profile: `acp-service mcp --profile=coordinator`.
//
// This is the SAME 11-tool contract the DSH plugin's `coordinator-spec.ts` publishes (the schemas below
// are generated from it verbatim), plus the trimmed Layer A identity/conversation tools, so an external
// main agent (agy2 / Codex / Claude) can open a single stdio MCP and run the whole loop. Nothing here
// accepts a caller-supplied originSessionId: identity comes from the configured default session.
// ================================================================================================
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
  name: string; description: string;
  parameters: Record<string, CoordinatorProfileProperty>;
  required: readonly string[];
}

const COORDINATOR_PROFILE_TOOL_SPECS: readonly CoordinatorProfileToolSpec[] = [
  {"name":"task_dispatch","description":"派发一个新的 A2A 子任务（首次派单前自动幂等绑定当前会话到网关，落账 session_bindings）。省略 targetId 时若恰有 1 个启用的 agent_host 目标则自动选中，0 个或 >1 个则失败并提示先调 target_list。固定角色或固定 cwd 的目标不会收到 cwd/agentPreset。originSessionId 一律由当前会话注入。","parameters":{"prompt":{"type":"string","description":"任务提示词（≤256KiB）。传统派单必填；todo/todos 模式可选，此时作为批次补充上下文（≤4000 字符）随计划一起下发给执行者。","minLength":1,"maxLength":262144},"targetId":{"type":"string","description":"执行目标 ID；省略时自动解析唯一启用的 agent_host。","minLength":1,"maxLength":512},"title":{"type":"string","description":"任务标题；省略取 prompt 前 120 字符单行摘要。","maxLength":512},"cwd":{"type":"string","description":"工作目录；固定角色/固定 cwd 目标不要传。","maxLength":4096},"agentPreset":{"type":"string","description":"ACP agent preset；固定角色目标不要传。","maxLength":512},"sandboxMode":{"type":"string","enum":["read-only"],"description":"只读沙箱（沙箱只能收紧）。"},"isolation":{"type":"string","enum":["worktree"],"description":"声明式隔离写：网关创建临时 git worktree，宿主仅向该树开放 rw。"},"isolationMerge":{"type":"string","enum":["ff-only"],"description":"仅显式指定时允许验收后快进合并；默认返回 worktree + diff 由人/PM 显式 merge。"},"atomicTaskId":{"type":"string","description":"Stage-1 原子任务包 ID（<cwd>/.1agents/tasks/<id>/task.json）。","maxLength":512},"readOnlyPaths":{"type":"array","description":"额外只读宿主路径。","maxItems":64,"items":{"type":"string","description":"绝对或仓库内路径。","minLength":1,"maxLength":4096}},"deliveryMode":{"type":"string","enum":["none","artifacts","workspace_files","workspace_git"],"description":"交付方式。"},"routingRoleId":{"type":"string","description":"路由角色 ID（读取 routing.json 选路，不加载提示词）。","maxLength":512},"routingSlot":{"type":"string","enum":["worker","reviewer"],"description":"路由槽位。"},"peerJobId":{"type":"string","description":"同族约束校验用的对端任务 ID。","minLength":1,"maxLength":512},"replacesJobId":{"type":"string","description":"被本任务替换的任务 ID；自动拼 replacesJobRef。","minLength":1,"maxLength":512},"parentJobId":{"type":"string","description":"父任务 ID；自动拼 parentJobRef。","minLength":1,"maxLength":512},"purpose":{"type":"string","description":"任务用途。","maxLength":512},"clientRequestId":{"type":"string","description":"幂等键；省略自动生成。","maxLength":512},"todo":{"type":"object","description":"一项内联 Todo（横向单步派单）；与 todos 互斥，需显式 todoId。","additionalProperties":false,"properties":{"todoId":{"type":"string","description":"稳定 Todo ID。","maxLength":512},"title":{"type":"string","description":"标题。","maxLength":200},"goal":{"type":"string","description":"目标。","maxLength":4000},"caseId":{"type":"string","description":"可选 Case 分组。","maxLength":512},"dependsOn":{"type":"array","description":"会话层依赖。","maxItems":100,"items":{"type":"string","description":"一个 Todo ID。","maxLength":512}},"waveId":{"type":"string","description":"可选波次 ID。","maxLength":512},"replacesTodoId":{"type":"string","description":"被替代 Todo；落盘保留历史。","maxLength":512},"advancePolicy":{"type":"string","description":"仅横向派单与整单终验；不控制纵向释放。","enum":["coordinator","auto_advance","person"]},"submitMode":{"type":"string","description":"原生交卷模式。","enum":["turn_end","ticket_submit"]},"gates":{"type":"object","description":"与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。","properties":{"script":{"type":"object","description":"确定性脚本门禁。","additionalProperties":false,"properties":{"checks":{"type":"array","description":"检查项 ID。","maxItems":100,"items":{"type":"string","description":"检查项。","maxLength":512}},"maxBounces":{"type":"integer","description":"脚本退回上限。","minimum":0,"maximum":100}}},"checklist":{"type":"object","description":"独立 checker 复审门禁。","additionalProperties":false,"properties":{"checklistRefs":{"type":"array","description":"清单引用。","maxItems":100,"items":{"type":"string","description":"清单引用。","maxLength":4096}},"maxRevisions":{"type":"integer","description":"清单退回上限。","minimum":0,"maximum":100}}},"rubric":{"type":"object","description":"评分门禁。","additionalProperties":false,"properties":{"dimensions":{"type":"array","description":"评分维度。","maxItems":64,"items":{"type":"string","description":"维度名。","maxLength":128}},"enforcement":{"type":"string","description":"observe 或 block。","enum":["observe","block"]},"maxBounces":{"type":"integer","description":"block 模式退回上限。","minimum":0,"maximum":100},"threshold":{"type":"number","description":"0..1 阈值。","minimum":0,"maximum":1}}},"humanGate":{"type":"boolean","description":"是否要求工作台 person 放行；显式 false 与 person 出口互斥。"}},"additionalProperties":false},"acceptance":{"type":"object","description":"本 Todo 的完成定义；逐项结论只写板内 reviews。","additionalProperties":false,"properties":{"criteria":{"type":"array","description":"可核验完成标准。","minItems":1,"maxItems":50,"items":{"type":"string","description":"一条标准。","maxLength":2000}},"requiredArtifacts":{"type":"array","description":"必需产物相对路径。","maxItems":50,"items":{"type":"string","description":"相对路径。","maxLength":1024}},"allowHumanOverride":{"type":"boolean","description":"默认 false 拒绝未通过的 script/checklist takeover；显式 true 仅允许工作台/relay 的 person 凭非空冻结产物、版本绑定与跳过审计接管，coach 或 /invoke 一律 403。"}},"required":["criteria"]},"wakePolicy":{"type":"object","description":"通知聚合与静默轻推策略。","additionalProperties":false,"properties":{"scope":{"type":"string","description":"on_each/on_wave_all/on_failure_only。","enum":["on_each","on_wave_all","on_failure_only"]},"notifyOnTerminal":{"type":"boolean","description":"终态是否附带 Snapshot。"},"nudgeWhenIdle":{"type":"boolean","description":"是否允许 Watchdog 轻推。"},"quietGraceMs":{"type":"integer","description":"静默宽限毫秒。","minimum":30000,"maximum":86400000},"maxNudges":{"type":"integer","description":"本 epoch 轻推上限。","minimum":0,"maximum":10}}},"atomicTaskId":{"type":"string","description":"Stage-1 原子任务包 ID。","maxLength":128},"order":{"type":"integer","description":"排序值。","minimum":0,"maximum":1000000},"delete":{"type":"boolean","description":"软删除；不得删除活动 Job 绑定的 Todo。"}}},"todos":{"type":"array","description":"同一子智能体的有序渐进式待办，2..50 项。","minItems":2,"maxItems":50,"items":{"type":"object","description":"一项动态 Todo；delete=true 时 goal 可不填。","additionalProperties":false,"properties":{"todoId":{"type":"string","description":"稳定 Todo ID。","maxLength":512},"title":{"type":"string","description":"标题。","maxLength":200},"goal":{"type":"string","description":"目标。","maxLength":4000},"caseId":{"type":"string","description":"可选 Case 分组。","maxLength":512},"dependsOn":{"type":"array","description":"会话层依赖。","maxItems":100,"items":{"type":"string","description":"一个 Todo ID。","maxLength":512}},"waveId":{"type":"string","description":"可选波次 ID。","maxLength":512},"replacesTodoId":{"type":"string","description":"被替代 Todo；落盘保留历史。","maxLength":512},"advancePolicy":{"type":"string","description":"仅横向派单与整单终验；不控制纵向释放。","enum":["coordinator","auto_advance","person"]},"submitMode":{"type":"string","description":"原生交卷模式。","enum":["turn_end","ticket_submit"]},"gates":{"type":"object","description":"与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。","properties":{"script":{"type":"object","description":"确定性脚本门禁。","additionalProperties":false,"properties":{"checks":{"type":"array","description":"检查项 ID。","maxItems":100,"items":{"type":"string","description":"检查项。","maxLength":512}},"maxBounces":{"type":"integer","description":"脚本退回上限。","minimum":0,"maximum":100}}},"checklist":{"type":"object","description":"独立 checker 复审门禁。","additionalProperties":false,"properties":{"checklistRefs":{"type":"array","description":"清单引用。","maxItems":100,"items":{"type":"string","description":"清单引用。","maxLength":4096}},"maxRevisions":{"type":"integer","description":"清单退回上限。","minimum":0,"maximum":100}}},"rubric":{"type":"object","description":"评分门禁。","additionalProperties":false,"properties":{"dimensions":{"type":"array","description":"评分维度。","maxItems":64,"items":{"type":"string","description":"维度名。","maxLength":128}},"enforcement":{"type":"string","description":"observe 或 block。","enum":["observe","block"]},"maxBounces":{"type":"integer","description":"block 模式退回上限。","minimum":0,"maximum":100},"threshold":{"type":"number","description":"0..1 阈值。","minimum":0,"maximum":1}}},"humanGate":{"type":"boolean","description":"是否要求工作台 person 放行；显式 false 与 person 出口互斥。"}},"additionalProperties":false},"acceptance":{"type":"object","description":"本 Todo 的完成定义；逐项结论只写板内 reviews。","additionalProperties":false,"properties":{"criteria":{"type":"array","description":"可核验完成标准。","minItems":1,"maxItems":50,"items":{"type":"string","description":"一条标准。","maxLength":2000}},"requiredArtifacts":{"type":"array","description":"必需产物相对路径。","maxItems":50,"items":{"type":"string","description":"相对路径。","maxLength":1024}},"allowHumanOverride":{"type":"boolean","description":"默认 false 拒绝未通过的 script/checklist takeover；显式 true 仅允许工作台/relay 的 person 凭非空冻结产物、版本绑定与跳过审计接管，coach 或 /invoke 一律 403。"}},"required":["criteria"]},"wakePolicy":{"type":"object","description":"通知聚合与静默轻推策略。","additionalProperties":false,"properties":{"scope":{"type":"string","description":"on_each/on_wave_all/on_failure_only。","enum":["on_each","on_wave_all","on_failure_only"]},"notifyOnTerminal":{"type":"boolean","description":"终态是否附带 Snapshot。"},"nudgeWhenIdle":{"type":"boolean","description":"是否允许 Watchdog 轻推。"},"quietGraceMs":{"type":"integer","description":"静默宽限毫秒。","minimum":30000,"maximum":86400000},"maxNudges":{"type":"integer","description":"本 epoch 轻推上限。","minimum":0,"maximum":10}}},"atomicTaskId":{"type":"string","description":"Stage-1 原子任务包 ID。","maxLength":128},"order":{"type":"integer","description":"排序值。","minimum":0,"maximum":1000000},"delete":{"type":"boolean","description":"软删除；不得删除活动 Job 绑定的 Todo。"}}}}},"required":[]},
  {"name":"task_get","description":"查询单个 A2A 任务的紧凑状态（默认不返回大 prompt）：执行状态、当前轮次、traceId、结果摘要与产物、原子任务回执与门禁、待处理请求计数与最新验收。includeAttempts 才带轮次历史，includePrompt 才带首轮提示词。","parameters":{"jobId":{"type":"string","description":"任务 ID。","minLength":1,"maxLength":512},"includeAttempts":{"type":"boolean","description":"是否返回执行轮次历史（默认 false）。"},"includePrompt":{"type":"boolean","description":"是否返回首轮提示词（默认 false，避免大字段）。"}},"required":["jobId"]},
  {"name":"task_list","description":"按来源会话分页列出本会话发起的 A2A 任务，可按 executionStatus/targetId 过滤。返回 total/offset/limit 与紧凑任务行。","parameters":{"executionStatus":{"type":"string","description":"执行状态过滤。","maxLength":64},"targetId":{"type":"string","description":"目标过滤。","maxLength":512},"limit":{"type":"integer","description":"每页条数，1..100，默认 20。","minimum":1,"maximum":100},"offset":{"type":"integer","description":"分页偏移，≥0，默认 0。","minimum":0}},"required":[]},
  {"name":"task_continue","description":"对已有 A2A 任务新建一个执行轮次继续或返工。prompt 必填；自动补齐幂等 clientRequestId 并以 coach 身份落账。","parameters":{"jobId":{"type":"string","description":"任务 ID。","minLength":1,"maxLength":512},"prompt":{"type":"string","description":"本轮提示词。","minLength":1,"maxLength":262144},"deliveryMode":{"type":"string","enum":["none","artifacts","workspace_files","workspace_git"],"description":"交付方式。"},"clientRequestId":{"type":"string","description":"幂等键；省略自动生成。","maxLength":512}},"required":["jobId","prompt"]},
  {"name":"task_cancel","description":"取消并持久关闭指定 A2A 任务；cascade=true 时级联取消子任务。","parameters":{"jobId":{"type":"string","description":"任务 ID。","minLength":1,"maxLength":512},"cascade":{"type":"boolean","description":"是否级联取消子任务。"}},"required":["jobId"]},
  {"name":"task_review","description":"为已完成结果记录版本绑定的业务验收结论。缺省 attemptId/resultRevision/resultDigest 时自动从当前轮次补齐；decidedBy 自动锁定 coach/coordinator。网关只接受 accepted/changes_requested，rejected 以 changes_requested 落账并保留请求值。","parameters":{"jobId":{"type":"string","description":"任务 ID。","minLength":1,"maxLength":512},"reviewStatus":{"type":"string","enum":["accepted","changes_requested","rejected"],"description":"验收结论。"},"note":{"type":"string","description":"验收说明。","maxLength":4000},"attemptId":{"type":"string","description":"轮次 ID；省略自动补齐。","maxLength":512},"resultRevision":{"type":"string","description":"结果版本；省略自动补齐。","maxLength":512},"resultDigest":{"type":"string","description":"64 位 SHA256 结果摘要；省略自动补齐。","maxLength":64},"todoId":{"type":"string","description":"队列任务的逐项验收目标；唯一绑定时自动补齐，多绑定时必填。","maxLength":512}},"required":["jobId","reviewStatus","note"]},
  {"name":"approval_list","description":"列出待审批/待答的 A2A 过程请求。传 jobId 返回该任务整棵委派子树的请求；省略则汇总本会话全会话的待审批项。","parameters":{"jobId":{"type":"string","description":"可选：只看该任务的整棵委派子树。","minLength":1,"maxLength":512}},"required":[]},
  {"name":"approval_answer","description":"审批或答复 A2A 子任务的过程请求（permission/plan/question）。decidedBy 自动锁定 coach/coordinator，clientRequestId 自动生成；question 与提权 403 forbidden 由网关服务端硬守卫。","parameters":{"jobId":{"type":"string","description":"任务 ID。","minLength":1,"maxLength":512},"requestId":{"type":"string","description":"过程请求 ID。","minLength":1,"maxLength":512},"outcome":{"type":"string","enum":["approved","rejected"],"description":"批准或拒绝。"},"note":{"type":"string","description":"决策理由。","maxLength":2000},"stopTask":{"type":"boolean","description":"拒绝并立即终止整个子任务。"}},"required":["jobId","requestId","outcome"]},
  {"name":"target_list","description":"组合执行目标清单与只读原子任务包扫描（<cwd>/.1agents/tasks/*）：返回可用目标与合法任务包摘要，坏包跳过并记录 invalidTasks。","parameters":{"cwd":{"type":"string","description":"扫描目录；省略取当前会话 cwd。","maxLength":4096},"includeDisabled":{"type":"boolean","description":"是否包含已停用目标。"}},"required":[]},
  {"name":"exemplar_capture","description":"收藏一条样板用于双源蒸馏。originSessionId 自动锁定当前会话；source.kind=dsh_session 且省略 sessionId/host 时默认填当前会话与默认宿主。","parameters":{"source":{"type":"object","description":"样板来源。","properties":{"kind":{"type":"string","description":"来源类型。","enum":["job","dsh_session"]},"jobId":{"type":"string","description":"任务来源时的任务 ID。","minLength":1,"maxLength":512},"sessionId":{"type":"string","description":"DSH 会话 ID。","maxLength":128},"host":{"type":"string","description":"会话所在宿主。","maxLength":128},"cwd":{"type":"string","description":"会话工作目录。","maxLength":4096}},"required":["kind"]},"annotation":{"type":"object","description":"为什么值得蒸馏。","properties":{"whyWorthDistilling":{"type":"string","description":"蒸馏价值说明。","minLength":1,"maxLength":4000},"humanRedlines":{"type":"array","description":"人工红线。","maxItems":32,"items":{"type":"string","description":"红线。","maxLength":1000}}},"required":["whyWorthDistilling"]},"artifactPaths":{"type":"array","description":"样板产物路径。","maxItems":64,"items":{"type":"string","description":"绝对或仓库内路径。","minLength":1,"maxLength":4096}},"businessLine":{"type":"string","description":"业务线标识。","maxLength":128},"targetRoleId":{"type":"string","description":"目标角色 ID。","maxLength":128},"exemplarId":{"type":"string","description":"样板 ID；省略自动生成。","maxLength":128},"requireTrajectory":{"type":"boolean","description":"是否要求轨迹。"},"trajectoryView":{"type":"string","enum":["brief","full"],"description":"轨迹视图。"}},"required":["source","annotation"]},
  {"name":"telemetry_read","description":"只读读取 :36814 的 /workbench/telemetry/*：trace（拓扑）/timeline（轮次时间线）/handoff（交接单）/distill（蒸馏证据）。sessionId 省略取当前会话；format=markdown 仅 handoff/distill 支持。","parameters":{"view":{"type":"string","enum":["trace","timeline","handoff","distill"],"description":"视图。"},"traceId":{"type":"string","description":"trace 视图的 traceId；省略则列出近期 trace。","maxLength":512},"sessionId":{"type":"string","description":"会话 ID；省略取当前会话。","maxLength":128},"format":{"type":"string","enum":["json","markdown"],"description":"输出格式。"},"limit":{"type":"integer","description":"列表条数上限。","minimum":1,"maximum":200},"recentTurns":{"type":"integer","description":"handoff 近轮次数。","minimum":1,"maximum":10},"recentJobs":{"type":"integer","description":"handoff 近期任务数。","minimum":0,"maximum":20},"includeTrajectory":{"type":"boolean","description":"distill 是否带轨迹。"},"trajectoryView":{"type":"string","enum":["brief","full"],"description":"distill 轨迹视图。"}},"required":["view"]},
  {"name":"todo_list","description":"列出当前主会话的异步 Todo、原生 Job/Step 状态与验收状态；不派单、不唤醒。","parameters":{"lifecycle":{"type":"string","description":"生命周期过滤。","enum":["active","parked_waiting","blocked_human","terminal"]},"caseId":{"type":"string","description":"Case 分组过滤。","maxLength":512},"limit":{"type":"integer","description":"1..100。","minimum":1,"maximum":100},"offset":{"type":"integer","description":"非负偏移。","minimum":0}},"required":[]},
  {"name":"todo_update","description":"在当前会话创建、修改或删除未解锁 Todo；expectedBoardRevision 冲突返回 409。","parameters":{"items":{"type":"array","description":"最多 50 项；delete=true 不要求 goal。","maxItems":50,"items":{"type":"object","description":"一项动态 Todo；delete=true 时 goal 可不填。","additionalProperties":false,"properties":{"todoId":{"type":"string","description":"稳定 Todo ID。","maxLength":512},"title":{"type":"string","description":"标题。","maxLength":200},"goal":{"type":"string","description":"目标。","maxLength":4000},"caseId":{"type":"string","description":"可选 Case 分组。","maxLength":512},"dependsOn":{"type":"array","description":"会话层依赖。","maxItems":100,"items":{"type":"string","description":"一个 Todo ID。","maxLength":512}},"waveId":{"type":"string","description":"可选波次 ID。","maxLength":512},"replacesTodoId":{"type":"string","description":"被替代 Todo；落盘保留历史。","maxLength":512},"advancePolicy":{"type":"string","description":"仅横向派单与整单终验；不控制纵向释放。","enum":["coordinator","auto_advance","person"]},"submitMode":{"type":"string","description":"原生交卷模式。","enum":["turn_end","ticket_submit"]},"gates":{"type":"object","description":"与 StepGatesConfig 同构的原生门禁；humanGate 省略时按 advancePolicy 推导。","properties":{"script":{"type":"object","description":"确定性脚本门禁。","additionalProperties":false,"properties":{"checks":{"type":"array","description":"检查项 ID。","maxItems":100,"items":{"type":"string","description":"检查项。","maxLength":512}},"maxBounces":{"type":"integer","description":"脚本退回上限。","minimum":0,"maximum":100}}},"checklist":{"type":"object","description":"独立 checker 复审门禁。","additionalProperties":false,"properties":{"checklistRefs":{"type":"array","description":"清单引用。","maxItems":100,"items":{"type":"string","description":"清单引用。","maxLength":4096}},"maxRevisions":{"type":"integer","description":"清单退回上限。","minimum":0,"maximum":100}}},"rubric":{"type":"object","description":"评分门禁。","additionalProperties":false,"properties":{"dimensions":{"type":"array","description":"评分维度。","maxItems":64,"items":{"type":"string","description":"维度名。","maxLength":128}},"enforcement":{"type":"string","description":"observe 或 block。","enum":["observe","block"]},"maxBounces":{"type":"integer","description":"block 模式退回上限。","minimum":0,"maximum":100},"threshold":{"type":"number","description":"0..1 阈值。","minimum":0,"maximum":1}}},"humanGate":{"type":"boolean","description":"是否要求工作台 person 放行；显式 false 与 person 出口互斥。"}},"additionalProperties":false},"acceptance":{"type":"object","description":"本 Todo 的完成定义；逐项结论只写板内 reviews。","additionalProperties":false,"properties":{"criteria":{"type":"array","description":"可核验完成标准。","minItems":1,"maxItems":50,"items":{"type":"string","description":"一条标准。","maxLength":2000}},"requiredArtifacts":{"type":"array","description":"必需产物相对路径。","maxItems":50,"items":{"type":"string","description":"相对路径。","maxLength":1024}},"allowHumanOverride":{"type":"boolean","description":"默认 false 拒绝未通过的 script/checklist takeover；显式 true 仅允许工作台/relay 的 person 凭非空冻结产物、版本绑定与跳过审计接管，coach 或 /invoke 一律 403。"}},"required":["criteria"]},"wakePolicy":{"type":"object","description":"通知聚合与静默轻推策略。","additionalProperties":false,"properties":{"scope":{"type":"string","description":"on_each/on_wave_all/on_failure_only。","enum":["on_each","on_wave_all","on_failure_only"]},"notifyOnTerminal":{"type":"boolean","description":"终态是否附带 Snapshot。"},"nudgeWhenIdle":{"type":"boolean","description":"是否允许 Watchdog 轻推。"},"quietGraceMs":{"type":"integer","description":"静默宽限毫秒。","minimum":30000,"maximum":86400000},"maxNudges":{"type":"integer","description":"本 epoch 轻推上限。","minimum":0,"maximum":10}}},"atomicTaskId":{"type":"string","description":"Stage-1 原子任务包 ID。","maxLength":128},"order":{"type":"integer","description":"排序值。","minimum":0,"maximum":1000000},"delete":{"type":"boolean","description":"软删除；不得删除活动 Job 绑定的 Todo。"}}}},"expectedBoardRevision":{"type":"integer","description":"乐观锁版本。","minimum":0},"clientRequestId":{"type":"string","description":"幂等键。","maxLength":512}},"required":["items"]},
];

/** The trimmed Layer A surface exposed alongside the 11 Layer B tools. */
const COORDINATOR_LAYER_A_TOOLS: readonly McpToolDefinition[] = [
  { name: 'session_identity', description: '只读返回当前 ACP 会话身份：sessionId、默认宿主 defaultHost、以及网关 origin。不返回任何凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'session_bind', description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。originSessionId 与 sessionId 都由本会话自动锁定，不接受调用方传。host 省略时用默认宿主。',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } }, required: [], additionalProperties: false } },
  { name: 'conversation_send', description: '跨对话统一入口：传 toSessionId 发送新消息，或传 replyToMessageId 回复。发件方身份由当前会话自动锁定。',
    inputSchema: { type: 'object', properties: {
      toSessionId: { type: 'string', description: '接收消息的会话 ID。' }, replyToMessageId: { type: 'string', description: '要回复的留言 ID。' },
      text: { type: 'string', description: '正文。' }, toHost: { type: 'string', description: '目标宿主。' }, summary: { type: 'string', description: '摘要。' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' }, messageId: { type: 'string', description: '幂等键。' },
      expectsReply: { type: 'boolean', description: '是否希望回复。' }, traceId: { type: 'string', description: '因果 traceId（仅新消息）。' },
    }, required: ['text'], additionalProperties: false } },
  { name: 'conversation_reply', description: '回复跨会话留言（conversation_send({replyToMessageId}) 的兼容别名）。',
    inputSchema: { type: 'object', properties: {
      replyToMessageId: { type: 'string', description: '要回复的留言 ID。' }, text: { type: 'string', description: '回复正文。' },
      messageId: { type: 'string', description: '幂等键。' }, mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue 或 steer。' },
      summary: { type: 'string', description: '摘要。' }, expectsReply: { type: 'boolean', description: '是否希望继续回复。' },
    }, required: ['replyToMessageId', 'text'], additionalProperties: false } },
  { name: 'conversation_inbox', description: '读取当前会话的跨会话收件箱，可按方向、待处理状态与分页筛选。',
    inputSchema: { type: 'object', properties: {
      direction: { type: 'string', enum: ['all', 'sent', 'received'], description: '方向。' }, pendingOnly: { type: 'boolean', description: '仅待处理。' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '条数。' }, offset: { type: 'integer', minimum: 0, description: '偏移。' },
    }, required: [], additionalProperties: false } },
  { name: 'role_rules_get', description: '只读读取项目 .1agents/roles/<roleId>/ 的当前角色规则。',
    inputSchema: { type: 'object', properties: {
      roleId: { type: 'string', description: '角色 ID。' }, phase: { type: 'string', enum: ['all', 'implement', 'review', 'gate', 'coach'], description: '阶段。' },
      projectRoot: { type: 'string', description: '项目根（可选）。' },
    }, required: ['roleId'], additionalProperties: false } },
  ...ROOM_LAYER_A_TOOLS,
];

export const COORDINATOR_PROFILE_TOOL_NAMES: readonly string[] = [
  ...COORDINATOR_LAYER_A_TOOLS.map(tool => tool.name), ...COORDINATOR_PROFILE_TOOL_SPECS.map(tool => tool.name),
];

/** The `tools/list` catalogue for `--profile=coordinator`: 10 Layer A + 13 Layer B. */
export const COORDINATOR_PROFILE_TOOLS: readonly McpToolDefinition[] = [
  ...COORDINATOR_LAYER_A_TOOLS,
  ...COORDINATOR_PROFILE_TOOL_SPECS.map(spec => ({ name: spec.name, description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: [...spec.required], additionalProperties: false } as Record<string, unknown> })),
];

export function isCoordinatorProfileTool(name: string): boolean { return COORDINATOR_PROFILE_TOOL_NAMES.includes(name); }

export function validateCoordinatorProfileArguments(name: string, args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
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
    if (raw === undefined || raw === null) { if (spec.required.includes(key)) return { ok: false, error: `${key} is required` }; continue; }
    const normalized = validateProfileProperty(property, raw, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }
  return profileContextualValidation(name, value) ?? { ok: true, value };
}

/**
 * The CONDITIONAL rules a flat schema cannot express, mirrored BYTE-FOR-BYTE with the DSH plugin's
 * `coordinator-spec.ts::contextualValidation()` so all three surfaces answer the same call identically:
 * `task_dispatch` needs `prompt` without a Todo plan, needs each item's `goal` with one, refuses
 * `prompt` alongside `todo`/`todos`, and refuses both forms at once; `todo_update` needs `goal` on every
 * non-delete item and accepts only `{todoId, delete:true}` for a delete.
 */
function profileContextualValidation(name: string, value: Record<string, unknown>):
{ ok: true; value: Record<string, unknown> } | { ok: false; error: string } | undefined {
  if (name === 'task_dispatch') {
    if (value.isolationMerge !== undefined && value.isolation === undefined) return { ok: false, error: 'isolationMerge requires isolation="worktree"' };
    const todo = value.todo as Record<string, unknown> | undefined;
    const todos = value.todos as Record<string, unknown>[] | undefined;
    if (todo !== undefined && todos !== undefined) return { ok: false, error: 'pass either todo or todos, not both' };
    if (todo === undefined && todos === undefined) {
      return value.prompt === undefined ? { ok: false, error: 'prompt is required' } : undefined;
    }
    // §6.2: with a Todo plan `prompt` is OPTIONAL batch context, never the instruction.
    if (todo !== undefined && todo.goal === undefined) return { ok: false, error: 'todo.goal is required' };
    if (todos !== undefined) {
      const missing = todos.map((item, index) => (item.goal === undefined ? index : -1)).filter(index => index >= 0);
      if (missing.length) return { ok: false, error: `todos[${missing.join(',')}].goal is required` };
    }
    return undefined;
  }
  if (name === 'todo_update') {
    const items = value.items as Record<string, unknown>[];
    for (const [index, item] of items.entries()) {
      if (item.delete === true) {
        const extra = Object.keys(item).filter(key => key !== 'todoId' && key !== 'delete');
        if (item.todoId === undefined) return { ok: false, error: `items[${index}].todoId is required for delete` };
        if (extra.length) return { ok: false, error: `items[${index}]: a delete item accepts only todoId and delete (got ${extra.join(', ')})` };
        continue;
      }
      if (item.goal === undefined) return { ok: false, error: `items[${index}].goal is required` };
    }
    return undefined;
  }
  return undefined;
}

function validateProfileProperty(property: CoordinatorProfileProperty, raw: unknown, path: string): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (property.type === 'object') {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>, allowed = property.properties ?? {};
    const open = property.additionalProperties ?? !property.properties;
    const extra = open ? [] : Object.keys(record).filter(key => !(key in allowed));
    if (extra.length) return fail(`unexpected argument: ${extra.join(', ')}`);
    const value: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(allowed)) {
      const item = record[key];
      if (item === undefined || item === null) { if (property.required?.includes(key)) return fail(`${key} is required`); continue; }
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
    // Same bounds contract as `integer`: `rubric.threshold` (0..1) rejects 1.5 / -0.1 here, because the
    // DSH parameter tree deliberately carries no JSON-Schema bounds.
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (typeof raw !== 'boolean') return fail('must be a boolean');
  return { value: raw };
}

export interface A2AApprovalMcpOptions {
  /** Base URL of the local a2a-gateway HTTP server (default: http://127.0.0.1:36814). */
  gatewayUrl?: string;
  /**
   * Which tool surface to expose. `full` (default) is the historical a2a_* approval/ticket server;
   * `coordinator` exposes the trimmed Layer A identity tools plus the 11 Layer B coordinator tools so
   * an external main agent connects with one stdio MCP. Env: A2A_MCP_PROFILE.
   */
  profile?: 'full' | 'coordinator';
  /** Default coach agent name stamped into decidedBy/by/initiatedBy when caller omits coachAgent. */
  coachAgent?: string;
  /** Default coach session ID stamped into decidedBy/by/initiatedBy when caller omits coachSessionId. */
  coachSessionId?: string;
  /** Default owner session used when a tool omits originSessionId. Env: A2A_DEFAULT_ORIGIN_SESSION_ID. */
  defaultOriginSessionId?: string;
  /** Default session host used when a2a_session_bind omits host, and for automatic bind before dispatch. Env: A2A_DEFAULT_SESSION_HOST. */
  defaultSessionHost?: string;
  /** Default host session id. Env: A2A_DEFAULT_HOST_SESSION_ID. Falls back to defaultOriginSessionId. */
  defaultHostSessionId?: string;
  /** When a dispatch omits originSessionId, bind the default host session first. Default true. Env: A2A_AUTO_BIND_DEFAULT_SESSION. */
  autoBindDefaultSession?: boolean;
  /** Request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Server version advertised in MCP initialize response. */
  version?: string;
  /** Optional fetch implementation for testing. */
  fetch?: typeof globalThis.fetch;
  /**
   * Fixed project root for `a2a_role_rules_get`. Env: A2A_PROJECT_ROOT.
   * When set, an explicit projectRoot must be this directory, a child path, or a worktree of the same repository.
   */
  projectRoot?: string;
  /**
   * Workbench bearer token, used ONLY by the read-only `a2a_session_handoff` tool to reach
   * `GET /workbench/telemetry/sessions/<id>/handoff`. Env: A2A_WORKBENCH_TOKEN.
   *
   * Deliberately separate from every write path: no other tool reads it, it is never logged, never
   * echoed in a result and never forwarded anywhere but that one GET on the configured gateway origin.
   * Unset, the handoff tool still works from the local journal and workspace and reports
   * `a2aLedger.available: false`, so a missing token degrades the packet instead of failing the call.
   */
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

const ORIGIN_REQUIRED = 'originSessionId is required: pass it explicitly or set A2A_DEFAULT_ORIGIN_SESSION_ID';

export function createA2AApprovalMcpHandler(options: A2AApprovalMcpOptions = {}) {
  const gatewayOrigin = normalizeGatewayUrl(options.gatewayUrl);
  const invokeEndpoint = new URL('/invoke', gatewayOrigin).href;
  const defaultCoachAgent = (options.coachAgent ?? process.env.A2A_MCP_COACH_AGENT ?? DEFAULT_COACH_AGENT).trim() || DEFAULT_COACH_AGENT;
  const defaultCoachSessionId = (options.coachSessionId ?? process.env.A2A_MCP_COACH_SESSION_ID ?? '').trim() || undefined;
  const defaultOriginSessionId = (options.defaultOriginSessionId ?? process.env.A2A_DEFAULT_ORIGIN_SESSION_ID ?? '').trim() || undefined;
  const defaultSessionHost = (options.defaultSessionHost ?? process.env.A2A_DEFAULT_SESSION_HOST ?? '').trim() || undefined;
  const defaultHostSessionId = (options.defaultHostSessionId ?? process.env.A2A_DEFAULT_HOST_SESSION_ID ?? '').trim() || defaultOriginSessionId;
  const autoBindDefaultSession = options.autoBindDefaultSession ?? envFlag(process.env.A2A_AUTO_BIND_DEFAULT_SESSION, true);
  const configuredProjectRoot = (options.projectRoot ?? process.env.A2A_PROJECT_ROOT ?? '').trim() || undefined;
  /** Read-only handoff credential. Never logged, never returned, used by exactly one GET. */
  const workbenchToken = (options.workbenchToken ?? process.env.A2A_WORKBENCH_TOKEN ?? '').trim() || undefined;
  const profile = options.profile ?? ((process.env.A2A_MCP_PROFILE ?? '').trim().toLowerCase() === 'coordinator' ? 'coordinator' : 'full');
  const timeoutMs = options.timeoutMs ?? 30_000;
  const version = options.version ?? '1.0.1';
  const fetchFn = options.fetch ?? globalThis.fetch;

  const resolveOrigin = (explicit?: string): { originSessionId: string; usedDefault: boolean } => {
    if (explicit) return { originSessionId: explicit, usedDefault: false };
    if (defaultOriginSessionId) return { originSessionId: defaultOriginSessionId, usedDefault: true };
    throw new Error(ORIGIN_REQUIRED);
  };

  const coachActor = (originSessionId: string, coachAgent?: string, coachSessionId?: string) => ({
    kind: 'coach' as const,
    agent: coachAgent ?? defaultCoachAgent,
    sessionId: coachSessionId ?? defaultCoachSessionId ?? originSessionId,
  });

  async function roleRulesProjectRoot(explicit?: string): Promise<string> {
    if (explicit) {
      if (configuredProjectRoot) await assertAllowedRoleProjectPath(explicit, configuredProjectRoot);
      const resolved = await resolveProjectRootFromCwd(explicit);
      if (!resolved) throw new Error(`projectRoot does not resolve to a project containing .1agents/roles: ${explicit}`);
      if (configuredProjectRoot) await assertAllowedRoleProjectPath(resolved, configuredProjectRoot);
      return resolved;
    }
    const base = configuredProjectRoot ?? process.cwd();
    const resolved = await resolveProjectRootFromCwd(base);
    if (!resolved) throw new Error(`No project containing .1agents/roles was found from ${base}`);
    return resolved;
  }

  async function invokeGateway(method: string, params: Record<string, unknown>): Promise<unknown> {
    const response = await fetchFn(invokeEndpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : {}; }
    catch { parsed = { error: text || `HTTP ${response.status}` }; }
    if (!response.ok) {
      const record = parsed && typeof parsed === 'object' ? parsed as { message?: unknown; error?: unknown } : {};
      const message = typeof record.message === 'string' && record.message.trim()
        ? record.message
        : typeof record.error === 'string' ? record.error : `a2a-gateway HTTP ${response.status}`;
      throw new Error(message);
    }
    return parsed;
  }

  // ---------------------------------------------------------------------------------------------
  // The `--profile=coordinator` executor. Same semantics as the DSH plugin's `coordinator-tools.ts`,
  // talking to the gateway directly. Identity is the configured default session; the caller never
  // supplies originSessionId.
  // ---------------------------------------------------------------------------------------------
  const coordinatorHost = () => defaultSessionHost ?? 'dsh-local';
  const coordinatorCwd = () => configuredProjectRoot ?? process.cwd();
  /** The A2A access scope is the origin session; the coach names the host session that actually acts. */
  const coordinatorCoach = (originSessionId: string) =>
    ({ kind: 'coach' as const, agent: 'coordinator', sessionId: defaultHostSessionId ?? originSessionId });
  const coordinatorBound = new Set<string>();
  const ensureCoordinatorBound = async (sessionId: string): Promise<void> => {
    const key = `${sessionId}\u0000${coordinatorHost()}`;
    if (coordinatorBound.has(key)) return;
    await invokeGateway('session_bind', { originSessionId: sessionId, host: coordinatorHost(), sessionId });
    coordinatorBound.add(key);
  };
  const compactRow = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const singleLine = (value: string) => value.replace(/\s+/g, ' ').trim();
  // Async Todo v1: the SAME compact row the DSH plugin renders, so the three surfaces cannot drift.
  const profileTodoRow = (value: unknown): Record<string, unknown> => {
    const todo = compactRow(value);
    const jobs = Array.isArray(todo.jobs) ? todo.jobs.map(compactRow) : [];
    const reviews = Array.isArray(todo.reviews) ? todo.reviews.map(compactRow) : [];
    const latestReview = reviews[reviews.length - 1];
    return {
      todoId: todo.todoId, title: todo.title ?? '', lifecycle: todo.lifecycle,
      ...(todo.terminalReason !== undefined ? { terminalReason: todo.terminalReason } : {}),
      advancePolicy: todo.advancePolicy, submitMode: todo.submitMode,
      ...(todo.caseId !== undefined ? { caseId: todo.caseId } : {}),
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
      updatedAt: todo.updatedAt,
    };
  };
  const profileBoundTodoIds = (view: Record<string, unknown>): string[] => [...new Set([
    ...(typeof view.asyncTodoId === 'string' ? [view.asyncTodoId] : []),
    ...(Array.isArray(view.steps) ? view.steps.map(step => compactRow(step).asyncTodoId) : []),
  ].filter((todoId): todoId is string => typeof todoId === 'string' && todoId.length > 0))];
  const listCoordinatorTargets = async (): Promise<Array<Record<string, unknown>>> => {
    const result = compactRow(await invokeGateway('execution_target_list', {}));
    return Array.isArray(result.targets) ? result.targets as Array<Record<string, unknown>> : [];
  };
  const resolveCoordinatorSession = (): string => {
    const id = defaultOriginSessionId ?? defaultHostSessionId;
    if (!id) throw new Error('coordinator 工具需要绑定的会话身份：请设置 A2A_DEFAULT_ORIGIN_SESSION_ID 或 A2A_DEFAULT_HOST_SESSION_ID');
    return id;
  };
  const coordinatorIsPm = async (): Promise<boolean> => {
    try {
      const view = await invokeGateway('session_capability_get', { originSessionId: resolveCoordinatorSession() }) as { capabilities?: { pm?: boolean } | null };
      return view.capabilities?.pm === true;
    } catch { return false; }
  };
  const scanCoordinatorAtomicTasks = async (cwd: string) => {
    const atomicTasks: Array<Record<string, unknown>> = [], invalidTasks: Array<{ taskDir: string; error: string }> = [];
    let base: string;
    try {
      // The tasks directory itself must resolve inside the workspace (a symlinked one could otherwise
      // make the scan read an arbitrary host directory).
      const root = await realpath(cwd);
      base = await realpath(join(root, '.1agents', 'tasks'));
      if (!(base === root || base.startsWith(`${root}${sep}`))) return { atomicTasks, invalidTasks };
    } catch { return { atomicTasks, invalidTasks }; }
    let entries; try { entries = await readdir(base, { withFileTypes: true }); } catch { return { atomicTasks, invalidTasks }; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // a symlinked task dir is never followed
      const taskDir = join(base, entry.name);
      try {
        const real = await realpath(taskDir);
        if (!(real === base || real.startsWith(`${base}${sep}`))) throw new Error('task dir escapes .1agents/tasks');
        if (!(await lstat(real)).isDirectory()) throw new Error('task dir is not a directory');
        const spec = JSON.parse(await readFile(join(real, 'task.json'), 'utf8')) as Record<string, unknown>;
        const id = typeof spec.id === 'string' ? spec.id.trim() : '';
        const version = typeof spec.version === 'string' ? spec.version : (typeof spec.version === 'number' ? String(spec.version) : '');
        if (!id) throw new Error('task.json has no id');
        if (!version) throw new Error('task.json has no version');
        const gates = spec.gates && typeof spec.gates === 'object' ? spec.gates as Record<string, unknown> : {};
        const steps = Array.isArray(spec.suggestedNextSteps) ? spec.suggestedNextSteps : (Array.isArray(spec.nextSteps) ? spec.nextSteps : []);
        atomicTasks.push({ id, version, ...(typeof spec.title === 'string' ? { title: spec.title } : {}),
          ...(typeof spec.summary === 'string' ? { summary: spec.summary } : {}), taskDir: real,
          hasScriptGate: Boolean(gates.script), suggestedNextStepCount: steps.length });
      } catch (error) { invalidTasks.push({ taskDir, error: error instanceof Error ? error.message : String(error) }); }
    }
    return { atomicTasks, invalidTasks };
  };
  async function runCoordinatorData(name: string, args: Record<string, unknown>, sessionId: string): Promise<unknown> {
    const coach = coordinatorCoach(sessionId);
    switch (name) {
      case 'task_dispatch': {
        await ensureCoordinatorBound(sessionId);
        if (args.todo !== undefined || args.todos !== undefined) {
          if (typeof args.parentJobId === 'string') {
            throw new Error('parentJobId is not accepted for a Todo dispatch: a todo job cannot be given a parent');
          }
          let targetId = typeof args.targetId === 'string' ? args.targetId : undefined, target: Record<string, unknown> | undefined;
          const targets = await listCoordinatorTargets();
          if (targetId) target = targets.find(item => item.targetId === targetId);
          else {
            const hosts = targets.filter(item => item.kind === 'agent_host' && item.enabled !== false);
            if (hosts.length !== 1) throw new Error(`无法自动选择执行目标：当前有 ${hosts.length} 个启用的 agent_host 目标。请先调用 target_list 并显式传 targetId。`);
            target = hosts[0]; targetId = String(hosts[0].targetId);
          }
          const binding = compactRow(target?.binding);
          const fixedRole = Boolean(target && (target.kind === 'resident_agent' || target.roleId || binding.roleId || binding.loadRole));
          const params: Record<string, unknown> = {
            originSessionId: sessionId, targetId, initiatedBy: coach,
            clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
            ...(args.todo !== undefined ? { todo: args.todo } : { todos: args.todos }),
          };
          if (args.cwd !== undefined && !fixedRole && !binding.cwd) params.cwd = args.cwd;
          if (args.agentPreset !== undefined && !fixedRole) params.agentPreset = args.agentPreset;
          for (const key of ['sandboxMode', 'isolation', 'isolationMerge', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId', 'purpose'] as const) {
            if (args[key] !== undefined) params[key] = args[key];
          }
          // §6.2: an optional batch-level `prompt` is context, forwarded verbatim.
          if (typeof args.prompt === 'string' && args.prompt.trim()) params.prompt = args.prompt.trim();
          if (typeof args.atomicTaskId === 'string' && args.todo !== undefined) params.atomicTaskId = args.atomicTaskId;
          if (typeof args.title === 'string' && args.title.trim()) params.title = args.title.trim();
          if (typeof args.replacesJobId === 'string') params.replacesJobId = args.replacesJobId;
          const view = compactRow(await invokeGateway('async_todo_dispatch', params));
          return { jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? targetId,
            traceId: view.traceId ?? view.jobId, boardRevision: view.boardRevision ?? 0,
          ...(view.isolation ? { isolation: view.isolation } : {}),
            todoBindings: Array.isArray(view.todoBindings) ? view.todoBindings : [],
            ...(view.taskId ? { taskId: view.taskId } : {}), ...(view.sessionId ? { sessionId: view.sessionId } : {}),
            ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
            ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
            ...(args.isolation !== undefined ? { isolationMode: args.isolation } : {}),
            ...(args.isolationMerge !== undefined ? { isolationMergeMode: args.isolationMerge } : {}),
            ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}) };
        }
        const prompt = String(args.prompt);
        let targetId = typeof args.targetId === 'string' ? args.targetId : undefined, target: Record<string, unknown> | undefined;
        const targets = await listCoordinatorTargets();
        if (targetId) target = targets.find(item => item.targetId === targetId);
        else {
          const hosts = targets.filter(item => item.kind === 'agent_host' && item.enabled !== false);
          if (hosts.length !== 1) throw new Error(`无法自动选择执行目标：当前有 ${hosts.length} 个启用的 agent_host 目标。请先调用 target_list 并显式传 targetId。`);
          target = hosts[0]; targetId = String(hosts[0].targetId);
        }
        const binding = compactRow(target?.binding);
        const fixedRole = Boolean(target && (target.kind === 'resident_agent' || target.roleId || binding.roleId || binding.loadRole));
        const input: Record<string, unknown> = { prompt };
        if (args.cwd !== undefined && !fixedRole && !binding.cwd) input.cwd = args.cwd;
        if (args.agentPreset !== undefined && !fixedRole) input.agentPreset = args.agentPreset;
        for (const key of ['sandboxMode', 'isolation', 'isolationMerge', 'atomicTaskId', 'readOnlyPaths', 'deliveryMode', 'routingRoleId', 'routingSlot', 'peerJobId'] as const) {
          if (args[key] !== undefined) input[key] = args[key];
        }
        const params: Record<string, unknown> = { originSessionId: sessionId, targetId, input,
          clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`, initiatedBy: coach,
          title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : singleLine(prompt).slice(0, 120) };
        if (typeof args.purpose === 'string') params.purpose = args.purpose;
        const sourceOf = async (jobId: string) => {
          const view = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId }));
          if (typeof view.sourceId !== 'string') throw new Error(`无法解析任务 ${jobId} 的 sourceId`);
          return view.sourceId;
        };
        if (typeof args.parentJobId === 'string') params.parentJobRef = { sourceId: await sourceOf(args.parentJobId), jobId: args.parentJobId };
        if (typeof args.replacesJobId === 'string') params.replacesJobRef = { sourceId: await sourceOf(args.replacesJobId), jobId: args.replacesJobId };
        const view = compactRow(await invokeGateway('execution_submit', params));
        return { jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, targetId: view.targetId ?? targetId,
          traceId: view.traceId ?? view.jobId, ...(view.taskId ? { taskId: view.taskId } : {}), ...(view.sessionId ? { sessionId: view.sessionId } : {}),
          ...(view.isolation ? { isolation: view.isolation } : {}),
          ...(args.atomicTaskId !== undefined ? { atomicTaskId: args.atomicTaskId } : {}),
          ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
          ...(args.readOnlyPaths !== undefined ? { readOnlyPaths: args.readOnlyPaths } : {}) };
      }
      case 'task_get': {
        const includeAttempts = args.includeAttempts === true, includePrompt = args.includePrompt === true;
        const view = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: args.jobId }));
        const result = compactRow(view.result), acceptance = compactRow(view.businessAcceptance);
        const history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
        const latestAcceptance = Object.keys(acceptance).length ? acceptance : (history.at(-1) as Record<string, unknown> | undefined);
        const metadata = compactRow(view.resultMetadata), attempts = Array.isArray(view.attempts) ? view.attempts : [];
        // Async Todo v1: a bound job answers with its plan too; the lookup is best-effort by design.
        const boundTodoIds = profileBoundTodoIds(view);
        let asyncTodo: Record<string, unknown> | undefined;
        if (boundTodoIds.length) {
          const todos: Array<Record<string, unknown>> = [];
          for (const todoId of boundTodoIds.slice(0, 5)) {
            try { todos.push(profileTodoRow(compactRow(await invokeGateway('async_todo_get', { originSessionId: sessionId, todoId })).item)); }
            catch { /* the job's own facts still answer the call */ }
          }
          asyncTodo = { todoIds: boundTodoIds,
            ...(typeof view.asyncTodoQueueId === 'string' ? { queueId: view.asyncTodoQueueId } : {}),
            ...(todos.length ? { todos } : {}) };
        }
        return { jobId: view.jobId, sourceId: view.sourceId, title: view.title ?? '', targetId: view.targetId,
          executionStatus: view.executionStatus, currentAttemptId: view.currentAttemptId, traceId: view.traceId ?? view.jobId, updatedAt: view.updatedAt,
          resultSummary: view.resultSummary ?? result.resultSummary ?? '',
          resultArtifacts: Array.isArray(result.resultArtifacts) ? result.resultArtifacts : (Array.isArray(view.artifactLinks) ? view.artifactLinks : []),
          ...(view.isolation ? { isolation: view.isolation } : {}),
          ...(view.atomicTaskReceipt ? { atomicTaskReceipt: view.atomicTaskReceipt } : {}),
          ...(view.atomicTaskGate ? { atomicTaskGate: view.atomicTaskGate } : {}),
          ...(Array.isArray(view.suggestedNextSteps) ? { suggestedNextSteps: view.suggestedNextSteps } : {}),
          ...(metadata.validation ? { validation: metadata.validation } : {}),
          pendingProcessRequestCount: typeof view.pendingProcessRequestCount === 'number' ? view.pendingProcessRequestCount : 0,
          ...(view.pendingApprovalId ? { pendingApprovalId: view.pendingApprovalId } : {}),
          ...(view.pendingProcessRequest ? { pendingProcessRequest: view.pendingProcessRequest } : {}),
          ...(latestAcceptance ? { latestAcceptance } : {}), ...(asyncTodo ? { asyncTodo } : {}), ...(view.error ? { error: view.error } : {}),
          ...(includeAttempts ? { attempts: attempts.map(attempt => { const row = compactRow(attempt);
            return { attemptId: row.attemptId, executionStatus: row.executionStatus, submissionStatus: row.submissionStatus, phase: row.phase,
              createdAt: row.createdAt, updatedAt: row.updatedAt, resultSummary: compactRow(row.result).resultSummary,
              resultRevision: row.resultRevision, resultDigest: row.resultDigest, ...(includePrompt ? { input: row.input } : {}) };
          }) } : {}) };
      }
      case 'task_list': {
        const limit = typeof args.limit === 'number' ? args.limit : 20, offset = typeof args.offset === 'number' ? args.offset : 0;
        const listed = compactRow(await invokeGateway('execution_list', { originSessionId: sessionId,
          ...(args.executionStatus !== undefined ? { executionStatus: args.executionStatus } : {}),
          ...(args.targetId !== undefined ? { targetId: args.targetId } : {}), limit, offset }));
        const jobs = Array.isArray(listed.jobs) ? listed.jobs : [];
        const rows = await Promise.all(jobs.map(async raw => {
          const job = compactRow(raw);
          let detail: Record<string, unknown> = {};
          try { detail = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: job.jobId })); } catch { detail = {}; }
          return { jobId: job.jobId, title: job.title ?? '', executionStatus: job.executionStatus, targetId: job.targetId, updatedAt: job.updatedAt,
            pendingProcessRequestCount: typeof detail.pendingProcessRequestCount === 'number' ? detail.pendingProcessRequestCount : 0,
            ...(detail.pendingApprovalId ? { pendingApprovalId: detail.pendingApprovalId } : {}),
            ...(typeof detail.atomicTaskId === 'string' ? { atomicTaskId: detail.atomicTaskId } : {}),
            ...(detail.isolation ? { isolation: detail.isolation } : {}),
            ...(detail.atomicTaskReceipt ? { hasReceipt: true } : {}),
            ...(Array.isArray(detail.suggestedNextSteps) ? { suggestedNextStepCount: detail.suggestedNextSteps.length } : {}) };
        }));
        return { total: typeof listed.total === 'number' ? listed.total : rows.length, offset, limit, jobs: rows };
      }
      case 'task_continue': {
        const view = compactRow(await invokeGateway('execution_continue', { originSessionId: sessionId, jobId: args.jobId, input: { prompt: args.prompt },
          clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`, initiatedBy: coach,
          ...(args.deliveryMode !== undefined ? { deliveryMode: args.deliveryMode } : {}) }));
        return { jobId: view.jobId, attemptId: view.attemptId, executionStatus: view.executionStatus, traceId: view.traceId ?? view.jobId };
      }
      case 'task_cancel': {
        const view = compactRow(await invokeGateway('execution_cancel', { originSessionId: sessionId, jobId: args.jobId,
          ...(args.cascade !== undefined ? { cascade: args.cascade } : {}) }));
        return { jobId: view.jobId ?? args.jobId, executionStatus: view.executionStatus, cancelled: view.executionStatus === 'canceled' };
      }
      case 'task_review': {
        const requested = String(args.reviewStatus), recorded = requested === 'rejected' ? 'changes_requested' : requested;
        const note = typeof args.note === 'string' ? args.note : '';
        const explicitTodoId = typeof args.todoId === 'string' ? args.todoId : undefined;
        // Async Todo v1 (§6.2): a vertical queue is reviewed PER ITEM; the same method serves an explicit
        // `todoId` on a horizontal job (it then records the board-side review too).
        const jobView = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: args.jobId }));
        const boundTodoIds = profileBoundTodoIds(jobView);
        if (typeof jobView.asyncTodoQueueId === 'string' || explicitTodoId !== undefined) {
          let todoId = explicitTodoId;
          if (todoId === undefined) {
            if (boundTodoIds.length !== 1) throw new Error(`任务 ${String(args.jobId)} 绑定了 ${boundTodoIds.length} 个 Todo；请显式传 todoId（不猜选）`);
            todoId = boundTodoIds[0]!;
          }
          const reviewed = compactRow(await invokeGateway('async_todo_review', {
            originSessionId: sessionId, todoId, jobId: args.jobId, reviewStatus: recorded,
            ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}), decidedBy: coach }));
          const review = compactRow(reviewed.review);
          return { jobId: args.jobId, todoId, reviewStatus: requested,
            ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}),
            recordedAt: typeof review.recordedAt === 'string' ? review.recordedAt : new Date().toISOString(),
            ...(reviewed.acceptance ? { businessAcceptance: reviewed.acceptance } : {}),
            ...(reviewed.awaitingPerson === true ? { awaitingPerson: true, blockedHuman: true,
              ...(typeof reviewed.hint === 'string' ? { hint: reviewed.hint } : {}) } : {}) };
        }
        let attemptId = typeof args.attemptId === 'string' ? args.attemptId : undefined;
        let resultRevision = typeof args.resultRevision === 'string' ? args.resultRevision : undefined;
        let resultDigest = typeof args.resultDigest === 'string' ? args.resultDigest : undefined;
        if (!attemptId || !resultRevision || !resultDigest) {
          const view = compactRow(await invokeGateway('execution_get', { originSessionId: sessionId, jobId: args.jobId }));
          const result = compactRow(view.result);
          attemptId ??= typeof view.currentAttemptId === 'string' ? view.currentAttemptId : undefined;
          resultRevision ??= typeof view.resultRevision === 'string' ? view.resultRevision : (typeof result.resultRevision === 'string' ? result.resultRevision : undefined);
          resultDigest ??= typeof view.resultDigest === 'string' ? view.resultDigest : (typeof result.resultDigest === 'string' ? result.resultDigest : undefined);
        }
        if (!attemptId || !resultRevision || !resultDigest) throw new Error('无法从当前轮次补齐 attemptId/resultRevision/resultDigest，请显式传入');
        const view = compactRow(await invokeGateway('execution_review', { originSessionId: sessionId, jobId: args.jobId, attemptId, resultRevision, resultDigest,
          reviewStatus: recorded, ...(note ? { note: requested === 'rejected' ? `[rejected] ${note}` : note } : {}), decidedBy: coach }));
        const acceptance = compactRow(view.businessAcceptance), history = Array.isArray(view.acceptanceHistory) ? view.acceptanceHistory : [];
        const last = history.at(-1) as Record<string, unknown> | undefined;
        const recordedAt = (typeof acceptance.recordedAt === 'string' ? acceptance.recordedAt : undefined)
          ?? (typeof last?.recordedAt === 'string' ? String(last.recordedAt) : new Date().toISOString());
        return { jobId: args.jobId, attemptId, reviewStatus: requested, ...(recorded !== requested ? { recordedReviewStatus: recorded } : {}), recordedAt };
      }
      case 'approval_list': {
        const response = typeof args.jobId === 'string'
          ? compactRow(await invokeGateway('execution_process_requests', { originSessionId: sessionId, jobId: args.jobId }))
          : compactRow(await invokeGateway('execution_pending_approvals', { originSessionId: sessionId }));
        const candidate = typeof args.jobId === 'string' ? response.requests : response.processRequests;
        const rows = Array.isArray(candidate) ? candidate as Array<Record<string, unknown>> : [];
        const items = rows.map(row => { const request = compactRow(row); const questions = Array.isArray(request.questions) ? request.questions : [];
          const first = compactRow(questions[0]); const options = Array.isArray(first.options) ? first.options : undefined;
          return { requestId: request.requestId, sourceJobId: request.sourceJobId ?? request.jobId, jobId: request.jobId, kind: request.kind, status: request.status,
            escalation: request.escalation === true, toolTitle: request.toolTitle ?? '', ...(request.toolDetail ? { toolDetail: request.toolDetail } : {}),
            ...(first.question ? { question: first.question } : {}), ...(options ? { options } : {}), createdAt: request.createdAt, deadlineAt: request.deadlineAt,
            canAnswer: typeof request.canAnswer === 'boolean' ? request.canAnswer : request.status === 'pending' };
        });
        return { total: items.length, items };
      }
      case 'approval_answer': {
        const clientRequestId = `coordinator:${randomUUID()}`;
        const result = compactRow(await invokeGateway('execution_process_answer', { originSessionId: sessionId, jobId: args.jobId, requestId: args.requestId,
          clientRequestId, outcome: args.outcome, decidedBy: coach, ...(args.note !== undefined ? { note: args.note } : {}), ...(args.stopTask === true ? { stopTask: true } : {}) }));
        const answer = compactRow(result.answer);
        return { requestId: result.requestId ?? args.requestId, status: result.status, outcome: answer.outcome ?? args.outcome,
          ...(answer.clientRequestId !== undefined && answer.clientRequestId !== clientRequestId ? { alreadyDecided: true } : {}) };
      }
      case 'target_list': {
        const includeDisabled = args.includeDisabled === true;
        const targets = (await listCoordinatorTargets()).filter(target => includeDisabled || target.enabled !== false).map(target => {
          const binding = compactRow(target.binding);
          return { targetId: target.targetId, targetKind: target.kind ?? 'agent_host', name: target.name ?? target.targetId,
            enabled: target.enabled !== false, ...(target.roleId ?? binding.roleId ? { roleId: target.roleId ?? binding.roleId } : {}),
            ...(binding.cwd ? { cwd: binding.cwd } : {}), ...(binding.agentPreset ? { agentPreset: binding.agentPreset } : {}) };
        });
        const cwd = typeof args.cwd === 'string' ? args.cwd : coordinatorCwd();
        const scanned = await scanCoordinatorAtomicTasks(cwd);
        return { targets, atomicTasks: scanned.atomicTasks, ...(scanned.invalidTasks.length ? { invalidTasks: scanned.invalidTasks } : {}) };
      }
      case 'exemplar_capture': {
        const source = { ...(args.source as Record<string, unknown>) };
        if (source.kind === 'dsh_session') { if (source.sessionId === undefined) source.sessionId = sessionId; if (source.host === undefined) source.host = coordinatorHost(); }
        return compactRow(await invokeGateway('exemplar_capture', { originSessionId: sessionId, source, annotation: args.annotation,
          ...(args.artifactPaths !== undefined ? { artifactPaths: args.artifactPaths } : {}), ...(args.businessLine !== undefined ? { businessLine: args.businessLine } : {}),
          ...(args.targetRoleId !== undefined ? { targetRoleId: args.targetRoleId } : {}), ...(args.exemplarId !== undefined ? { exemplarId: args.exemplarId } : {}),
          ...(args.requireTrajectory !== undefined ? { requireTrajectory: args.requireTrajectory } : {}), ...(args.trajectoryView !== undefined ? { trajectoryView: args.trajectoryView } : {}) }));
      }
      case 'todo_list': {
        const listed = compactRow(await invokeGateway('async_todo_list', {
          originSessionId: sessionId,
          ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
          ...(args.caseId !== undefined ? { caseId: args.caseId } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
        }));
        const items = Array.isArray(listed.items) ? listed.items : [];
        return { boardRevision: listed.boardRevision ?? 0,
          total: typeof listed.total === 'number' ? listed.total : items.length,
          offset: typeof listed.offset === 'number' ? listed.offset : 0,
          limit: typeof listed.limit === 'number' ? listed.limit : items.length,
          todos: items.map(profileTodoRow) };
      }
      case 'todo_update': {
        const items = (Array.isArray(args.items) ? args.items : []).map(raw => {
          const item = compactRow(raw);
          return item.delete === true ? { todoId: item.todoId, delete: true } : item;
        });
        const updated = compactRow(await invokeGateway('async_todo_upsert', {
          originSessionId: sessionId, items,
          ...(args.expectedBoardRevision !== undefined ? { expectedBoardRevision: args.expectedBoardRevision } : {}),
          clientRequestId: typeof args.clientRequestId === 'string' ? args.clientRequestId : `coordinator:${randomUUID()}`,
          decidedBy: coach }));
        return { boardRevision: updated.boardRevision ?? 0, replayed: updated.replayed === true,
          todos: (Array.isArray(updated.items) ? updated.items : []).map(profileTodoRow) };
      }
      case 'telemetry_read': {
        if (!workbenchToken) throw new Error('telemetry_read 需要工作台 token：请设置 A2A_WORKBENCH_TOKEN');
        const view = String(args.view), targetSession = typeof args.sessionId === 'string' ? args.sessionId : sessionId;
        const format = args.format === 'markdown' ? 'markdown' : 'json';
        const url = (path: string, query: Record<string, string | number | undefined> = {}) => {
          const u = new URL(path, gatewayOrigin);
          for (const [key, value] of Object.entries(query)) if (value !== undefined) u.searchParams.set(key, String(value));
          return u.href;
        };
        let href: string;
        if (view === 'trace') href = typeof args.traceId === 'string' ? url(`/workbench/telemetry/traces/${encodeURIComponent(args.traceId)}`)
          : url('/workbench/telemetry/traces', { ...(typeof args.limit === 'number' ? { limit: args.limit } : {}) });
        else if (view === 'timeline') { if (format === 'markdown') throw new Error('timeline 视图只返回 JSON，不支持 markdown');
          href = url(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/timeline`); }
        else if (view === 'handoff') href = url(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/handoff`, {
          ...(typeof args.recentTurns === 'number' ? { recentTurns: args.recentTurns } : {}), ...(typeof args.recentJobs === 'number' ? { recentJobs: args.recentJobs } : {}),
          ...(format === 'markdown' ? { format: 'markdown' } : {}) });
        else href = url(`/workbench/telemetry/sessions/${encodeURIComponent(targetSession)}/distill-evidence`, {
          ...(typeof args.includeTrajectory === 'boolean' ? { includeTrajectory: args.includeTrajectory ? '1' : '0' } : {}),
          ...(args.trajectoryView !== undefined ? { trajectoryView: String(args.trajectoryView) } : {}), ...(format === 'markdown' ? { format: 'markdown' } : {}) });
        const response = await fetchFn(href, { method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${workbenchToken}` }, signal: AbortSignal.timeout(timeoutMs) });
        const text = await response.text();
        if (!response.ok) throw new Error(text || `工作台返回 ${response.status}`);
        return format === 'markdown' ? text : (text ? JSON.parse(text) : {});
      }
      default: throw new Error(`Unknown coordinator tool: ${name}`);
    }
  }
  async function callRoom(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    const args = rawArgs ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const fields = args as Record<string, unknown>;
    const forged = Object.keys(fields).filter(key => ['sessionId', 'fromSessionId', 'host', 'fromHost', 'authorKind'].includes(key));
    if (forged.length) throw new Error(`${forged.join(', ')} is not accepted; session identity is bound to the authenticated caller`);
    const required: Record<string, string[]> = { room_create: [], room_members: ['roomId', 'action'], room_post: ['roomId', 'text'], room_history: ['roomId'] };
    const missing = (required[name] ?? []).filter(key => fields[key] === undefined);
    if (missing.length) throw new Error(`${missing.join(', ')} is required`);
    const response = await invokeGateway(name, { ...fields, sessionId: resolveCoordinatorSession(), host: coordinatorHost() });
    return { content: [{ type: 'text', text: JSON.stringify(response, null, 2) }],
      ...(response && typeof response === 'object' ? { structuredContent: response as Record<string, unknown> } : {}) };
  }
  async function callLayerA(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    if (name === 'session_identity') {
      const response = { sessionId: defaultHostSessionId ?? defaultOriginSessionId ?? '', defaultHost: coordinatorHost(), origin: gatewayOrigin };
      return { content: [{ type: 'text', text: JSON.stringify(response, null, 2) }], structuredContent: response };
    }
    if (name === 'session_bind') {
      // The coordinator contract exposes only `host`; originSessionId/sessionId are always the
      // authenticated identity and a caller must not be able to assert them here.
      const record = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
      if (typeof record !== 'object' || Array.isArray(record)) throw new Error('arguments must be an object');
      const fields = record as Record<string, unknown>;
      const extra = Object.keys(fields).filter(key => key !== 'host');
      if (extra.length) throw new Error(`unexpected argument: ${extra.join(', ')}`);
      if (fields.host !== undefined && typeof fields.host !== 'string') throw new Error('host must be a string');
      const parsed = { host: typeof fields.host === 'string' && fields.host.trim() ? fields.host.trim() : undefined };
      const sessionId = resolveCoordinatorSession();
      const response = await invokeGateway('session_bind', { originSessionId: sessionId, host: parsed.host ?? coordinatorHost(), sessionId });
      return { content: [{ type: 'text', text: JSON.stringify(response, null, 2) }], ...(response && typeof response === 'object' ? { structuredContent: response as Record<string, unknown> } : {}) };
    }
    if (name === 'conversation_send') return invokeTool('a2a_session_message_send', rawArgs);
    if (name === 'conversation_reply') return invokeTool('a2a_session_message_reply', rawArgs);
    if (name === 'conversation_inbox') return invokeTool('a2a_session_message_inbox', rawArgs);
    if (name.startsWith('room_')) return callRoom(name, rawArgs);
    return invokeTool('a2a_role_rules_get', rawArgs);
  }
  async function callCoordinatorProfile(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    try {
      if (COORDINATOR_LAYER_A_TOOLS.some(tool => tool.name === name)) return await callLayerA(name, rawArgs);
      const validated = validateCoordinatorProfileArguments(name, rawArgs);
      if ('error' in validated) return { content: [{ type: 'text', text: validated.error }], isError: true };
      if (!(await coordinatorIsPm())) return { content: [{ type: 'text', text: 'PM stamp required: Layer B coordinator tools are only available to declared PM sessions' }], isError: true };
      const data = await runCoordinatorData(name, validated.value, resolveCoordinatorSession());
      const isObject = Boolean(data && typeof data === 'object' && !Array.isArray(data));
      return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
        ...(isObject && typeof data !== 'string' ? { structuredContent: data as Record<string, unknown> } : {}) };
    } catch (error) { return { content: [{ type: 'text', text: formatError(error) }], isError: true }; }
  }

  async function invokeTool(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
    if (profile === 'coordinator' && isCoordinatorProfileTool(name)) return callCoordinatorProfile(name, rawArgs);
    try {
      const args = rawArgs === undefined ? {} : rawArgs;
      let data: unknown;
      switch (name) {
        case 'a2a_target_list': {
          emptyArgsSchema.parse(args);
          data = await invokeGateway('execution_target_list', {});
          break;
        }
        case 'a2a_session_identity': {
          emptyArgsSchema.parse(args);
          data = {
            configured: Boolean(defaultOriginSessionId),
            ...(defaultOriginSessionId ? { originSessionId: defaultOriginSessionId } : {}),
            ...(defaultSessionHost ? { host: defaultSessionHost } : {}),
            ...(defaultHostSessionId ? { sessionId: defaultHostSessionId } : {}),
            autoBindDefaultSession,
          };
          break;
        }
        case 'a2a_session_binding_get': {
          const input = sessionBindingGetArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('session_binding_get', { originSessionId });
          break;
        }
        case 'a2a_session_bind': {
          const input = sessionBindArgsSchema.parse(args);
          const originSessionId = input.originSessionId ?? defaultOriginSessionId;
          const host = input.host ?? defaultSessionHost;
          const sessionId = input.sessionId ?? defaultHostSessionId;
          if (!originSessionId || !host || !sessionId) {
            throw new Error('session bind requires originSessionId, host, and sessionId: pass them or configure A2A_DEFAULT_ORIGIN_SESSION_ID, A2A_DEFAULT_SESSION_HOST, and A2A_DEFAULT_HOST_SESSION_ID');
          }
          data = await invokeGateway('session_bind', { originSessionId, host, sessionId });
          break;
        }
        case 'a2a_session_message_send': {
          const input = sessionMessageSendArgsSchema.parse(args);
          const fromSessionId = defaultHostSessionId;
          if (!fromSessionId) {
            throw new Error('a2a_session_message_send requires a bound session identity: set A2A_DEFAULT_HOST_SESSION_ID (or A2A_DEFAULT_ORIGIN_SESSION_ID)');
          }
          // PR-T6: one entry, two gateway methods. The reply path derives its target from the referenced
          // message, so `toSessionId`/`toHost`/`traceId` are refused instead of being silently ignored.
          if (input.replyToMessageId !== undefined) {
            if (input.toSessionId !== undefined || input.toHost !== undefined) {
              throw new Error('Provide either toSessionId or replyToMessageId, not both');
            }
            if (input.traceId !== undefined) {
              throw new Error('traceId is only accepted when sending a new message, not when replying');
            }
            if (!defaultSessionHost) {
              throw new Error('a2a_session_message_send with replyToMessageId requires a bound session host: set A2A_DEFAULT_SESSION_HOST');
            }
            data = await invokeGateway('session_message_reply', {
              fromSessionId,
              fromHost: defaultSessionHost,
              replyToMessageId: input.replyToMessageId,
              text: input.text,
              ...(input.mode !== undefined ? { mode: input.mode } : {}),
              ...(input.summary !== undefined ? { summary: input.summary } : {}),
              ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
              ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
            });
            break;
          }
          if (input.toSessionId === undefined) {
            throw new Error('toSessionId or replyToMessageId is required');
          }
          data = await invokeGateway('session_message_send', {
            fromSessionId,
            ...(defaultSessionHost ? { fromHost: defaultSessionHost } : {}),
            toSessionId: input.toSessionId,
            text: input.text,
            ...(input.toHost !== undefined ? { toHost: input.toHost } : {}),
            ...(input.mode !== undefined ? { mode: input.mode } : {}),
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
            ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
            ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
          });
          break;
        }
        case 'a2a_session_message_reply': {
          const input = sessionMessageReplyArgsSchema.parse(args);
          const fromSessionId = defaultHostSessionId;
          if (!fromSessionId) {
            throw new Error('a2a_session_message_reply requires a bound session identity: set A2A_DEFAULT_HOST_SESSION_ID (or A2A_DEFAULT_ORIGIN_SESSION_ID)');
          }
          if (!defaultSessionHost) {
            throw new Error('a2a_session_message_reply requires a bound session host: set A2A_DEFAULT_SESSION_HOST');
          }
          data = await invokeGateway('session_message_reply', { fromSessionId, fromHost: defaultSessionHost, ...input });
          break;
        }
        case 'a2a_session_message_inbox': {
          const input = sessionMessageInboxArgsSchema.parse(args);
          const sessionId = defaultHostSessionId;
          if (!sessionId) {
            throw new Error('a2a_session_message_inbox requires a bound session identity: set A2A_DEFAULT_HOST_SESSION_ID (or A2A_DEFAULT_ORIGIN_SESSION_ID)');
          }
          data = await invokeGateway('session_message_inbox', { sessionId, ...(defaultSessionHost ? { host: defaultSessionHost } : {}), ...input });
          break;
        }
        case 'room_create':
        case 'room_members':
        case 'room_post':
        case 'room_history': {
          const response = await callRoom(name, args);
          // callRoom already built the MCP result; return it without the generic wrapper below.
          return response;
        }
        case 'a2a_task_dispatch': {
          const input = taskDispatchArgsSchema.parse(args);
          // PR-T6: `jobId` turns the dispatch entry into the continue/rework entry. The mode is chosen
          // by the presence of jobId, never by a caller-supplied "action" flag, and the two new-work
          // modes are refused alongside it so a typo cannot silently continue the wrong task.
          if (input.jobId !== undefined) {
            if (input.targetId !== undefined || input.remote !== undefined) {
              throw new Error('jobId continues an existing task; do not pass targetId or remote');
            }
            // PR-T6 SHOULD-1: every field that only makes sense for a NEW task is refused explicitly.
            // Silently dropping it would let a caller believe a title/case/parent was attached to the
            // new round when the ledger never saw it.
            const newTaskOnly = ['title', 'caseId', 'handoffId', 'purpose', 'resultRevision', 'notifySessions',
              'agentPreset', 'roleId', 'provider', 'model', 'lifecycle', 'notificationTarget', 'cwd',
              'parentJobRef', 'parentAttemptId', 'replacesJobRef'] as const;
            const present = newTaskOnly.filter(key => input[key] !== undefined);
            if (present.length > 0) {
              throw new Error(`jobId continues an existing task; do not pass new-task-only field(s): ${present.join(', ')}`);
            }
            const { originSessionId } = resolveOrigin(input.originSessionId);
            const taskInput: Record<string, unknown> = { ...(input.input ?? {}) };
            if (input.prompt !== undefined && taskInput.prompt === undefined) taskInput.prompt = input.prompt;
            if (input.deliveryMode !== undefined && taskInput.deliveryMode === undefined) taskInput.deliveryMode = input.deliveryMode;
            if (!Object.keys(taskInput).length) throw new Error('Provide prompt or input when continuing a task');
            data = await invokeGateway('execution_continue', {
              originSessionId,
              jobId: input.jobId,
              input: taskInput,
              clientRequestId: input.clientRequestId ?? `mcp:${randomUUID()}`,
              initiatedBy: coachActor(originSessionId, input.coachAgent, input.coachSessionId),
              ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
            });
            break;
          }
          const hasTarget = Boolean(input.targetId);
          const hasRemote = Boolean(input.remote);
          if (hasTarget === hasRemote) {
            throw new Error('Provide either targetId (registered target/role) or remote (direct spawn), not both');
          }
          const { originSessionId, usedDefault } = resolveOrigin(input.originSessionId);
          if (usedDefault && autoBindDefaultSession && defaultSessionHost && defaultHostSessionId) {
            try {
              await invokeGateway('session_bind', { originSessionId, host: defaultSessionHost, sessionId: defaultHostSessionId });
            } catch (error) {
              if (!(error instanceof Error) || !/already bound/i.test(error.message)) throw error;
            }
          }
          const initiatedBy = coachActor(originSessionId, input.coachAgent, input.coachSessionId);
          const clientRequestId = input.clientRequestId ?? `mcp:${randomUUID()}`;
          if (hasTarget) {
            const taskInput: Record<string, unknown> = { ...(input.input ?? {}) };
            if (input.prompt !== undefined && taskInput.prompt === undefined) taskInput.prompt = input.prompt;
            if (input.cwd !== undefined && taskInput.cwd === undefined) taskInput.cwd = input.cwd;
            if (input.agentPreset !== undefined && taskInput.agentPreset === undefined) taskInput.agentPreset = input.agentPreset;
            if (input.roleId !== undefined && taskInput.roleId === undefined) taskInput.roleId = input.roleId;
            if (input.provider !== undefined && taskInput.provider === undefined) taskInput.provider = input.provider;
            if (input.model !== undefined && taskInput.model === undefined) taskInput.model = input.model;
            if (input.lifecycle !== undefined && taskInput.lifecycle === undefined) taskInput.lifecycle = input.lifecycle;
            if (input.notificationTarget !== undefined && taskInput.notificationTarget === undefined) taskInput.notificationTarget = input.notificationTarget;
            if (input.deliveryMode !== undefined && taskInput.deliveryMode === undefined) taskInput.deliveryMode = input.deliveryMode;
            const payload: Record<string, unknown> = {
              originSessionId,
              targetId: input.targetId,
              input: taskInput,
              clientRequestId,
              initiatedBy,
            };
            if (input.title !== undefined) payload.title = input.title;
            if (input.caseId !== undefined) payload.caseId = input.caseId;
            if (input.handoffId !== undefined) payload.handoffId = input.handoffId;
            if (input.purpose !== undefined) payload.purpose = input.purpose;
            if (input.resultRevision !== undefined) payload.resultRevision = input.resultRevision;
            if (input.parentJobRef !== undefined) payload.parentJobRef = input.parentJobRef;
            if (input.parentAttemptId !== undefined) payload.parentAttemptId = input.parentAttemptId;
            if (input.replacesJobRef !== undefined) payload.replacesJobRef = input.replacesJobRef;
            if (input.notifySessions !== undefined) payload.notifySessions = input.notifySessions;
            data = await invokeGateway('execution_submit', payload);
          } else {
            if (!input.cwd) throw new Error('cwd is required when dispatching by remote');
            if (!input.prompt) throw new Error('prompt is required when dispatching by remote');
            const payload: Record<string, unknown> = {
              originSessionId,
              remote: input.remote,
              cwd: input.cwd,
              prompt: input.prompt,
              clientRequestId,
              initiatedBy,
            };
            if (input.notifySessions !== undefined) payload.notifySessions = input.notifySessions;
            if (input.agentPreset !== undefined) payload.agentPreset = input.agentPreset;
            if (input.title !== undefined) payload.title = input.title;
            if (input.roleId !== undefined) payload.roleId = input.roleId;
            if (input.provider !== undefined) payload.provider = input.provider;
            if (input.model !== undefined) payload.model = input.model;
            if (input.lifecycle !== undefined) payload.lifecycle = input.lifecycle;
            if (input.notificationTarget !== undefined) payload.notificationTarget = input.notificationTarget;
            if (input.deliveryMode !== undefined) payload.deliveryMode = input.deliveryMode;
            data = await invokeGateway('remote_agent_spawn', payload);
          }
          break;
        }
        case 'a2a_task_get': {
          const input = taskGetArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          if (input.jobId) {
            if (input.remote || input.taskId) throw new Error('Provide either jobId or remote+taskId, not both');
            data = await invokeGateway('execution_get', { originSessionId, jobId: input.jobId });
          } else if (input.remote && input.taskId) {
            data = await invokeGateway('remote_agent_get', { originSessionId, remote: input.remote, taskId: input.taskId });
          } else {
            throw new Error('Provide either jobId or both remote and taskId');
          }
          break;
        }
        case 'a2a_task_list': {
          const input = taskListArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('execution_list', { ...input, originSessionId });
          break;
        }
        case 'a2a_task_continue': {
          const input = taskContinueArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const taskInput: Record<string, unknown> = { ...(input.input ?? {}) };
          if (input.prompt !== undefined && taskInput.prompt === undefined) taskInput.prompt = input.prompt;
          if (input.deliveryMode !== undefined && taskInput.deliveryMode === undefined) taskInput.deliveryMode = input.deliveryMode;
          if (!Object.keys(taskInput).length) throw new Error('Provide prompt or input when continuing a task');
          data = await invokeGateway('execution_continue', {
            originSessionId,
            jobId: input.jobId,
            input: taskInput,
            clientRequestId: input.clientRequestId ?? `mcp:${randomUUID()}`,
            initiatedBy: coachActor(originSessionId, input.coachAgent, input.coachSessionId),
            ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
          });
          break;
        }
        case 'a2a_task_cancel': {
          const input = taskCancelArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const payload: Record<string, unknown> = { originSessionId, jobId: input.jobId };
          if (input.cascade !== undefined) payload.cascade = input.cascade;
          data = await invokeGateway('execution_cancel', payload);
          break;
        }
        case 'a2a_notice_ack': {
          const input = noticeAckArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const ackParams = { originSessionId, noticeId: input.noticeId };
          if (input.kind === 'execution') {
            data = await invokeGateway('execution_ack', ackParams);
          } else if (input.kind === 'remote') {
            data = await invokeGateway('remote_agent_ack', ackParams);
          } else {
            try {
              data = await invokeGateway('remote_agent_ack', ackParams);
            } catch (error) {
              if (error instanceof Error && /not found/i.test(error.message)) {
                data = await invokeGateway('execution_ack', ackParams);
              } else {
                throw error;
              }
            }
          }
          break;
        }
        case 'a2a_pending_approvals': {
          const input = pendingApprovalsArgsSchema.parse(args);
          data = await invokeGateway('execution_pending_approvals', input);
          break;
        }
        case 'a2a_process_requests': {
          const input = scopedJobArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('execution_process_requests', { originSessionId, jobId: input.jobId });
          break;
        }
        case 'a2a_process_answer': {
          const input = processAnswerArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const payload: Record<string, unknown> = {
            originSessionId,
            jobId: input.jobId,
            requestId: input.requestId,
            clientRequestId: input.clientRequestId ?? `mcp:${randomUUID()}`,
            outcome: input.outcome,
            decidedBy: coachActor(originSessionId, input.coachAgent, input.coachSessionId),
          };
          if (input.note !== undefined) payload.note = input.note;
          if (input.stopTask === true) payload.stopTask = true;
          if (input.answers !== undefined) payload.answers = input.answers;
          data = await invokeGateway('execution_process_answer', payload);
          break;
        }
        case 'a2a_ticket_get': {
          const input = scopedJobArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('ticket_get', { originSessionId, jobId: input.jobId });
          break;
        }
        case 'a2a_ticket_proposal_decide': {
          const input = ticketProposalArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const payload: Record<string, unknown> = {
            originSessionId,
            jobId: input.jobId,
            proposalId: input.proposalId,
            state: input.state,
            by: coachActor(originSessionId, input.coachAgent, input.coachSessionId),
          };
          if (input.note !== undefined) payload.note = input.note;
          data = await invokeGateway('ticket_proposal', payload);
          break;
        }
        case 'a2a_execution_review': {
          const input = executionReviewArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          const payload: Record<string, unknown> = {
            originSessionId,
            jobId: input.jobId,
            attemptId: input.attemptId,
            resultRevision: input.resultRevision,
            resultDigest: input.resultDigest,
            reviewStatus: input.reviewStatus,
            decidedBy: coachActor(originSessionId, input.coachAgent, input.coachSessionId),
          };
          if (input.note !== undefined) payload.note = input.note;
          data = await invokeGateway('execution_review', payload);
          break;
        }
        case 'a2a_notification_subscribe': {
          const input = notificationSubscribeArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('notification_subscribe', { ...input, originSessionId });
          break;
        }
        case 'a2a_notification_unsubscribe': {
          const input = notificationUnsubscribeArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('notification_unsubscribe', { ...input, originSessionId });
          break;
        }
        case 'a2a_notification_subscriptions': {
          const input = notificationListArgsSchema.parse(args);
          const { originSessionId } = resolveOrigin(input.originSessionId);
          data = await invokeGateway('notification_subscriptions', { ...input, originSessionId });
          break;
        }
        case 'a2a_role_rules_get': {
          const input = roleRulesArgsSchema.parse(args);
          const projectRoot = await roleRulesProjectRoot(input.projectRoot);
          const phase = input.phase as RoleRulesPhase | undefined;
          data = await readRoleRules({ projectRoot, roleId: input.roleId, ...(phase ? { phase } : {}) });
          break;
        }
        case 'a2a_session_handoff': {
          const input = sessionHandoffArgsSchema.parse(args);
          // The session to inspect: an EXPLICIT argument always wins over an environment default, in the
          // order sessionId → originSessionId → the configured host session → the default origin. (The
          // reverse order silently ignored a caller's own `originSessionId` whenever the process happened
          // to have `A2A_DEFAULT_HOST_SESSION_ID` set — the packet then described the wrong session.)
          // It is NOT a write, so an unconfigured default must not make it fail: only an unknown target does.
          const sessionId = input.sessionId ?? input.originSessionId ?? defaultHostSessionId ?? defaultOriginSessionId;
          if (!sessionId) {
            throw new Error('a2a_session_handoff needs a sessionId: pass one, or set A2A_DEFAULT_HOST_SESSION_ID / A2A_DEFAULT_ORIGIN_SESSION_ID');
          }
          // One read-only packet, two sources. With a workbench credential the gateway is asked for the
          // full packet (journal + ledger + approvals + workspace) through the same GET the page uses;
          // without one the local journal and workspace are still readable, and the packet says in
          // `a2aLedger.available: false` that the ledger was NOT consulted — never that it was empty.
          if (!workbenchToken) {
            const packet = await buildSessionHandoffPacket(sessionId, emptySessionHandoffFacts('no_workbench_token'), {
              ...(input.recentTurns === undefined ? {} : { recentTurns: input.recentTurns }),
              ...(input.recentJobs === undefined ? {} : { recentJobs: input.recentJobs }),
              ...(input.includeWorkspace === undefined ? {} : { includeWorkspace: input.includeWorkspace }),
            });
            if (input.format === 'markdown') {
              return { content: [{ type: 'text', text: formatSessionHandoffMarkdown(packet) }] };
            }
            data = packet;
            break;
          }
          const query = new URLSearchParams();
          if (input.recentTurns !== undefined) query.set('recentTurns', String(input.recentTurns));
          if (input.recentJobs !== undefined) query.set('recentJobs', String(input.recentJobs));
          if (input.includeWorkspace !== undefined) query.set('includeWorkspace', input.includeWorkspace ? '1' : '0');
          if (input.format !== undefined) query.set('format', input.format);
          const suffix = query.size > 0 ? `?${query.toString()}` : '';
          const url = `${gatewayOrigin}/workbench/telemetry/sessions/${encodeURIComponent(sessionId)}/handoff${suffix}`;
          const response = await fetchFn(url, {
            method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${workbenchToken}` },
            signal: AbortSignal.timeout(timeoutMs),
          });
          const text = await response.text();
          if (!response.ok) {
            let message = `a2a-gateway HTTP ${response.status}`;
            try {
              const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
              if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message;
              else if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error;
            } catch { /* a non-JSON error body keeps the status line */ }
            throw new Error(message);
          }
          // `format=markdown` is served as text/markdown; hand it to the caller verbatim so the resuming
          // session gets the copy-paste form instead of a JSON string containing it.
          if (input.format === 'markdown') return { content: [{ type: 'text', text }] };
          let parsed: unknown;
          try { parsed = text ? JSON.parse(text) : {}; }
          catch { throw new Error('a2a-gateway returned a non-JSON handoff packet'); }
          data = parsed;
          break;
        }
        default:
          return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
      }
      const isObject = Boolean(data && typeof data === 'object' && !Array.isArray(data));
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        ...(isObject ? { structuredContent: data as Record<string, unknown> } : {}),
      };
    } catch (error) {
      return { content: [{ type: 'text', text: formatError(error) }], isError: true };
    }
  }

  async function handleJsonRpc(message: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    const { id: reqId, method, params } = message;
    // JSON-RPC notifications have no id and expect no reply.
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
      const catalogue = profile === 'coordinator' ? COORDINATOR_PROFILE_TOOLS : A2A_APPROVAL_MCP_TOOLS;
      const layerBNames = new Set(COORDINATOR_PROFILE_TOOL_SPECS.map(tool => tool.name));
      const tools = profile === 'coordinator' && !(await coordinatorIsPm())
        ? catalogue.filter(tool => !layerBNames.has(tool.name))
        : catalogue;
      return { jsonrpc: '2.0', id: reqId, result: { tools } };
    }
    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      const catalogue = profile === 'coordinator' ? COORDINATOR_PROFILE_TOOLS : A2A_APPROVAL_MCP_TOOLS;
      if (!catalogue.some(tool => tool.name === toolName)) {
        return { jsonrpc: '2.0', id: reqId, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      const result = await invokeTool(toolName, params?.arguments);
      return { jsonrpc: '2.0', id: reqId, result };
    }
    return { jsonrpc: '2.0', id: reqId, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } };
  }

  return { tools: profile === 'coordinator' ? COORDINATOR_PROFILE_TOOLS : A2A_APPROVAL_MCP_TOOLS, invokeTool, handleJsonRpc };
}

/** Runs the A2A dispatch/approval/ticket MCP server on stdio (newline-delimited JSON-RPC 2.0). Never writes logs to stdout. */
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
