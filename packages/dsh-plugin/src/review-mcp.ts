/**
 * MCP server (stdio, newline-delimited JSON-RPC) that an ACP agent starts for a session: the identity
 * anchor (`session_identity` / `session_bind` / `conversation_send`), the hand-back of a taken-over A2A
 * session, and the executor's ticket tools. It holds no authority of its own: each call is forwarded to
 * the DSH host bound to this session. The tool list and semantics mirror `review.ts` exactly.
 */
import { createInterface } from 'node:readline';
import {
  CONVERSATION_INBOX_TOOL,
  CONVERSATION_REPLY_TOOL,
  CONVERSATION_SEND_TOOL,
  CONVERSATION_MCP_SERVER_NAME,
  CORE_MCP_TOOLS,
  SESSION_BIND_TOOL,
  SUBMIT_TOOL,
  conversationInboxArguments,
  conversationReplyArguments,
  conversationSendArguments,
  conversationSendRoute,
  negotiateProtocolVersion,
  sessionBindArguments,
} from './review.js';
import { HANDOFF_TOOLS } from './handoff-spec.js';
import { ROLE_RULES_TOOL, roleRulesArguments } from './role-rules-spec.js';
import { TICKET_TOOL_SPECS, ticketMcpTools, validateTicketArguments } from './ticket-spec.js';
import { TASK_SUBMIT_TOOL, taskSubmitMcpTool, validateTaskSubmitArguments } from './explicit-submit-spec.js';
import { COORDINATOR_TOOL_NAMES, coordinatorMcpTools } from './coordinator-spec.js';
import { PM_TOOL_NAMES, pmMcpTools, validatePmArguments } from './pm-spec.js';
import { ROOM_TOOL_NAMES } from './room-tools.js';
import { isDshTimelineToolName, type McpBridgedToolDef } from './timeline-bridge.js';

const url = process.env.ONEAGENTS_REVIEW_URL, ticketUrl = process.env.ONEAGENTS_TICKET_URL, taskSubmitUrl = process.env.ONEAGENTS_TASK_SUBMIT_URL, handoffUrl = process.env.ONEAGENTS_HANDOFF_URL, roleRulesUrl = process.env.ONEAGENTS_ROLE_RULES_URL;
const conversationSendUrl = process.env.ONEAGENTS_CONVERSATION_SEND_URL;
const conversationReplyUrl = process.env.ONEAGENTS_CONVERSATION_REPLY_URL;
const conversationInboxUrl = process.env.ONEAGENTS_CONVERSATION_INBOX_URL;
const sessionBindUrl = process.env.ONEAGENTS_SESSION_BIND_URL;
const coordinatorUrl = process.env.ONEAGENTS_COORDINATOR_URL;
const pmUrl = process.env.ONEAGENTS_PM_URL;
const roomUrl = process.env.ONEAGENTS_ROOM_URL;
const timelineUrl = process.env.ONEAGENTS_TIMELINE_URL;
const session = process.env.ONEAGENTS_REVIEW_SESSION, token = process.env.ONEAGENTS_REVIEW_TOKEN;
const defaultHost = process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
const origin = process.env.ONEAGENTS_DSH_ORIGIN ?? '';
const identity = { sessionId: session ?? '', defaultHost, origin };
// Reuse the host catalogue verbatim so native, HTTP MCP and stdio MCP cannot drift.
const coreTools = CORE_MCP_TOOLS.filter(tool => {
  if (tool.name === CONVERSATION_SEND_TOOL) return Boolean(conversationSendUrl);
  if (tool.name === CONVERSATION_REPLY_TOOL) return Boolean(conversationReplyUrl);
  if (tool.name === CONVERSATION_INBOX_TOOL) return Boolean(conversationInboxUrl);
  if (tool.name === SESSION_BIND_TOOL) return Boolean(sessionBindUrl);
  if (tool.name === SUBMIT_TOOL) return Boolean(url);
  if (tool.name === 'role_rules_get') return Boolean(roleRulesUrl);
  if (ROOM_TOOL_NAMES.includes(tool.name as never)) return Boolean(roomUrl);
  return true;
});
const tools = [
  ...coreTools,
  ...(ticketUrl ? ticketMcpTools() : []),
  ...(taskSubmitUrl || ticketUrl ? [taskSubmitMcpTool()] : []),
  ...(handoffUrl ? HANDOFF_TOOLS.map(spec => ({ name: spec.name, description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: Object.keys(spec.parameters), additionalProperties: false } })) : []),
  // Layer B coordinator tools appear only when the host injected their loopback endpoint, i.e. the
  // session is not itself running an A2A execution task. tools/list additionally asks the host whether
  // this session has a frozen PM stamp; tools/call still validates against the full catalogue.
  ...(coordinatorUrl ? coordinatorMcpTools() : []),
  // PM collaboration tools (`issue`, `pr`) are injected independently of coordinator delegation,
  // so active A2A Worker sessions still see them without opening Layer B tools.
  ...(pmUrl ? pmMcpTools() : []),
];

