/**
 * Manual takeover hand-back. A person finishes an A2A task in its DSH session; when they are satisfied the
 * agent calls submit_to_review, the host re-verifies the job's artifacts and the gateway records a new result
 * revision awaiting business acceptance. Native DSH agents get a tool; ACP agents get an MCP server whose calls
 * come back here, each bound to its own session by an HMAC token. HTTP-capable agents connect to the in-process
 * Streamable HTTP endpoint; everything else spawns a light stdio process that calls the loopback callbacks. The
 * same server carries the executor's ticket tools for an A2A task session, so an ACP executor handles its ticket
 * like a native one.
 */
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, realpathSync } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@agentclientprotocol/sdk';
import type { A2AHostControls } from './a2a.js';
import { HANDOFF_PATH, HANDOFF_TOOLS, type HandoffTool } from './handoff-spec.js';
import { CONVERSATION_MCP_SERVER_NAME } from './mcp-registry.js';
import { COORDINATOR_TOOL_NAMES, coordinatorMcpTools } from './coordinator-spec.js';
import { PM_TOOL_NAMES, pmMcpTools, validatePmArguments } from './pm-spec.js';
import { ROLE_RULES_PATH, ROLE_RULES_TOOL, roleRulesArguments, type RoleRulesPhaseName } from './role-rules-spec.js';
import { TICKET_PATH, TICKET_TOOL_SPECS, ticketMcpTools, validateTicketArguments, type TicketTool } from './ticket-spec.js';
import { TASK_SUBMIT_PATH, TASK_SUBMIT_TOOL, taskSubmitMcpTool, validateTaskSubmitArguments } from './explicit-submit-spec.js';
import { ROOM_MCP_TOOL_DEFS, ROOM_TOOL_NAMES } from './room-tools.js';
import { DSH_TIMELINE_TOOL_NAMES, isDshTimelineToolName, type DshTimelineBridge, type McpBridgedToolDef } from './timeline-bridge.js';

export const SUBMIT_TOOL = 'submit_to_review';
export const PM_TIMELINE_DISABLED_ERROR = '常驻 PM 会话已禁用 DSH timeline_* 工具，请统一使用 1ACP todo / task 工具管理规划与派单。';
export const SUBMIT_DESCRIPTION = '仅用于从 A2A 工作台接管的会话：用户明确确认成果没问题后调用，把本会话 A2A 任务的交付总结与作业目录 artifacts.json 清单中的产物重新提交回工作流，生成新的结果版本并进入业务验收。调用前先把产物写入作业目录并更新清单；用户未确认时不要调用。';
export const SUMMARY_DESCRIPTION = '交付总结：本次人工接管做了哪些修改、最终产物是什么。';
export const REVIEW_SUBMIT_PATH = '/1agents-acp/review-submit';
/** The stateless Streamable HTTP JSON-RPC endpoint a HTTP-capable ACP agent connects to instead of spawning a process. */
export const REVIEW_MCP_HTTP_PATH = '/1agents-acp/mcp';
export const CONVERSATION_SEND_PATH = '/1agents-acp/conversation/send';
export const CONVERSATION_REPLY_PATH = '/1agents-acp/conversation/reply';
export const CONVERSATION_INBOX_PATH = '/1agents-acp/conversation/inbox';
export const SESSION_BIND_PATH = '/1agents-acp/conversation/bind';
/** The stdio fallback's loopback callback for the Layer B coordinator tools. */
export const COORDINATOR_MCP_PATH = '/1agents-acp/coordinator';
/** The stdio fallback's loopback callback for PM collaboration tools (`issue`, `pr`). */
export const PM_MCP_PATH = '/1agents-acp/pm';
/** Layer A room tools use their own authenticated loopback endpoint for the stdio fallback. */
export const ROOM_MCP_PATH = '/1agents-acp/rooms';
/** DSH host Timeline tools bridge endpoint for the stdio fallback (per-session HMAC authenticated). */
export const TIMELINE_MCP_PATH = '/1agents-acp/timeline';
/** The `oneagents-conversation` server name, re-exported so callers and tests share one source. */
export { CONVERSATION_MCP_SERVER_NAME };
const MCP_SCRIPT = fileURLToPath(new URL('./review-mcp.js', import.meta.url));

export const CONVERSATION_SEND_TOOL = 'conversation_send';
export const CONVERSATION_REPLY_TOOL = 'conversation_reply';
export const CONVERSATION_INBOX_TOOL = 'conversation_inbox';
export const SESSION_BIND_TOOL = 'session_bind';

export const CONVERSATION_SEND_DESCRIPTION = '跨对话统一入口：把一句话送到另一个会话（传 toSessionId），或回复一条已有留言（传 replyToMessageId）。发件方身份由当前会话自动锁定，不接受调用方传 fromSessionId/fromHost。expectsReply=true 表示希望对方回复；traceId 可选，用于网关把本次会话消息归因到跨会话因果链（仅发送新消息时使用）。';
export const CONVERSATION_REPLY_DESCRIPTION = '回复跨会话留言（向后兼容别名，已并入 conversation_send({ replyToMessageId })）：根据 replyToMessageId 回到原发件会话。目标会话、发件方与宿主均由当前认证会话确定，不接受调用方传身份字段；expectsReply 可标记是否希望继续回复。';
export const CONVERSATION_INBOX_DESCRIPTION = '读取当前会话的跨会话收件箱，可按方向、待处理状态与分页筛选。sessionId 与 host 由当前认证会话自动注入。';

type ConversationParameter = {
  type: 'string' | 'boolean' | 'number' | 'integer';
  required?: boolean;
  description: string;
  enum?: readonly string[];
};

/** The native DSH parameter form, shared by native registration and MCP schema generation. */
export const CONVERSATION_SEND_PARAMETERS = {
  toSessionId: { type: 'string', description: '接收消息的会话 ID。传 replyToMessageId 时可省略。' },
  replyToMessageId: { type: 'string', description: '可选：要回复的跨会话留言 ID；传入时自动路由到回复路径，目标由原留言确定。' },
  text: { type: 'string', required: true, description: '留言正文。' },
  toHost: { type: 'string', description: '可选：目标会话所在宿主。' },
  summary: { type: 'string', description: '可选：给接收方看的摘要。' },
  mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' },
  messageId: { type: 'string', description: '可选：稳定幂等键。' },
  expectsReply: { type: 'boolean', description: '可选：是否期待对方通过 conversation_reply 回复；默认 false。' },
  traceId: { type: 'string', description: '可选：网关跨会话因果归因 traceId；仅发送新消息时使用。' },
} as const satisfies Record<string, ConversationParameter>;

export const CONVERSATION_REPLY_PARAMETERS = {
  replyToMessageId: { type: 'string', required: true, description: '要回复的跨会话留言 ID。' },
  text: { type: 'string', required: true, description: '回复正文。' },
  messageId: { type: 'string', description: '可选：稳定幂等键。' },
  mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' },
  summary: { type: 'string', description: '可选：给原发件方看的摘要。' },
  expectsReply: { type: 'boolean', description: '可选：是否期待对方继续回复；默认 false。' },
} as const satisfies Record<string, ConversationParameter>;

export const CONVERSATION_INBOX_PARAMETERS = {
  direction: { type: 'string', enum: ['all', 'sent', 'received'], description: 'all（默认）、sent 或 received。' },
  pendingOnly: { type: 'boolean', description: '仅返回待处理留言；默认 false。' },
  limit: { type: 'integer', description: '可选：最多返回条数，范围为 1–200。' },
  offset: { type: 'integer', description: '可选：分页偏移，必须为非负整数，默认 0。' },
} as const satisfies Record<string, ConversationParameter>;

