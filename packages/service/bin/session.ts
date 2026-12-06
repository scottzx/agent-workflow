import { isReservedMessageId, RESERVED_MESSAGE_ID_PREFIXES } from '../src/a2a/session-delivery.js';

/** One-shot cross-session send/reply/inbox commands through a running a2a-gateway. */
const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:36814';
const SENDER_ENV_VARS = ['DSH_SESSION_ID', 'ONEAGENTS_SESSION_ID'] as const;
const SENDER_HOST_ENV_VARS = ['ONEAGENTS_SESSION_HOST', 'DSH_SESSION_HOST'] as const;
const MODES = ['queue', 'steer'] as const;
type Mode = (typeof MODES)[number];

export const SESSION_SEND_USAGE = `用法:
  acp-service session send --to <sessionId> [选项] <text...>
  acp-service session reply --reply-to <messageId> [选项] <text...>
  acp-service session inbox [选项]

向另一个会话投递一条跨会话留言，或按收到的消息 ID 回复，或查询消息线程收件箱。
接收方正文只带 msg_id 和回复要求；发件人、宿主、threadId 与回复关系保存在后台，回复只需 --reply-to <msg_id>。

send 选项:
  --to <sessionId>          接收方会话 ID（必填）
  --from <sessionId>        发件方会话 ID；省略时读 DSH_SESSION_ID / ONEAGENTS_SESSION_ID，仍缺失则退出码 1
  --from-host <host>        发件方宿主别名；省略时读 ONEAGENTS_SESSION_HOST / DSH_SESSION_HOST
  --host <host>             接收方宿主别名；省略时按目标会话的绑定或唯一宿主解析
  --mode queue|steer        投递模式（默认 queue；steer 绝不合并）
  --summary <text>          通知摘要，最多 240 字符
  --message-id <id>         稳定幂等键；省略时由网关生成 session-msg:<uuid>
  --expects-reply          标记需要接收方回复；省略表示无需回复
  --text <text>             正文；不传时使用位置参数拼接
  --url <url>               a2a-gateway 地址（默认 ${DEFAULT_GATEWAY_URL}）
  --json                    输出网关原始 JSON 回执
  -h, --help                显示帮助信息

reply 选项:
  --reply-to <messageId>    要回复的公开消息 ID（必填）
  --from <sessionId>        发件方会话 ID；省略时读环境变量
  --from-host <host>        发件方宿主别名；省略时读 ONEAGENTS_SESSION_HOST / DSH_SESSION_HOST
  --message-id <id>         回复消息的稳定幂等键
  --mode queue|steer        投递模式（默认 queue）
  --summary <text>          通知摘要，最多 240 字符
  --expects-reply          标记希望对方继续回复；省略表示无需回复
  --text <text>             回复正文；不传时使用位置参数拼接
  --url <url>               a2a-gateway 地址
  --json                    输出网关原始 JSON 回执

inbox 选项:
  --session <sessionId>     当前会话 ID；省略时读 DSH_SESSION_ID / ONEAGENTS_SESSION_ID
  --host <host>             当前会话宿主别名
  --direction all|sent|received  查询方向（默认 all）
  --pending-only            只看需要回复但尚无已接受回复的线程
  --limit <n>               返回数量，1..200（默认 50）
  --offset <n>              分页偏移（默认 0）
  --url <url>               a2a-gateway 地址
  --json                    输出网关原始 JSON
`;

export interface SessionSendPlan {
  toSessionId: string;
  fromSessionId: string;
  fromHost?: string;
  toHost?: string;
  mode?: Mode;
  summary?: string;
  messageId?: string;
  expectsReply?: boolean;
  url: string;
  json: boolean;
  text: string;
}

export interface SessionReplyPlan {
  replyToMessageId: string;
  fromSessionId: string;
  fromHost?: string;
  mode?: Mode;
  summary?: string;
  messageId?: string;
  expectsReply?: boolean;
  url: string;
  json: boolean;
  text: string;
}

export interface SessionInboxPlan {
  sessionId: string;
  host?: string;
  direction?: 'all' | 'sent' | 'received';
  pendingOnly?: boolean;
  limit?: number;
  offset?: number;
  url: string;
  json: boolean;
}