async function visibleTools() {
  let base = tools;
  if (coordinatorUrl) {
    try {
      const reply = await postJson(coordinatorUrl, { tool: '__coordinator_visibility__', arguments: {} });
      if (reply.isError) base = tools.filter(tool => !COORDINATOR_TOOL_NAMES.includes(tool.name as never));
      else {
        const view = JSON.parse(reply.content[0]?.text ?? '{}') as { pm?: boolean; tools?: unknown };
        if (Array.isArray(view.tools)) {
          const allowed = new Set(view.tools.filter((item): item is string => typeof item === 'string'));
          base = tools.filter(tool => !COORDINATOR_TOOL_NAMES.includes(tool.name as never) || allowed.has(tool.name));
        } else if (view.pm !== true) {
          base = tools.filter(tool => !COORDINATOR_TOOL_NAMES.includes(tool.name as never));
        }
      }
    } catch {
      base = tools.filter(tool => !COORDINATOR_TOOL_NAMES.includes(tool.name as never));
    }
  }
  if (pmUrl) {
    try {
      const reply = await postJson(pmUrl, { tool: '__pm_visibility__', arguments: {} });
      if (reply.isError) base = base.filter(tool => !PM_TOOL_NAMES.includes(tool.name as never));
      else {
        const view = JSON.parse(reply.content[0]?.text ?? '{}') as { tools?: unknown };
        if (Array.isArray(view.tools)) {
          const allowed = new Set(view.tools.filter((item): item is string => typeof item === 'string'));
          base = base.filter(tool => !PM_TOOL_NAMES.includes(tool.name as never) || allowed.has(tool.name));
        } else {
          base = base.filter(tool => !PM_TOOL_NAMES.includes(tool.name as never));
        }
      }
    } catch {
      base = base.filter(tool => !PM_TOOL_NAMES.includes(tool.name as never));
    }
  }
  if (!timelineUrl) return base;
  try {
    const reply = await postJson(timelineUrl, { tool: '__timeline_list__', arguments: {} });
    if (reply.isError) return base;
    const view = JSON.parse(reply.content[0]?.text ?? '{}') as { tools?: McpBridgedToolDef[] };
    const bridged = Array.isArray(view.tools) ? view.tools.filter(item => item && isDshTimelineToolName(item.name)) : [];
    return bridged.length ? [...base, ...bridged] : base;
  } catch {
    return base;
  }
}

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

