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

export interface A2AApprovalMcpOptions {
  /** Base URL of the local a2a-gateway HTTP server (default: http://127.0.0.1:36814). */
  gatewayUrl?: string;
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

  async function invokeTool(name: string, rawArgs: unknown): Promise<McpToolCallResult> {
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
    if (method === 'tools/list') return { jsonrpc: '2.0', id: reqId, result: { tools: A2A_APPROVAL_MCP_TOOLS } };
    if (method === 'tools/call') {
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!A2A_APPROVAL_MCP_TOOLS.some(tool => tool.name === toolName)) {
        return { jsonrpc: '2.0', id: reqId, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      const result = await invokeTool(toolName, params?.arguments);
      return { jsonrpc: '2.0', id: reqId, result };
    }
    return { jsonrpc: '2.0', id: reqId, error: { code: -32601, message: `Method not found: ${String(method ?? '')}` } };
  }

  return { tools: A2A_APPROVAL_MCP_TOOLS, invokeTool, handleJsonRpc };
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