export const ROOM_CREATE_PARAMETERS = {
  title: { type: 'string', description: '可选群名。' },
  members: { type: 'array', description: '可选初始成员（不含创建者），最多 15 项。', maxItems: 15,
    items: { type: 'object', properties: { sessionId: { type: 'string' }, host: { type: 'string' } }, required: ['sessionId', 'host'], additionalProperties: false } },
  maxAutoHops: { type: 'integer', enum: [6, 7, 8], description: '连续 agent 唤醒上限，默认 8。' },
  clientRequestId: { type: 'string', description: '可选幂等键。' },
} as const;

export const ROOM_MEMBERS_PARAMETERS = {
  roomId: { type: 'string', required: true, description: '房间 ID。' },
  action: { type: 'string', required: true, enum: ['list', 'add', 'remove'], description: 'list 只读；add 加成员；remove 移出成员。' },
  memberSessionId: { type: 'string', description: 'add/remove 的成员会话 ID。' },
  memberHost: { type: 'string', description: 'add 时必填：成员所在宿主。' },
} as const satisfies Record<string, ConversationParameter>;

export const ROOM_POST_PARAMETERS = {
  roomId: { type: 'string', required: true, description: '房间 ID。' },
  text: { type: 'string', required: true, description: '正文，最多 16 KiB；用 @sessionId 唤醒成员。' },
  messageId: { type: 'string', description: '可选幂等键。' },
} as const satisfies Record<string, ConversationParameter>;

export const ROOM_HISTORY_PARAMETERS = {
  roomId: { type: 'string', required: true, description: '房间 ID。' },
  limit: { type: 'integer', description: '条数，默认 50。' },
  before: { type: 'integer', description: '只返回 seq 小于此值的消息。' },
} as const satisfies Record<string, ConversationParameter>;

/** Build the strict JSON Schema consumed by MCP from the same properties DSH registers. */
function conversationInputSchema(parameters: Record<string, ConversationParameter>) {
  const properties = Object.fromEntries(Object.entries(parameters).map(([key, value]) => {
    const { required: _required, ...schema } = value;
    return [key, schema];
  }));
  const required = Object.entries(parameters).filter(([, value]) => value.required === true).map(([key]) => key);
  return { type: 'object', properties, required, additionalProperties: false } as const;
}

/** Cross-session message sent by `conversation_send`; the sender is always the authenticated session. */
export interface ConversationSendArgs {
  /** Present for a new message; omitted when `replyToMessageId` routes to the reply path. */
  toSessionId?: string;
  /** PR-T6: reply to this message instead of starting a new thread. */
  replyToMessageId?: string;
  text: string;
  toHost?: string;
  summary?: string;
  mode?: 'queue' | 'steer';
  messageId?: string;
  expectsReply?: boolean;
  /** PR-T1 causal tag forwarded to the gateway for `cross_session_msg` attribution. */
  traceId?: string;
}

/** Reply routed from the referenced message; all routing and sender fields come from authentication. */
export interface ConversationReplyArgs {
  replyToMessageId: string;
  text: string;
  messageId?: string;
  mode?: 'queue' | 'steer';
  summary?: string;
  expectsReply?: boolean;
}

/** Inbox query for the authenticated session; identity and host are never caller-supplied. */
export interface ConversationInboxArgs {
  direction?: 'all' | 'sent' | 'received';
  pendingOnly?: boolean;
  limit?: number;
  offset?: number;
}

/** One-tap host binding via `session_bind`; origin and session ids are always the authenticated session. */
export interface SessionBindArgs {
  host?: string;
}

/**
 * Strict validator for `conversation_send`. Rejects any attempt to self-assert the sender identity
 * (`fromSessionId`) or carry unknown fields, matching the tool schema's `additionalProperties: false`.
 *
 * PR-T6: the entry is unified, not duplicated. Exactly one destination is required — `toSessionId` for
 * a new message, `replyToMessageId` for a reply — and a reply cannot smuggle in a target override or a
 * `traceId` (the gateway derives both from the referenced message).
 */
export function conversationSendArguments(args: unknown): { ok: true; value: ConversationSendArgs } | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: false, error: 'toSessionId or replyToMessageId, and text, are required' };
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
  const record = args as Record<string, unknown>;
  if ('fromSessionId' in record) return { ok: false, error: 'fromSessionId is not accepted; the sender identity is bound to the authenticated session' };
  if ('fromHost' in record) return { ok: false, error: 'fromHost is not accepted; the sender host is bound to the authenticated session' };
  const allowed = ['toSessionId', 'replyToMessageId', 'text', 'toHost', 'summary', 'mode', 'messageId', 'expectsReply', 'traceId'];
  const extra = Object.keys(record).filter(key => !allowed.includes(key));
  if (extra.length) return { ok: false, error: `unexpected argument: ${extra.join(', ')}` };
  const toSessionId = typeof record.toSessionId === 'string' ? record.toSessionId.trim() : '';
  const replyToMessageId = typeof record.replyToMessageId === 'string' ? record.replyToMessageId.trim() : '';
  if (!toSessionId && !replyToMessageId) return { ok: false, error: 'toSessionId or replyToMessageId is required' };
  if (toSessionId && replyToMessageId) return { ok: false, error: 'Provide either toSessionId or replyToMessageId, not both' };
  const text = typeof record.text === 'string' ? record.text : '';
  if (!text.trim()) return { ok: false, error: 'text is required' };
  if (record.mode !== undefined && record.mode !== 'queue' && record.mode !== 'steer') return { ok: false, error: 'invalid mode' };
  for (const key of ['toHost', 'summary', 'messageId', 'traceId'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return { ok: false, error: `${key} must be a string` };
  }
  if (record.expectsReply !== undefined && typeof record.expectsReply !== 'boolean') return { ok: false, error: 'expectsReply must be a boolean' };
  if (replyToMessageId) {
    if (record.toHost !== undefined) return { ok: false, error: 'toHost is not accepted when replying; the target host comes from the referenced message' };
    if (record.traceId !== undefined) return { ok: false, error: 'traceId is only accepted when sending a new message, not when replying' };
  }
  return { ok: true, value: {
    ...(toSessionId ? { toSessionId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    text,
    ...(typeof record.toHost === 'string' && record.toHost.trim() ? { toHost: record.toHost.trim() } : {}),
    ...(typeof record.summary === 'string' && record.summary.trim() ? { summary: record.summary } : {}),
    ...(record.mode === 'queue' || record.mode === 'steer' ? { mode: record.mode } : {}),
    ...(typeof record.messageId === 'string' && record.messageId.trim() ? { messageId: record.messageId } : {}),
    ...(typeof record.expectsReply === 'boolean' ? { expectsReply: record.expectsReply } : {}),
    ...(typeof record.traceId === 'string' && record.traceId.trim() ? { traceId: record.traceId } : {}),
  } };
}

/**
 * Route one validated `conversation_send` call (PR-T6).
 *
 * The tool surface has one entry, but the gateway keeps two methods: a new message goes to
 * `session_message_send`, a reply to `session_message_reply`. Keeping the decision in one exported
 * function means the HTTP endpoint and the stdio MCP process cannot disagree about it.
 */
export function conversationSendRoute(value: ConversationSendArgs):
  { kind: 'send'; args: ConversationSendArgs } | { kind: 'reply'; args: ConversationReplyArgs } {
  if (value.replyToMessageId !== undefined) {
    return { kind: 'reply', args: {
      replyToMessageId: value.replyToMessageId,
      text: value.text,
      ...(value.messageId !== undefined ? { messageId: value.messageId } : {}),
      ...(value.mode !== undefined ? { mode: value.mode } : {}),
      ...(value.summary !== undefined ? { summary: value.summary } : {}),
      ...(value.expectsReply !== undefined ? { expectsReply: value.expectsReply } : {}),
    } };
  }
  return { kind: 'send', args: value };
}

/** Strict validator for `conversation_reply`; it never accepts target, sender, or host overrides. */
export function conversationReplyArguments(args: unknown): { ok: true; value: ConversationReplyArgs } | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: false, error: 'replyToMessageId and text are required' };
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
  const record = args as Record<string, unknown>;
  for (const key of ['toSessionId', 'toHost', 'fromSessionId', 'fromHost']) {
    if (key in record) return { ok: false, error: `${key} is not accepted; reply routing and sender identity are bound to the authenticated session and referenced message` };
  }
  const allowed = ['replyToMessageId', 'text', 'messageId', 'mode', 'summary', 'expectsReply'];
  const extra = Object.keys(record).filter(key => !allowed.includes(key));
  if (extra.length) return { ok: false, error: `unexpected argument: ${extra.join(', ')}` };
  const replyToMessageId = typeof record.replyToMessageId === 'string' ? record.replyToMessageId.trim() : '';
  if (!replyToMessageId) return { ok: false, error: 'replyToMessageId is required' };
  const text = typeof record.text === 'string' ? record.text : '';
  if (!text.trim()) return { ok: false, error: 'text is required' };
  if (record.mode !== undefined && record.mode !== 'queue' && record.mode !== 'steer') return { ok: false, error: 'invalid mode' };
  if (record.expectsReply !== undefined && typeof record.expectsReply !== 'boolean') return { ok: false, error: 'expectsReply must be a boolean' };
  for (const key of ['messageId', 'summary'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'string') return { ok: false, error: `${key} must be a string` };
  }
  return { ok: true, value: {
    replyToMessageId,
    text,
    ...(record.mode === 'queue' || record.mode === 'steer' ? { mode: record.mode } : {}),
    ...(typeof record.messageId === 'string' && record.messageId.trim() ? { messageId: record.messageId } : {}),
    ...(typeof record.summary === 'string' && record.summary.trim() ? { summary: record.summary } : {}),
    ...(typeof record.expectsReply === 'boolean' ? { expectsReply: record.expectsReply } : {}),
  } };
}