async function postJson(target: string, body: unknown): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  if (!session || !token) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
  try {
    const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Oneagents-Session': session },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const parsed = await response.json() as { text?: string; error?: string };
    return response.ok ? { content: [{ type: 'text', text: parsed.text ?? '' }] } : { content: [{ type: 'text', text: parsed.error ?? `HTTP ${response.status}` }], isError: true };
  } catch (error) {
    return { content: [{ type: 'text', text: `DSH host unreachable: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
  }
}

async function call(name: string, args: unknown): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }> {
  if (name === 'session_identity') return { content: [{ type: 'text', text: JSON.stringify(identity) }] };
  if (COORDINATOR_TOOL_NAMES.includes(name as never)) {
    if (!coordinatorUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      return { content: [{ type: 'text', text: 'arguments must be an object' }], isError: true };
    }
    return postJson(coordinatorUrl, { tool: name, arguments: args ?? {} });
  }
  if (PM_TOOL_NAMES.includes(name as never)) {
    const validated = validatePmArguments(name, args);
    if ('error' in validated) return { content: [{ type: 'text', text: validated.error }], isError: true };
    if (!pmUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(pmUrl, { tool: name, arguments: validated.value });
  }
  if (ROOM_TOOL_NAMES.includes(name as never)) {
    if (!roomUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(roomUrl, { tool: name, arguments: args ?? {} });
  }
  if (isDshTimelineToolName(name)) {
    if (!timelineUrl) return { content: [{ type: 'text', text: 'DSH Timeline is not enabled on this host' }], isError: true };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      return { content: [{ type: 'text', text: 'arguments must be an object' }], isError: true };
    }
    return postJson(timelineUrl, { tool: name, arguments: args ?? {} });
  }
  if (name === CONVERSATION_SEND_TOOL) {
    const parsed = conversationSendArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    // PR-T6: the unified entry routes a reply to the reply endpoint (and its own validation), so the
    // sender identity and threadId are derived exactly as a direct conversation_reply call would.
    const route = conversationSendRoute(parsed.value);
    if (route.kind === 'reply') {
      if (!conversationReplyUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
      return postJson(conversationReplyUrl, { tool: CONVERSATION_REPLY_TOOL, arguments: route.args });
    }
    if (!conversationSendUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(conversationSendUrl, { tool: name, arguments: route.args });
  }
  if (name === CONVERSATION_REPLY_TOOL) {
    const parsed = conversationReplyArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    if (!conversationReplyUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(conversationReplyUrl, { tool: name, arguments: parsed.value });
  }
  if (name === CONVERSATION_INBOX_TOOL) {
    const parsed = conversationInboxArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    if (!conversationInboxUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(conversationInboxUrl, { tool: name, arguments: parsed.value });
  }
  if (name === SESSION_BIND_TOOL) {
    const parsed = sessionBindArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    if (!sessionBindUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(sessionBindUrl, { tool: name, arguments: parsed.value });
  }
  const summary = (args as { summary?: unknown } | undefined)?.summary;
  if (name === SUBMIT_TOOL && (typeof summary !== 'string' || !summary.trim())) return { content: [{ type: 'text', text: 'summary is required' }], isError: true };
  if (name === ROLE_RULES_TOOL.name) {
    const parsed = roleRulesArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    if (!roleRulesUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(roleRulesUrl, { tool: name, arguments: parsed.value });
  }
  const handoff = HANDOFF_TOOLS.some(spec => spec.name === name);
  if (TICKET_TOOL_SPECS.some(spec => spec.name === name)) {
    const parsed = validateTicketArguments(name, args);
    if (!parsed.ok) return { content: [{ type: 'text', text: 'error' in parsed ? parsed.error : 'invalid arguments' }], isError: true };
    if (!ticketUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(ticketUrl, { tool: name, arguments: parsed.value });
  }
  if (name === TASK_SUBMIT_TOOL) {
    const parsed = validateTaskSubmitArguments(args);
    if (!parsed.ok) return { content: [{ type: 'text', text: 'error' in parsed ? parsed.error : 'invalid arguments' }], isError: true };
    if (!taskSubmitUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(taskSubmitUrl, { tool: name, arguments: parsed.value });
  }
  const target = name === SUBMIT_TOOL ? url : handoff ? handoffUrl : ticketUrl;
  if (!target) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
  return postJson(target, name === SUBMIT_TOOL ? { summary } : { tool: name, arguments: args ?? {} });
}

createInterface({ input: process.stdin }).on('line', line => {
  let message: { id?: string | number; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } };
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (id === undefined) return; // notifications
  const result = (value: unknown) => write({ jsonrpc: '2.0', id, result: value });
  if (method === 'initialize') return result({ protocolVersion: negotiateProtocolVersion(params?.protocolVersion), capabilities: { tools: {} }, serverInfo: { name: CONVERSATION_MCP_SERVER_NAME, version: '1.0.0' } });
  if (method === 'ping') return result({});
  if (method === 'tools/list') return void visibleTools().then(list => result({ tools: list }));
  if (method === 'tools/call') {
    if (!tools.some(tool => tool.name === params?.name) && !isDshTimelineToolName(params?.name)) {
      return write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
    }
    return void call(params!.name!, params!.arguments).then(result);
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
