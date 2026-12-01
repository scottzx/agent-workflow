/**
 * MCP server (stdio, newline-delimited JSON-RPC) that an ACP agent starts for a session: the identity
 * anchor (`session_identity` / `session_bind` / `conversation_send`), the hand-back of a taken-over A2A
 * session, and the executor's ticket tools. It holds no authority of its own: each call is forwarded to
 * the DSH host bound to this session. The tool list and semantics mirror `review.ts` exactly.
 */
import { createInterface } from 'node:readline';
import {
  CONVERSATION_MCP_SERVER_NAME,
  CONVERSATION_SEND_TOOL,
  SESSION_BIND_TOOL,
  SUBMIT_DESCRIPTION,
  SUBMIT_TOOL,
  SUMMARY_DESCRIPTION,
  conversationSendArguments,
  negotiateProtocolVersion,
  sessionBindArguments,
} from './review.js';
import { HANDOFF_TOOLS } from './handoff-spec.js';
import { ROLE_RULES_TOOL, roleRulesArguments } from './role-rules-spec.js';
import { TICKET_TOOLS } from './ticket-spec.js';

const url = process.env.ONEAGENTS_REVIEW_URL, ticketUrl = process.env.ONEAGENTS_TICKET_URL, handoffUrl = process.env.ONEAGENTS_HANDOFF_URL, roleRulesUrl = process.env.ONEAGENTS_ROLE_RULES_URL;
const conversationSendUrl = process.env.ONEAGENTS_CONVERSATION_SEND_URL, sessionBindUrl = process.env.ONEAGENTS_SESSION_BIND_URL;
const session = process.env.ONEAGENTS_REVIEW_SESSION, token = process.env.ONEAGENTS_REVIEW_TOKEN;
const defaultHost = process.env.ONEAGENTS_SESSION_HOST?.trim() || 'dsh-local';
const origin = process.env.ONEAGENTS_DSH_ORIGIN ?? '';
const identity = { sessionId: session ?? '', defaultHost, origin };
const tools = [
  { name: 'session_identity', description: '只读返回当前 ACP 会话身份：sessionId、默认宿主 defaultHost、以及 DSH origin。不返回任何凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: SESSION_BIND_TOOL, description: '一键把当前会话绑定到宿主，以便自动接收 A2A 完成通知与跨会话留言。originSessionId 与 sessionId 都由本会话自动锁定，不接受调用方传。host 省略时用默认宿主。',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: '可选：目标宿主名，省略用默认宿主。' } }, required: [], additionalProperties: false } },
  { name: CONVERSATION_SEND_TOOL, description: '跨对话留言：把一句话送到另一个会话。发件方身份由本会话的 HMAC 鉴权自动锁定，不接受调用方传 fromSessionId。',
    inputSchema: { type: 'object', additionalProperties: false, required: ['toSessionId', 'text'], properties: {
      toSessionId: { type: 'string', description: '接收消息的会话 ID。' },
      text: { type: 'string', description: '留言正文。' },
      toHost: { type: 'string', description: '可选：目标会话所在宿主。' },
      summary: { type: 'string', description: '可选：给接收方看的摘要。' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'queue（默认）或 steer。' },
      messageId: { type: 'string', description: '可选：稳定幂等键。' },
    } } },
  { name: SUBMIT_TOOL, description: SUBMIT_DESCRIPTION,
  inputSchema: { type: 'object', properties: { summary: { type: 'string', description: SUMMARY_DESCRIPTION } }, required: ['summary'], additionalProperties: false } },
  ...(ticketUrl ? TICKET_TOOLS.map(spec => ({ name: spec.name, description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: Object.keys(spec.parameters), additionalProperties: false } })) : []),
  ...(handoffUrl ? HANDOFF_TOOLS.map(spec => ({ name: spec.name, description: spec.description,
    inputSchema: { type: 'object', properties: spec.parameters, required: Object.keys(spec.parameters), additionalProperties: false } })) : []),
  ...(roleRulesUrl ? [{ name: ROLE_RULES_TOOL.name, description: ROLE_RULES_TOOL.description,
    inputSchema: { type: 'object', properties: ROLE_RULES_TOOL.parameters, required: [...ROLE_RULES_TOOL.required], additionalProperties: false } }] : [])];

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
  if (name === CONVERSATION_SEND_TOOL) {
    const parsed = conversationSendArguments(args);
    if ('error' in parsed) return { content: [{ type: 'text', text: parsed.error }], isError: true };
    if (!conversationSendUrl) return { content: [{ type: 'text', text: 'This MCP server was started without its DSH session binding' }], isError: true };
    return postJson(conversationSendUrl, { tool: name, arguments: parsed.value });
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
  if (method === 'tools/list') return result({ tools });
  if (method === 'tools/call') {
    if (!tools.some(tool => tool.name === params?.name)) return write({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
    return void call(params!.name!, params!.arguments).then(result);
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