/** Strict validator for `conversation_inbox`; session and host are always injected from authentication. */
export function conversationInboxArguments(args: unknown): { ok: true; value: ConversationInboxArgs } | { ok: false; error: string } {
  if (args === undefined) return { ok: true, value: {} };
  if (args === null) return { ok: false, error: 'arguments must be an object' };
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
  const record = args as Record<string, unknown>;
  for (const key of ['sessionId', 'host', 'fromSessionId', 'fromHost']) {
    if (key in record) return { ok: false, error: `${key} is not accepted; the inbox session and host are bound to the authenticated session` };
  }
  const extra = Object.keys(record).filter(key => !['direction', 'pendingOnly', 'limit', 'offset'].includes(key));
  if (extra.length) return { ok: false, error: `unexpected argument: ${extra.join(', ')}` };
  if (record.direction !== undefined && record.direction !== 'all' && record.direction !== 'sent' && record.direction !== 'received') {
    return { ok: false, error: 'invalid direction' };
  }
  if (record.pendingOnly !== undefined && typeof record.pendingOnly !== 'boolean') return { ok: false, error: 'pendingOnly must be a boolean' };
  for (const key of ['limit', 'offset'] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'limit' ? 1 : 0))) {
      return { ok: false, error: key === 'limit' ? 'limit must be an integer between 1 and 200' : 'offset must be a non-negative integer' };
    }
  }
  if (typeof record.limit === 'number' && record.limit > 200) return { ok: false, error: 'limit must be an integer between 1 and 200' };
  return { ok: true, value: {
    ...(record.direction === 'all' || record.direction === 'sent' || record.direction === 'received' ? { direction: record.direction } : {}),
    ...(typeof record.pendingOnly === 'boolean' ? { pendingOnly: record.pendingOnly } : {}),
    ...(typeof record.limit === 'number' ? { limit: record.limit } : {}),
    ...(typeof record.offset === 'number' ? { offset: record.offset } : {}),
  } };
}

/**
 * Strict validator for `session_bind`. Rejects self-asserted `originSessionId`/`sessionId`; the host
 * binding always uses the authenticated session on both sides.
 */
export function sessionBindArguments(args: unknown): { ok: true; value: SessionBindArgs } | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: true, value: {} };
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: 'arguments must be an object' };
  const record = args as Record<string, unknown>;
  if ('originSessionId' in record || 'sessionId' in record) {
    return { ok: false, error: 'originSessionId/sessionId are not accepted; they are bound to the authenticated session' };
  }
  const extra = Object.keys(record).filter(key => key !== 'host');
  if (extra.length) return { ok: false, error: `unexpected argument: ${extra.join(', ')}` };
  if (record.host !== undefined && typeof record.host !== 'string') return { ok: false, error: 'host must be a string' };
  return { ok: true, value: typeof record.host === 'string' && record.host.trim() ? { host: record.host.trim() } : {} };
}

/** Agents proven (real-machine spike) to speak ACP `McpServerHttp`; everything else keeps the stdio fallback. */
const HTTP_MCP_AGENTS = ['antigravity', 'agy', 'claude', 'codex'] as const;
export type ReviewMcpTransport = 'auto' | 'http' | 'stdio';

/** ACP protocol versions this endpoint echoes back; anything else negotiates down to the default. */
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

/** Echo the client version only inside the supported set; otherwise fall back to the default (never echo arbitrary strings). */
export function negotiateProtocolVersion(value: unknown): string {
  return typeof value === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value)
    ? value
    : DEFAULT_PROTOCOL_VERSION;
}

/** `ONEAGENTS_REVIEW_MCP_TRANSPORT` (or `options.transport`) wins; anything unrecognized stays `auto`. */
function normalizeTransport(value: string | undefined): ReviewMcpTransport {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized === 'http' || normalized === 'stdio' ? normalized : 'auto';
}