function parseFlags(args: string[], booleanFlags: Set<string>): { flags: Map<string, string>; positional: string[] } {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const equals = arg.indexOf('=');
    const name = (equals > 0 ? arg.slice(2, equals) : arg.slice(2)).trim();
    if (booleanFlags.has(name)) {
      if (equals > 0) {
        const value = arg.slice(equals + 1);
        if (value !== 'true' && value !== 'false') throw new Error(`Invalid boolean value for --${name}`);
        flags.set(name, value);
      } else {
        flags.set(name, 'true');
      }
      continue;
    }
    if (!name) throw new Error(`Invalid option ${arg}`);
    if (equals > 0) { flags.set(name, arg.slice(equals + 1)); continue; }
    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for --${name}`);
    flags.set(name, next);
    index += 1;
  }
  return { flags, positional };
}

function requireKnownFlags(flags: Map<string, string>, known: string[]): void {
  const allowed = new Set(known);
  for (const name of flags.keys()) if (!allowed.has(name)) throw new Error(`Unknown option --${name}`);
}

function senderIdentity(flags: Map<string, string>, env: NodeJS.ProcessEnv): string {
  const explicit = (flags.get('from') ?? '').trim();
  const identity = explicit || SENDER_ENV_VARS.map(name => (env[name] ?? '').trim()).find(Boolean) || '';
  if (!identity) throw new Error('缺少发件方身份：请传 --from <sessionId>，或设置 DSH_SESSION_ID / ONEAGENTS_SESSION_ID');
  return identity;
}

function bodyText(flags: Map<string, string>, positional: string[]): string {
  const text = ((flags.get('text') ?? '').trim() || positional.join(' ').trim());
  if (!text) throw new Error('缺少留言正文：请传 <text...> 或 --text <text>');
  return text;
}

function deliveryMode(flags: Map<string, string>): Mode | undefined {
  const mode = (flags.get('mode') ?? '').trim() || undefined;
  if (mode && !(MODES as readonly string[]).includes(mode)) throw new Error(`不支持的 --mode: ${mode}（可用 queue 或 steer）`);
  return mode as Mode | undefined;
}

function messageSummary(flags: Map<string, string>): string | undefined {
  const summary = (flags.get('summary') ?? '').trim() || undefined;
  if (summary && summary.length > 240) throw new Error('--summary 最多 240 个字符');
  return summary;
}

function stableMessageId(flags: Map<string, string>): string | undefined {
  const messageId = (flags.get('message-id') ?? '').trim() || undefined;
  if (messageId && isReservedMessageId(messageId)) {
    throw new Error(`messageId 不能使用 ${RESERVED_MESSAGE_ID_PREFIXES.join(' / ')} 保留前缀`);
  }
  return messageId;
}

function gatewayUrl(flags: Map<string, string>): string {
  return (flags.get('url') ?? '').trim() || DEFAULT_GATEWAY_URL;
}

/** Parse send flags before any network call, so bad input never reaches the gateway. */
export function parseSessionSendArgs(args: string[], env: NodeJS.ProcessEnv = process.env): SessionSendPlan {
  const { flags, positional } = parseFlags(args, new Set(['json', 'expects-reply']));
  requireKnownFlags(flags, ['to', 'from', 'from-host', 'host', 'mode', 'summary', 'message-id', 'expects-reply', 'text', 'url', 'json']);
  const toSessionId = (flags.get('to') ?? '').trim();
  if (!toSessionId) throw new Error('缺少接收方会话：请传 --to <sessionId>');
  const fromSessionId = senderIdentity(flags, env);
  const fromHost = (flags.get('from-host') ?? '').trim()
    || SENDER_HOST_ENV_VARS.map(name => (env[name] ?? '').trim()).find(Boolean) || undefined;
  return {
    toSessionId,
    fromSessionId,
    text: bodyText(flags, positional),
    url: gatewayUrl(flags),
    json: flags.get('json') === 'true',
    ...(fromHost ? { fromHost } : {}),
    ...((flags.get('host') ?? '').trim() ? { toHost: (flags.get('host') ?? '').trim() } : {}),
    ...(deliveryMode(flags) ? { mode: deliveryMode(flags) } : {}),
    ...(messageSummary(flags) ? { summary: messageSummary(flags) } : {}),
    ...(stableMessageId(flags) ? { messageId: stableMessageId(flags) } : {}),
    ...(flags.get('expects-reply') === 'true' ? { expectsReply: true } : {}),
  };
}

export function parseSessionReplyArgs(args: string[], env: NodeJS.ProcessEnv = process.env): SessionReplyPlan {
  const { flags, positional } = parseFlags(args, new Set(['json', 'expects-reply']));
  requireKnownFlags(flags, ['reply-to', 'from', 'from-host', 'message-id', 'mode', 'summary', 'expects-reply', 'text', 'url', 'json']);
  const replyToMessageId = (flags.get('reply-to') ?? '').trim();
  if (!replyToMessageId) throw new Error('缺少回复目标：请传 --reply-to <messageId>');
  const mode = deliveryMode(flags), summary = messageSummary(flags), messageId = stableMessageId(flags);
  const fromHost = (flags.get('from-host') ?? '').trim()
    || SENDER_HOST_ENV_VARS.map(name => (env[name] ?? '').trim()).find(Boolean) || undefined;
  return {
    replyToMessageId,
    fromSessionId: senderIdentity(flags, env),
    text: bodyText(flags, positional),
    url: gatewayUrl(flags),
    json: flags.get('json') === 'true',
    ...(fromHost ? { fromHost } : {}),
    ...(mode ? { mode } : {}),
    ...(summary ? { summary } : {}),
    ...(messageId ? { messageId } : {}),
    ...(flags.get('expects-reply') === 'true' ? { expectsReply: true } : {}),
  };
}

export function parseSessionInboxArgs(args: string[], env: NodeJS.ProcessEnv = process.env): SessionInboxPlan {
  const { flags } = parseFlags(args, new Set(['json', 'pending-only']));
  requireKnownFlags(flags, ['session', 'host', 'direction', 'pending-only', 'limit', 'offset', 'url', 'json']);
  const sessionId = (flags.get('session') ?? '').trim()
    || SENDER_ENV_VARS.map(name => (env[name] ?? '').trim()).find(Boolean) || '';
  if (!sessionId) throw new Error('缺少当前会话：请传 --session <sessionId>，或设置 DSH_SESSION_ID / ONEAGENTS_SESSION_ID');
  const direction = (flags.get('direction') ?? '').trim() || undefined;
  if (direction && !['all', 'sent', 'received'].includes(direction)) throw new Error('不支持的 --direction（可用 all、sent 或 received）');
  const limit = flags.has('limit') ? Number(flags.get('limit')) : undefined;
  const offset = flags.has('offset') ? Number(flags.get('offset')) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new Error('--limit 必须是 1..200 的整数');
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) throw new Error('--offset 必须是非负整数');
  const host = (flags.get('host') ?? '').trim() || undefined;
  return {
    sessionId,
    url: gatewayUrl(flags),
    json: flags.get('json') === 'true',
    ...(host ? { host } : {}),
    ...(direction ? { direction: direction as 'all' | 'sent' | 'received' } : {}),
    ...(flags.get('pending-only') === 'true' ? { pendingOnly: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

async function invokeGateway(method: string, params: Record<string, unknown>, url: string): Promise<unknown> {
  const response = await fetch(new URL('/invoke', url), {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { error: raw || `HTTP ${response.status}` }; }
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `a2a-gateway HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

/** CLI entrypoint. Any failure is reported on stderr and sets exit code 1. */
export async function runSessionCli(args: string[]): Promise<void> {
  try {
    if (!args.length || args.includes('--help') || args.includes('-h')) {
      console.log(SESSION_SEND_USAGE);
      return;
    }
    const command = args[0]!;
    if (command === 'send') {
      const plan = parseSessionSendArgs(args.slice(1));
      const { url, json, ...params } = plan;
      const data = await invokeGateway('session_message_send', params, url) as {
        messageId?: string; toHost?: string; toSessionId?: string; status?: string; queuedOn?: string;
      };
      if (json) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(`已投递跨会话留言 ${data.messageId ?? plan.messageId ?? ''} → ${data.toHost ?? plan.toHost ?? ''}:${data.toSessionId ?? plan.toSessionId}（status=${data.status ?? 'unknown'}，queuedOn=${data.queuedOn ?? 'unknown'}）`);
      return;
    }
    if (command === 'reply') {
      const plan = parseSessionReplyArgs(args.slice(1));
      const { url, json, ...params } = plan;
      const data = await invokeGateway('session_message_reply', params, url) as {
        messageId?: string; toHost?: string; toSessionId?: string; status?: string; queuedOn?: string;
      };
      if (json) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(`已回复消息 ${plan.replyToMessageId}：${data.messageId ?? plan.messageId ?? ''} → ${data.toHost ?? ''}:${data.toSessionId ?? ''}（status=${data.status ?? 'unknown'}，queuedOn=${data.queuedOn ?? 'unknown'}）`);
      return;
    }
    if (command === 'inbox') {
      const plan = parseSessionInboxArgs(args.slice(1));
      const { url, json, ...params } = plan;
      const data = await invokeGateway('session_message_inbox', params, url) as { total?: number; items?: unknown[] };
      if (json) { console.log(JSON.stringify(data, null, 2)); return; }
      console.log(`跨会话收件箱：共 ${data.total ?? 0} 个线程，本页 ${data.items?.length ?? 0} 个`);
      for (const item of data.items ?? []) {
        const row = item as { messageId?: string; replyState?: string; expectsReply?: boolean; fromSessionId?: string; toSessionId?: string };
        console.log(`${row.messageId ?? ''}\t${row.replyState ?? ''}\t${row.expectsReply ? '需回复' : '无需回复'}\t${row.fromSessionId ?? ''} → ${row.toSessionId ?? ''}`);
      }
      return;
    }
    throw new Error('Unknown session command; run acp-service session --help');
  } catch (error) {
    console.error(`acp-service session: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