/** Exact ids an operator explicitly opts into HTTP via `ONEAGENTS_REVIEW_MCP_HTTP_AGENTS=agy2,claude-work`. */
function httpMcpAgentAllowlist(): Set<string> {
  const raw = process.env.ONEAGENTS_REVIEW_MCP_HTTP_AGENTS ?? '';
  return new Set(raw.split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
}

/**
 * True only when `agent` exactly matches a built-in agent proven to accept Streamable HTTP, or an id listed in
 * the explicit `ONEAGENTS_REVIEW_MCP_HTTP_AGENTS` allowlist. Arbitrary aliases (`codex-temp`, `claude-work`) are
 * never guessed into HTTP: a wrong guess makes the ACP handshake fail outright.
 */
export function isHttpMcpAgent(agent?: string): boolean {
  const name = (agent ?? '').trim().toLowerCase();
  if (!name) return false;
  return (HTTP_MCP_AGENTS as readonly string[]).includes(name) || httpMcpAgentAllowlist().has(name);
}

/** `auto` transport: a negotiated `http` capability is authoritative; only when unknown does the agent id decide. */
function autoUsesHttp(options: { agent?: string; mcpCapabilities?: { readonly http?: boolean } }): boolean {
  const capability = options.mcpCapabilities?.http;
  if (capability !== undefined) return capability === true;
  return isHttpMcpAgent(options.agent);
}

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function versionAtLeast(value: string, min: readonly [number, number, number]): boolean {
  const parsed = parseVersion(value);
  if (!parsed) return false;
  for (let index = 0; index < 3; index += 1) {
    if (parsed[index] !== min[index]) return parsed[index] > min[index];
  }
  return true;
}

/**
 * Provenance expression run under `ELECTRON_RUN_AS_NODE=1`: an Electron shell prints `"electron"` (and does not
 * open a GUI), a plain Node prints its own version. This is platform-neutral — no `.app/Contents/MacOS/` guessing.
 */
const NODE_PROBE_SCRIPT = 'process.versions.electron ? "electron" : process.versions.node';
/** A single candidate probe is bounded to 2s; only the first 20 PATH candidates are probed. */
const NODE_PROBE_TIMEOUT_MS = 2000;
const MAX_NODE_CANDIDATES = 20;

/** Runs the safe provenance probe for one candidate binary; returns trimmed stdout, or undefined on failure/timeout. */
function runNodeProbe(real: string): string | undefined {
  const probe = spawnSync(real, ['-p', NODE_PROBE_SCRIPT], {
    encoding: 'utf8', timeout: NODE_PROBE_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (probe.status !== 0 || typeof probe.stdout !== 'string') return undefined;
  const output = probe.stdout.trim();
  return output || undefined;
}

/** Injectable probe for tests; call with `undefined` to restore the real spawnSync probe. */
let nodeProbe: (real: string) => string | undefined = runNodeProbe;
export function __setLightNodeProbe(probe: ((real: string) => string | undefined) | undefined): void {
  nodeProbe = probe ?? runNodeProbe;
}

/** A real `node` on PATH of at least 22.13.0 that is not an Electron shell masquerading as one. */
function findSystemNode(): string | undefined {
  const path = process.env.PATH ?? '';
  let probed = 0;
  for (const directory of path.split(delimiter)) {
    if (probed >= MAX_NODE_CANDIDATES) break;
    if (!directory) continue;
    const candidate = join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    let real: string;
    try { accessSync(candidate, constants.X_OK); real = realpathSync(candidate); }
    catch { continue; }
    probed += 1;
    const output = nodeProbe(real);
    // Electron (the safe probe prints "electron") and anything below 22.13.0 is skipped; only a plain modern node counts.
    if (!output || output === 'electron') continue;
    if (versionAtLeast(output, [22, 13, 0])) return candidate;
  }
  return undefined;
}

let lightNodeCache: { command: string; electron: boolean } | undefined;

/** Tests reset the memo so a changed PATH/probe is observed; production never calls this. */
export function __resetLightNodeCache(): void {
  lightNodeCache = undefined;
}

/**
 * The launcher for the stdio fallback, in priority order: an explicit `DSH_ACP_NODE` override, a real
 * system `node` (>= 22.13.0, not an Electron shell), then this runtime with `electron: true` so that
 * `ELECTRON_RUN_AS_NODE=1` is always injected — GUI-free on every platform and identical to the origin/main
 * baseline. The PATH scan result (including a negative one) is cached so each handshake never re-walks PATH;
 * only the override is read fresh so tests/rollbacks can pin it.
 */
export function resolveLightNode(): { command: string; electron: boolean } {
  const explicit = process.env.DSH_ACP_NODE?.trim();
  if (explicit) {
    // Same safe probe: only a confirmed plain node (valid semver) is `electron: false`; an Electron shell,
    // a failed probe, or any unrecognized output stays conservative so ELECTRON_RUN_AS_NODE is injected.
    const output = nodeProbe(explicit);
    const confirmedNode = output !== undefined && output !== 'electron' && parseVersion(output) !== undefined;
    return { command: explicit, electron: !confirmedNode };
  }
  if (lightNodeCache) return lightNodeCache;
  const system = findSystemNode();
  lightNodeCache = system
    ? { command: system, electron: false }
    : { command: process.execPath, electron: true };
  return lightNodeCache;
}

/**
 * The conversation identity-anchor tools. The `CORE` set is visible to every session; the `A2A` set
 * only appears while the session is running an A2A execution task, so an ordinary main session does
 * not pay their context cost. Both lists are defined once and reused by the stdio fallback.
 */
export const CORE_MCP_TOOLS = [
  { name: 'session_identity', description: '只读返回当前 ACP 会话身份：sessionId、默认宿主 defaultHost、以及 DSH origin。不返回任何凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: SESSION_BIND_TOOL, description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。originSessionId 与 sessionId 都由本会话自动锁定，不接受调用方传。host 省略时用默认宿主。',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } }, required: [], additionalProperties: false } },
  { name: CONVERSATION_SEND_TOOL, description: CONVERSATION_SEND_DESCRIPTION,
    inputSchema: conversationInputSchema(CONVERSATION_SEND_PARAMETERS) },
  { name: CONVERSATION_REPLY_TOOL, description: CONVERSATION_REPLY_DESCRIPTION,
    inputSchema: conversationInputSchema(CONVERSATION_REPLY_PARAMETERS) },
  { name: CONVERSATION_INBOX_TOOL, description: CONVERSATION_INBOX_DESCRIPTION,
    inputSchema: conversationInputSchema(CONVERSATION_INBOX_PARAMETERS) },
  { name: ROLE_RULES_TOOL.name, description: ROLE_RULES_TOOL.description,
    inputSchema: { type: 'object', properties: ROLE_RULES_TOOL.parameters, required: [...ROLE_RULES_TOOL.required], additionalProperties: false } },
  { name: 'room_create', description: ROOM_MCP_TOOL_DEFS[0].description, inputSchema: ROOM_MCP_TOOL_DEFS[0].inputSchema },
  { name: 'room_members', description: ROOM_MCP_TOOL_DEFS[1].description, inputSchema: conversationInputSchema(ROOM_MEMBERS_PARAMETERS) },
  { name: 'room_post', description: ROOM_MCP_TOOL_DEFS[2].description, inputSchema: conversationInputSchema(ROOM_POST_PARAMETERS) },
  { name: 'room_history', description: ROOM_MCP_TOOL_DEFS[3].description, inputSchema: conversationInputSchema(ROOM_HISTORY_PARAMETERS) },
  { name: SUBMIT_TOOL, description: SUBMIT_DESCRIPTION,
    inputSchema: { type: 'object', properties: { summary: { type: 'string', description: SUMMARY_DESCRIPTION } }, required: ['summary'], additionalProperties: false } },
] as const;

/** Only visible while the session is running an A2A execution task. */
export const A2A_MCP_TOOLS = [
  ...ticketMcpTools(),
  taskSubmitMcpTool(),
  ...HANDOFF_TOOLS.map(spec => ({ name: spec.name, description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: Object.keys(spec.parameters), additionalProperties: false } })),
] as const;

/** The full 12-tool catalogue, used for `tools/call` validation and when no A2A filter is supplied. */
const REVIEW_MCP_TOOLS = [...CORE_MCP_TOOLS, ...A2A_MCP_TOOLS] as const;

type McpContent = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Callbacks the HTTP endpoint uses to run the executor's tools in-process, without a second HTTP hop. */
export interface ReviewMcpHttpHandlers {
  /** Value returned as `defaultHost` by `session_identity`. */
  defaultHost?: string;
  /** DSH origin returned by `session_identity`. */
  origin?: string;
  runTicket?: (sessionId: string, tool: TicketTool, args: Record<string, unknown>) => Promise<string>;
  runTaskSubmit?: (sessionId: string, args: Record<string, unknown>) => Promise<string>;
  runHandoff?: (sessionId: string, tool: HandoffTool, args: Record<string, unknown>) => Promise<string>;
  runRoleRules?: (sessionId: string, args: { roleId: string; phase?: RoleRulesPhaseName }) => Promise<string>;
  /** Cross-session message; the sender is always the authenticated `sessionId`. */
  runConversationSend?: (sessionId: string, args: ConversationSendArgs) => Promise<string>;
  /** Reply to a cross-session message; routing and sender are derived by the gateway. */
  runConversationReply?: (sessionId: string, args: ConversationReplyArgs) => Promise<string>;
  /** Inbox query for the authenticated session on its default host. */
  runConversationInbox?: (sessionId: string, args: ConversationInboxArgs) => Promise<string>;
  /** One-tap host binding for the authenticated `sessionId`. */
  runSessionBind?: (sessionId: string, args: SessionBindArgs) => Promise<string>;
  /** Layer A room primitives; the sender is always the authenticated `sessionId`. */
  runRoom?: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
  /**
   * The Layer B coordinator tools, run in-process. Injected only when this host has a workbench; the
   * 11 tools are exposed only while the session is NOT running an A2A execution task.
   */
  runCoordinator?: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
  /** Per-session PM visibility for Layer B tools/list; execute is independently guarded by runCoordinator. */
  coordinatorPm?: (sessionId: string) => Promise<boolean>;
  /** Per-session allowed coordinator tools derived from `CapabilityPack[]`; takes precedence over `coordinatorPm`. */
  allowedCoordinatorTools?: (sessionId: string) => Promise<ReadonlySet<string>>;
  /** PM collaboration tools (`issue`, `pr`), resolved independently from Layer B coordinator tools. */
  runPm?: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
  /** Per-session allowed PM tools derived from `CapabilityPack('pm')`; never blocked by A2A worker status. */
  allowedPmTools?: (sessionId: string) => Promise<ReadonlySet<string>>;
  /** Whether the session is running an A2A execution task; `false` hides the ticket/handoff tools. */
  hasA2AExecution?: (sessionId: string) => boolean;
  /** False on hosts with inbound A2A disabled; hides and rejects the A2A-only submit tool. */
  allowSubmit?: boolean;
  /** Optional DSH Timeline bridge; exposes `timeline_*` tools only when enabled in the host session. */
  listTimelineTools?: (sessionId: string) => readonly McpBridgedToolDef[];
  runTimelineTool?: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>;
}

async function hostSecret(file: string): Promise<Buffer> {
  try { const value = Buffer.from((await readFile(file, 'utf8')).trim(), 'base64url'); if (value.length === 32) return value; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // Persisted so an ACP agent process that outlives a DSH restart keeps a valid token.
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const value = randomBytes(32), handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(value.toString('base64url')); } finally { await handle.close(); }
  return value;
}

const loopback = (address?: string) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

export class ReviewHandBack {
  /** Set while the A2A host is mounted. */
  host?: A2AHostControls;
  private constructor(private readonly secret: Buffer, private readonly workbench?: { url: string; token?: string }) {}

  static async open(secretFile: string, workbench?: { url: string; token?: string }): Promise<ReviewHandBack> {
    return new ReviewHandBack(await hostSecret(secretFile), workbench);
  }

  /** Hand the session's task back and let the gateway read it now; returns the agent-facing outcome. */
  async submit(sessionId: string, summary: string): Promise<string> {
    if (!this.host) throw new Error('A2A is not enabled on this DSH host');
    const result = await this.host.resubmit({ sessionId, summary });
    const refreshed = await this.refreshWorkbenchJob(result.jobId);
    return `已提交回工作流：任务 ${result.jobId ?? result.taskId} 生成新的结果版本，等待业务验收；作业目录清单中的 ${result.artifacts.length} 个产物已重新校验 sha256。`
      + (refreshed ? '' : '工作台会在网关收到回调后更新。');
  }

  /**
   * Auto-sync a failed A2A child session back to the A2A task and workbench after a human manually
   * retried it to completion in DSH. Trusted host-side recovery only.
   */
  async recoverFailed(sessionId: string, summary: string): ReturnType<A2AHostControls['resubmit']> {
    if (!this.host) throw new Error('A2A is not enabled on this DSH host');
    const result = await this.host.resubmit({ sessionId, summary, allowFailedRecovery: true });
    await this.refreshWorkbenchJob(result.jobId);
    return result;
  }

  private async refreshWorkbenchJob(jobId: string | undefined): Promise<boolean> {
    if (!this.workbench || !jobId) return false;
    // A webhook may already be on its way; this read only makes the new revision visible at once.
    const headers: Record<string, string> = this.workbench.token?.trim() ? { Authorization: `Bearer ${this.workbench.token}` } : {};
    try {
      const response = await fetch(new URL(`/workbench/tasks/${encodeURIComponent(jobId)}/refresh`, new URL(this.workbench.url).origin),
        { method: 'POST', headers, signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      return response.ok;
    } catch {
      /* The stored snapshot stays authoritative. */
      return false;
    }
  }

  private token(sessionId: string): string { return createHmac('sha256', this.secret).update(sessionId).digest('base64url'); }

  /**
   * The MCP server entry for one session; the token only acts for that session. HTTP-capable agents get a
   * stateless Streamable HTTP endpoint (no child process); everything else gets the light stdio fallback.
   *
   * Transport priority: an explicit `transport`/`ONEAGENTS_REVIEW_MCP_TRANSPORT` (`http`|`stdio`) always wins.
   * Otherwise (`auto`), a negotiated `mcpCapabilities.http` is authoritative — `true` selects HTTP and `false`
   * forces stdio. Only when the capability is unknown does `agent` (exact built-in / explicit allowlist) decide.
   */
  mcpServer(sessionId: string, origin: string, options: {
    agent?: string;
    transport?: ReviewMcpTransport;
    mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean };
    defaultHost?: string;
    /** Present only when this session may see the Layer B coordinator tools (not running an A2A task). */
    coordinator?: { url: string };
    /** PM collaboration tools loopback callback; injected even for active A2A Worker sessions. */
    pm?: { url: string };
    /** Layer A rooms remain available while a task runs; the URL is injected whenever the host has rooms. */
    room?: { url: string };
    /** Optional DSH Timeline loopback callback for the stdio fallback. */
    timeline?: { url: string };
  } = {}): McpServer {
    const transport = options.transport ?? normalizeTransport(process.env.ONEAGENTS_REVIEW_MCP_TRANSPORT);
    const http = transport === 'http' || (transport === 'auto' && autoUsesHttp(options));
    if (http) {
      return { type: 'http', name: CONVERSATION_MCP_SERVER_NAME, url: new URL(REVIEW_MCP_HTTP_PATH, origin).href,
        headers: [
          { name: 'Authorization', value: `Bearer ${this.token(sessionId)}` },
          { name: 'X-Oneagents-Session', value: sessionId },
        ] };
    }
    const node = resolveLightNode();
    const a2aEnabled = Boolean(this.host);
    const sessionHost = options.defaultHost?.trim() || process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
    // The caps keep even a fallback process small; ELECTRON_RUN_AS_NODE only matters for the Electron shell.
    return { name: CONVERSATION_MCP_SERVER_NAME, command: node.command,
      args: ['--max-semi-space-size=4', '--max-old-space-size=64', MCP_SCRIPT], env: [
        ...(node.electron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []),
        ...(a2aEnabled ? [{ name: 'ONEAGENTS_REVIEW_URL', value: new URL(REVIEW_SUBMIT_PATH, origin).href }] : []),
        ...(a2aEnabled ? [{ name: 'ONEAGENTS_TICKET_URL', value: new URL(TICKET_PATH, origin).href }] : []),
        ...(a2aEnabled ? [{ name: 'ONEAGENTS_TASK_SUBMIT_URL', value: new URL(TASK_SUBMIT_PATH, origin).href }] : []),
        ...(a2aEnabled ? [{ name: 'ONEAGENTS_HANDOFF_URL', value: new URL(HANDOFF_PATH, origin).href }] : []),
        { name: 'ONEAGENTS_ROLE_RULES_URL', value: new URL(ROLE_RULES_PATH, origin).href },
        { name: 'ONEAGENTS_CONVERSATION_SEND_URL', value: new URL(CONVERSATION_SEND_PATH, origin).href },
        { name: 'ONEAGENTS_CONVERSATION_REPLY_URL', value: new URL(CONVERSATION_REPLY_PATH, origin).href },
        { name: 'ONEAGENTS_CONVERSATION_INBOX_URL', value: new URL(CONVERSATION_INBOX_PATH, origin).href },
        { name: 'ONEAGENTS_SESSION_BIND_URL', value: new URL(SESSION_BIND_PATH, origin).href },
        ...(options.coordinator ? [{ name: 'ONEAGENTS_COORDINATOR_URL', value: options.coordinator.url }] : []),
        ...(options.pm ? [{ name: 'ONEAGENTS_PM_URL', value: options.pm.url }] : []),
        ...(options.room ? [{ name: 'ONEAGENTS_ROOM_URL', value: options.room.url }] : []),
        ...(options.timeline ? [{ name: 'ONEAGENTS_TIMELINE_URL', value: options.timeline.url }] : []),
        { name: 'ONEAGENTS_REVIEW_SESSION', value: sessionId },
        { name: 'ONEAGENTS_REVIEW_TOKEN', value: this.token(sessionId) },
        { name: 'ONEAGENTS_SESSION_HOST', value: sessionHost },
        { name: 'ONEAGENTS_DSH_ORIGIN', value: origin },
      ] };
  }

  /** A loopback call from the MCP server, checked against its session's token; replies itself and returns nothing when refused. */
  private async authorized(req: IncomingMessage, reply: (status: number, body: unknown) => void): Promise<{ sessionId: string; body: Record<string, unknown> } | undefined> {
    if (req.method !== 'POST') return void reply(405, { error: 'Method not allowed' });
    if (!loopback(req.socket.remoteAddress) || req.headers.origin) return void reply(403, { error: 'Forbidden' });
    const sessionId = req.headers['x-oneagents-session'], authorization = req.headers.authorization;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || !authorization?.startsWith('Bearer ')) return void reply(401, { error: 'Unauthorized' });
    const expected = Buffer.from(this.token(sessionId)), given = Buffer.from(authorization.slice(7));
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return void reply(401, { error: 'Unauthorized' });
    try {
      let body = '';
      for await (const chunk of req) { body += String(chunk); if (body.length > 96 * 1024) throw new Error('too large'); }
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return { sessionId, body: parsed as Record<string, unknown> };
    } catch { return void reply(400, { error: 'Invalid request' }); }
  }

  /** Loopback callback from the MCP server. */
  readonly handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = replier(res), call = await this.authorized(req, reply);
    if (!call) return;
    const { sessionId } = call, summary = call.body.summary;
    if (typeof summary !== 'string') return reply(400, { error: 'summary must be a string' });
    try { reply(200, { text: await this.submit(sessionId, summary) }); }
    catch (error) {
      const code = (error as { code?: unknown }).code;
      reply(typeof code === 'string' ? 409 : 500, { error: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {}) });
    }
  };

  /** The MCP server's ticket tools for its session; `run` is the same call DSH's native tools make. */
  ticketHandler(run: (sessionId: string, tool: TicketTool, args: Record<string, unknown>) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      const tool = TICKET_TOOL_SPECS.find(spec => spec.name === call.body.tool)?.name;
      if (!tool) return reply(400, { error: 'Unknown ticket tool or invalid arguments' });
      const parsed = validateTicketArguments(tool, call.body.arguments ?? {});
      if (!parsed.ok) return reply(400, { error: 'error' in parsed ? parsed.error : 'invalid arguments' });
      try { reply(200, { text: await run(call.sessionId, tool, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** Loopback callback for the lightweight `task_submit` tool (`explicit_submit` / `waiting` / `blocked`). */
  taskSubmitHandler(run: (sessionId: string, args: Record<string, unknown>) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== TASK_SUBMIT_TOOL) return reply(400, { error: 'Unknown task submit tool or invalid arguments' });
      const parsed = validateTaskSubmitArguments(call.body.arguments ?? {});
      if (!parsed.ok) return reply(400, { error: 'error' in parsed ? parsed.error : 'invalid arguments' });
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** Read-only role rules for this session. `run` loads them from the session workspace, never from a caller-supplied root. */
  roleRulesHandler(run: (sessionId: string, args: { roleId: string; phase?: RoleRulesPhaseName }) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== ROLE_RULES_TOOL.name) return reply(400, { error: 'Unknown role rules tool or invalid arguments' });
      const parsed = roleRulesArguments(call.body.arguments ?? {});
      if ('error' in parsed) return reply(400, { error: parsed.error });
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** The MCP server's handoff tool for its session; it proposes the next hop and never dispatches it. */
  handoffHandler(run: (sessionId: string, tool: HandoffTool, args: Record<string, unknown>) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      const tool = HANDOFF_TOOLS.find(spec => spec.name === call.body.tool)?.name, args = call.body.arguments ?? {};
      if (!tool || typeof args !== 'object' || Array.isArray(args)) return reply(400, { error: 'Unknown handoff tool or invalid arguments' });
      try { reply(200, { text: await run(call.sessionId, tool, args as Record<string, unknown>) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /**
   * The stdio fallback's `conversation_send`. The sender identity is the HMAC-authenticated session;
   * the callback always receives that session id, never a caller-supplied one.
   */
  conversationSendHandler(run: (sessionId: string, args: ConversationSendArgs) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== CONVERSATION_SEND_TOOL) return reply(400, { error: 'Unknown conversation tool or invalid arguments' });
      const parsed = conversationSendArguments(call.body.arguments ?? {});
      if ('error' in parsed) return reply(400, { error: parsed.error });
      // This loopback endpoint only owns the SEND runner. A reply is routed by the MCP client to the
      // reply endpoint (same validation), so accepting one here would drop its target on the floor.
      if (conversationSendRoute(parsed.value).kind === 'reply') {
        return reply(400, { error: 'replyToMessageId must be sent to the conversation reply endpoint' });
      }
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** Reply routing comes only from the authenticated session and the referenced message. */
  conversationReplyHandler(run: (sessionId: string, args: ConversationReplyArgs) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== CONVERSATION_REPLY_TOOL) return reply(400, { error: 'Unknown conversation tool or invalid arguments' });
      const parsed = conversationReplyArguments(call.body.arguments ?? {});
      if ('error' in parsed) return reply(400, { error: parsed.error });
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** Inbox identity and host come only from the authenticated session. */
  conversationInboxHandler(run: (sessionId: string, args: ConversationInboxArgs) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== CONVERSATION_INBOX_TOOL) return reply(400, { error: 'Unknown conversation tool or invalid arguments' });
      const parsed = conversationInboxArguments(call.body.arguments ?? {});
      if ('error' in parsed) return reply(400, { error: parsed.error });
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /**
   * The stdio fallback's `session_bind`. Both ids are the authenticated session; only the optional
   * host comes from the caller.
   */
  sessionBindHandler(run: (sessionId: string, args: SessionBindArgs) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool !== SESSION_BIND_TOOL) return reply(400, { error: 'Unknown bind tool or invalid arguments' });
      const parsed = sessionBindArguments(call.body.arguments ?? {});
      if ('error' in parsed) return reply(400, { error: parsed.error });
      try { reply(200, { text: await run(call.sessionId, parsed.value) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** The stdio fallback's Layer B coordinator tools; `run` is the same executor the native/HTTP surfaces use. */
  coordinatorHandler(run: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>,
    options: {
      blocked?: (sessionId: string) => boolean;
      isPm?: (sessionId: string) => Promise<boolean>;
      allowedTools?: (sessionId: string) => Promise<ReadonlySet<string>>;
    } = {}) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool === '__coordinator_visibility__') {
        if (options.blocked?.(call.sessionId)) {
          return reply(200, { text: JSON.stringify({ pm: false, tools: [] }) });
        }
        if (options.allowedTools) {
          try {
            const allowed = await options.allowedTools(call.sessionId);
            const tools = COORDINATOR_TOOL_NAMES.filter(name => allowed.has(name));
            return reply(200, { text: JSON.stringify({ pm: tools.length === COORDINATOR_TOOL_NAMES.length, tools }) });
          } catch {
            return reply(200, { text: JSON.stringify({ pm: false, tools: [] }) });
          }
        }
        const pm = (await options.isPm?.(call.sessionId)) === true;
        return reply(200, { text: JSON.stringify({ pm, tools: pm ? [...COORDINATOR_TOOL_NAMES] : [] }) });
      }
      // M3: a session that is itself running an A2A task can never use the Layer B surface.
      if (options.blocked?.(call.sessionId)) {
        return reply(403, { error: 'a2a_execution_in_progress', message: 'A2A 执行中的子工位不能调用协调者工具（Layer B）' });
      }
      const tool = call.body.tool, args = call.body.arguments ?? {};
      if (typeof tool !== 'string' || !COORDINATOR_TOOL_NAMES.includes(tool as never) || typeof args !== 'object' || Array.isArray(args)) {
        return reply(400, { error: 'Unknown coordinator tool or invalid arguments' });
      }
      try { reply(200, { text: await run(call.sessionId, tool, args as Record<string, unknown>) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /** The stdio fallback's PM collaboration tools (`issue`, `pr`); independent of Layer B coordinator gating. */
  pmHandler(
    run: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>,
    options: { allowedTools?: (sessionId: string) => Promise<ReadonlySet<string>> } = {},
  ) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      if (call.body.tool === '__pm_visibility__') {
        if (options.allowedTools) {
          try {
            const allowed = await options.allowedTools(call.sessionId);
            const tools = PM_TOOL_NAMES.filter(name => allowed.has(name));
            return reply(200, { text: JSON.stringify({ tools }) });
          } catch {
            return reply(200, { text: JSON.stringify({ tools: [] }) });
          }
        }
        return reply(200, { text: JSON.stringify({ tools: [...PM_TOOL_NAMES] }) });
      }
      const tool = call.body.tool, args = call.body.arguments ?? {};
      if (typeof tool !== 'string' || !PM_TOOL_NAMES.includes(tool as never) || typeof args !== 'object' || Array.isArray(args)) {
        return reply(400, { error: 'Unknown PM tool or invalid arguments' });
      }
      const validated = validatePmArguments(tool, args);
      if ('error' in validated) return reply(400, { error: validated.error });
      try { reply(200, { text: await run(call.sessionId, tool, validated.value) }); }
      catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const status = pmErrorHttpStatus(code);
        reply(status, { error: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {}) });
      }
    };
  }

  /** The stdio fallback's Layer A room tools; same authenticated session boundary as conversation send. */
  roomHandler(run: (sessionId: string, tool: string, args: Record<string, unknown>) => Promise<string>) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      const tool = call.body.tool, args = call.body.arguments ?? {};
      if (typeof tool !== 'string' || !ROOM_TOOL_NAMES.includes(tool as never) || typeof args !== 'object' || Array.isArray(args)) {
        return reply(400, { error: 'Unknown room tool or invalid arguments' });
      }
      try { reply(200, { text: await run(call.sessionId, tool, args as Record<string, unknown>) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /**
   * The stdio fallback's DSH Timeline bridge endpoint; same authenticated session boundary.
   * `__timeline_list__` returns the session's live allowlisted `timeline_*` definitions (empty when
   * DSH Timeline is disabled on the host); any other call executes one allowlisted Timeline tool.
   */
  timelineHandler(bridge: DshTimelineBridge, options?: { isPm?: (sessionId: string) => Promise<boolean> }) {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      const tool = call.body.tool, args = call.body.arguments ?? {};
      const isPm = options?.isPm ? await options.isPm(call.sessionId).catch(() => false) : false;
      if (tool === '__timeline_list__') {
        if (isPm) return reply(200, { text: JSON.stringify({ tools: [] }) });
        try { return reply(200, { text: JSON.stringify({ tools: bridge.listTools(call.sessionId) }) }); }
        catch { return reply(200, { text: JSON.stringify({ tools: [] }) }); }
      }
      if (!isDshTimelineToolName(tool) || typeof args !== 'object' || args === null || Array.isArray(args)) {
        return reply(400, { error: 'Unknown timeline tool or invalid arguments' });
      }
      if (isPm) return reply(403, { error: PM_TIMELINE_DISABLED_ERROR });
      try { reply(200, { text: await bridge.callTool(call.sessionId, tool, args as Record<string, unknown>) }); }
      catch (error) { reply(409, { error: error instanceof Error ? error.message : String(error) }); }
    };
  }

  /**
   * Stateless Streamable HTTP JSON-RPC endpoint for HTTP-capable ACP agents. Same security contract as the
   * loopback callbacks (`authorized`): POST only, loopback, no `Origin`, per-session HMAC bearer, 96 KiB cap.
   * Tool calls run in-process through the passed handlers — no second HTTP hop. Unknown methods (including an
   * agent's `server/discover` probe) return a standard JSON-RPC -32601, never a 500.
   */
  mcpHttpHandler(handlers: ReviewMcpHttpHandlers = {}) {
    const defaultHost = handlers.defaultHost?.trim() || process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
    const origin = handlers.origin ?? '';
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const reply = replier(res), call = await this.authorized(req, reply);
      if (!call) return;
      const { sessionId, body } = call, id = body.id, method = body.method;
      // Any notification (no `id`) — `notifications/initialized` and friends — is acknowledged empty.
      if (id === undefined) { res.writeHead(202, { 'Cache-Control': 'no-store' }); res.end(); return; }
      const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params as Record<string, unknown> : {};
      const send = (result: unknown) => reply(200, { jsonrpc: '2.0', id, result });
      const fail = (code: number, message: string) => reply(200, { jsonrpc: '2.0', id, error: { code, message } });
      if (method === 'initialize') {
        return send({
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: CONVERSATION_MCP_SERVER_NAME, version: '1.0.0' },
        });
      }
      if (method === 'ping') return send({});
      if (method === 'tools/list') {
        // An ordinary main session sees only the identity-anchor core; the ticket/handoff tools
        // appear only while the session is running an A2A execution task. When the host cannot
        // tell (no callback), the full 12-tool catalogue is returned for compatibility.
        const a2aToolsVisible = !handlers.hasA2AExecution || handlers.hasA2AExecution(sessionId) !== false;
        const coreTools = handlers.allowSubmit === false
          ? CORE_MCP_TOOLS.filter(tool => tool.name !== SUBMIT_TOOL)
          : CORE_MCP_TOOLS;
        // Layer B coordinator tools: only when injected AND the session is NOT running an A2A task.
        // Per-session visibility is driven by `CapabilityPack[]` (`allowedCoordinatorTools`), with
        // legacy `coordinatorPm` boolean fallback for callers that only supply a PM predicate.
        let pmChecked = false;
        let isPm = false;
        const checkPm = async (): Promise<boolean> => {
          if (pmChecked) return isPm;
          pmChecked = true;
          if (!handlers.coordinatorPm) return false;
          try { isPm = await handlers.coordinatorPm(sessionId); }
          catch { isPm = false; }
          return isPm;
        };
        let allowedCoordinator: ReadonlySet<string> = new Set();
        if (handlers.runCoordinator && !(handlers.hasA2AExecution?.(sessionId) ?? false)) {
          try {
            if (handlers.allowedCoordinatorTools) {
              allowedCoordinator = await handlers.allowedCoordinatorTools(sessionId);
            } else if (await checkPm()) {
              allowedCoordinator = new Set(COORDINATOR_TOOL_NAMES);
            }
          } catch {
            allowedCoordinator = new Set();
          }
        }
        const coordinatorTools = allowedCoordinator.size > 0
          ? coordinatorMcpTools().filter(tool => allowedCoordinator.has(tool.name))
          : [];
        // PM collaboration tools (`issue`, `pr`): resolved independently of coordinator delegation
        // so active A2A Worker sessions still receive `issue`/`pr` without opening Layer B.
        let allowedPm: ReadonlySet<string> = new Set();
        if (handlers.runPm) {
          try {
            allowedPm = handlers.allowedPmTools
              ? await handlers.allowedPmTools(sessionId)
              : new Set(PM_TOOL_NAMES);
          } catch {
            allowedPm = new Set();
          }
        }
        const pmTools = allowedPm.size > 0
          ? pmMcpTools().filter(tool => allowedPm.has(tool.name))
          : [];
        let timelineTools: readonly McpBridgedToolDef[] = [];
        if (handlers.listTimelineTools) {
          try {
            const candidate = handlers.listTimelineTools(sessionId);
            timelineTools = candidate.length > 0 && await checkPm() ? [] : candidate;
          } catch { timelineTools = []; }
        }
        return send({ tools: [...(a2aToolsVisible ? [...coreTools, ...A2A_MCP_TOOLS] : coreTools), ...coordinatorTools, ...pmTools, ...timelineTools] });
      }
      if (method === 'tools/call') {
        const name = params.name;
        // Validate against the full catalogue so an old cached client that calls a hidden
        // ticket/handoff tool still gets the existing explicit error instead of a protocol fault.
        if (typeof name !== 'string'
          || (!REVIEW_MCP_TOOLS.some(tool => tool.name === name)
            && !COORDINATOR_TOOL_NAMES.includes(name as never)
            && !PM_TOOL_NAMES.includes(name as never)
            && !DSH_TIMELINE_TOOL_NAMES.includes(name as never))) {
          return fail(-32602, `Unknown tool: ${String(name)}`);
        }
        return send(await this.callHttpTool(sessionId, name, params.arguments, { handlers, defaultHost, origin }));
      }
      return fail(-32601, `Method not found: ${method}`);
    };
  }

  /** Runs one tool call for the HTTP endpoint, returning MCP `{ content }` / `{ isError }` exactly like review-mcp.ts. */
  private async callHttpTool(
    sessionId: string,
    name: string,
    rawArgs: unknown,
    context: { handlers: ReviewMcpHttpHandlers; defaultHost: string; origin: string },
  ): Promise<McpContent> {
    const { handlers, defaultHost, origin } = context;
    const text = (value: string): McpContent => ({ content: [{ type: 'text', text: value }] });
    const failure = (message: string): McpContent => ({ content: [{ type: 'text', text: message }], isError: true });
    const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
    if (name === 'session_identity') return text(JSON.stringify({ sessionId, defaultHost, origin }));
    if (name === CONVERSATION_SEND_TOOL) {
      const parsed = conversationSendArguments(rawArgs);
      if ('error' in parsed) return failure(parsed.error);
      // PR-T6: one tool name, two gateway paths. A reply must reach the reply runner (and its
      // authenticated `fromSessionId + fromHost`), never the send runner with a missing target.
      const route = conversationSendRoute(parsed.value);
      if (route.kind === 'reply') {
        if (!handlers.runConversationReply) return failure('This MCP server was started without its DSH session binding');
        try { return text(await handlers.runConversationReply(sessionId, route.args)); }
        catch (error) { return failure(message(error)); }
      }
      if (!handlers.runConversationSend) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runConversationSend(sessionId, route.args)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === CONVERSATION_REPLY_TOOL) {
      const parsed = conversationReplyArguments(rawArgs);
      if ('error' in parsed) return failure(parsed.error);
      if (!handlers.runConversationReply) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runConversationReply(sessionId, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === CONVERSATION_INBOX_TOOL) {
      const parsed = conversationInboxArguments(rawArgs);
      if ('error' in parsed) return failure(parsed.error);
      if (!handlers.runConversationInbox) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runConversationInbox(sessionId, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === SESSION_BIND_TOOL) {
      const parsed = sessionBindArguments(rawArgs);
      if ('error' in parsed) return failure(parsed.error);
      if (!handlers.runSessionBind) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runSessionBind(sessionId, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === SUBMIT_TOOL) {
      const summary = (rawArgs as { summary?: unknown } | undefined)?.summary;
      if (typeof summary !== 'string' || !summary.trim()) return failure('summary is required');
      if (handlers.allowSubmit === false) return failure('A2A is not enabled on this DSH host');
      try { return text(await this.submit(sessionId, summary)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === ROLE_RULES_TOOL.name) {
      const parsed = roleRulesArguments(rawArgs);
      if ('error' in parsed) return failure(parsed.error);
      if (!handlers.runRoleRules) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runRoleRules(sessionId, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (ROOM_TOOL_NAMES.includes(name as never)) {
      if (!handlers.runRoom) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runRoom(sessionId, name, (rawArgs ?? {}) as Record<string, unknown>)); }
      catch (error) { return failure(message(error)); }
    }
    if (COORDINATOR_TOOL_NAMES.includes(name as never)) {
      // M3: fail closed for a session that is currently executing an A2A task; never touch the gateway.
      if (handlers.hasA2AExecution?.(sessionId)) return failure('A2A 执行中的子工位不能调用协调者工具（Layer B）');
      if (!handlers.runCoordinator) return failure('This MCP server was started without its DSH session binding');
      if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) return failure('arguments must be an object');
      try { return text(await handlers.runCoordinator(sessionId, name, (rawArgs ?? {}) as Record<string, unknown>)); }
      catch (error) { return failure(message(error)); }
    }
    if (PM_TOOL_NAMES.includes(name as never)) {
      if (!handlers.runPm) return failure('This MCP server was started without its DSH session binding');
      const validated = validatePmArguments(name, rawArgs);
      if ('error' in validated) return failure(validated.error);
      try { return text(await handlers.runPm(sessionId, name, validated.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (isDshTimelineToolName(name)) {
      if (handlers.coordinatorPm && await handlers.coordinatorPm(sessionId).catch(() => false)) {
        return failure(PM_TIMELINE_DISABLED_ERROR);
      }
      if (!handlers.runTimelineTool) return failure('DSH Timeline is not enabled on this host');
      if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) return failure('arguments must be an object');
      try { return text(await handlers.runTimelineTool(sessionId, name, (rawArgs ?? {}) as Record<string, unknown>)); }
      catch (error) { return failure(message(error)); }
    }
    const args = rawArgs ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) return failure('arguments must be an object');
    if (TICKET_TOOL_SPECS.some(spec => spec.name === name)) {
      if (!handlers.runTicket) return failure('This MCP server was started without its DSH session binding');
      const parsed = validateTicketArguments(name, args);
      if (!parsed.ok) return failure('error' in parsed ? parsed.error : 'invalid arguments');
      try { return text(await handlers.runTicket(sessionId, name as TicketTool, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (name === TASK_SUBMIT_TOOL) {
      if (!handlers.runTaskSubmit) return failure('This MCP server was started without its DSH session binding');
      const parsed = validateTaskSubmitArguments(args);
      if (!parsed.ok) return failure('error' in parsed ? parsed.error : 'invalid arguments');
      try { return text(await handlers.runTaskSubmit(sessionId, parsed.value)); }
      catch (error) { return failure(message(error)); }
    }
    if (HANDOFF_TOOLS.some(spec => spec.name === name)) {
      if (!handlers.runHandoff) return failure('This MCP server was started without its DSH session binding');
      try { return text(await handlers.runHandoff(sessionId, name as HandoffTool, args as Record<string, unknown>)); }
      catch (error) { return failure(message(error)); }
    }
    return failure(`Unknown tool: ${name}`);
  }
}

function pmErrorHttpStatus(code: unknown): number {
  switch (code) {
    case 'PM_ROLE_FORBIDDEN':
    case 'PM_SCOPE_FORBIDDEN':
      return 403;
    case 'PM_NOT_FOUND':
      return 404;
    case 'PM_REVISION_CONFLICT':
    case 'PM_IDEMPOTENCY_CONFLICT':
    case 'PM_INVALID_STATE':
    case 'PM_LINK_CYCLE':
      return 409;
    case 'PM_SUMMARY_TOO_LARGE':
    case 'PM_BODY_TOO_LARGE':
      return 413;
    case 'PM_SCOPE_UNREGISTERED':
      return 400;
    case 'PM_INDEX_UNAVAILABLE':
      return 422;
    default:
      return 409;
  }
}

const replier = (res: ServerResponse) => (status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body));
};
