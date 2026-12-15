/** Deliver identified messages to existing Codex and DSH host sessions. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { z } from 'zod';
import { SESSION_DELIVERY_MODES, type SessionDeliveryMode as L0SessionDeliveryMode } from '@1agents/dreammate-network';

const value = z.string().min(1).max(4096).refine(text => !text.includes('\0'), 'NUL is not allowed');
const timeoutMs = z.number().int().min(1).max(300_000).default(15_000);
const httpOrigin = z.string().url().refine(text => {
  try {
    const url = new URL(text);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash;
  } catch { return false; }
}, 'Expected an HTTP(S) origin without credentials, path, query or fragment');
const remote = value.refine(text => {
  try {
    const url = new URL(text);
    return ['ws:', 'wss:', 'unix:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}, 'Expected a WebSocket or Unix socket endpoint');
const headerName = z.string().regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/);
const headerValue = z.string().refine(text => !/[\r\n\0]/.test(text), 'Invalid header value');
/** Optional stable logical identity of a host entry: a port/proxy change must not change the fingerprint. */
const hostId = z.string().trim().min(1).max(256)
  .refine(text => !/[\u0000-\u001f\u007f]/.test(text), 'hostId must be printable');

export const sessionHostSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('codex'), executable: value.default('codex'), remote: remote.optional(),
    remoteAuthTokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(256).optional(),
    cwd: value.refine(text => path.isAbsolute(text), 'cwd must be absolute').optional(), timeoutMs,
    hostId: hostId.optional(),
  }).strict(),
  z.object({
    kind: z.literal('dsh'), url: httpOrigin,
    headers: z.record(headerName, headerValue).optional(), timeoutMs,
    hostId: hostId.optional(),
  }).strict(),
]).superRefine((host, ctx) => {
  if (host.kind === 'codex' && host.remoteAuthTokenEnv && !host.remote) {
    ctx.addIssue({ code: 'custom', path: ['remoteAuthTokenEnv'], message: 'remoteAuthTokenEnv requires remote' });
  }
});
export type SessionHost = z.output<typeof sessionHostSchema>;

/** Safe delivery failure; an unknown host outcome must never be retried automatically. */
export class SessionDeliveryError extends Error {
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;
  /** Optional HTTP status from the host reply, so a caller can distinguish a hard 404 from other refusals. */
  readonly httpStatus?: number;
  /** Optional host-provided error code; defaults to `SESSION_NOT_FOUND` for a structured 404. */
  readonly code?: string;
  constructor(message: string, options: { retryable: boolean; outcomeUnknown: boolean; httpStatus?: number; code?: string }) {
    super(message);
    this.name = 'SessionDeliveryError';
    this.retryable = options.retryable;
    this.outcomeUnknown = options.outcomeUnknown;
    this.httpStatus = options.httpStatus;
    this.code = options.code;
  }
}

/**
 * The L0 `SessionDeliveryMode` vocabulary (0.8.1, protocol §15-16) is the only delivery mode this
 * service understands: `queue` waits behind the current work, `steer` interrupts and is never merged.
 *
 * Re-exported directly from `@1agents/dreammate-network` so there is zero local copy to drift.
 */
export { SESSION_DELIVERY_MODES };
export type SessionDeliveryMode = L0SessionDeliveryMode;
export const sessionNoticeSchema = z.discriminatedUnion('form', [
  z.object({ form: z.literal('notice'), summary: z.string().trim().min(1).max(240).refine(text => !text.includes('\0'), 'NUL is not allowed') }).strict(),
  z.object({ form: z.literal('relay') }).strict(),
]);
export type SessionNoticeMeta = z.output<typeof sessionNoticeSchema>;
/**
 * Which context a message belongs to. The vocabulary is the DreamMate Network L0
 * `MessageCorrelation` (0.6.0, protocol §13): a session can carry a group chat, a private
 * thread and an approval at the same time, and this is what keeps them apart.
 *
 * Every field is an optional short, printable, non-empty string; unknown keys are rejected so a
 * caller cannot smuggle an untyped payload into the host envelope. `a2a_task_id` is the remote's
 * opaque task id — never the local Task id.
 */
const correlationValue = z.string().trim().min(1).max(512)
  .refine(text => !/[\u0000-\u001f\u007f]/.test(text), 'Correlation values must be printable');
export const messageCorrelationSchema = z.object({
  ticket_id: correlationValue.optional(),
  team_id: correlationValue.optional(),
  job_id: correlationValue.optional(),
  a2a_task_id: correlationValue.optional(),
  pending_approval_id: correlationValue.optional(),
}).strict();
export type MessageCorrelation = z.output<typeof messageCorrelationSchema>;
/** Compile-time proof this stays a value-compatible subset of the L0 vocabulary. */
const correlationFitsL0: (value: MessageCorrelation) => import('@1agents/dreammate-network').MessageCorrelation = value => value;
void correlationFitsL0;
/**
 * `correlation: {}` names no context at all. DSH `session-notice.ts` and L0 `protocol.md` §13 both
 * treat "no context" as an absent key, so an empty object is normalised to `undefined` instead of
 * being persisted into `session-delivery.json` or forwarded inside the host envelope.
 */
export function normalizeCorrelation(correlation: MessageCorrelation | undefined): MessageCorrelation | undefined {
  return correlation && Object.values(correlation).some(value => value !== undefined) ? correlation : undefined;
}
type Message = { sessionId: string; messageId: string; text: string; mode?: SessionDeliveryMode; notice?: SessionNoticeMeta;
  fromSessionId?: string; fromHost?: string; correlation?: MessageCorrelation;
  logicalMessageId?: string; threadId?: string; expectsReply?: boolean; replyToMessageId?: string };
const messageSchema = z.object({
  sessionId: value,
  messageId: value,
  text: z.string().min(1).refine(text => !text.includes('\0')),
  mode: z.enum(SESSION_DELIVERY_MODES).optional(),
  notice: sessionNoticeSchema.optional(),
  /** Optional sender identity; older DSH hosts ignore it because the body already names the sender. */
  fromSessionId: z.string().trim().min(1).max(512).optional(),
  fromHost: z.string().trim().min(1).max(512).optional(),
  /** Optional context tags; older DSH hosts ignore the key because it is absent from their schema. */
  correlation: messageCorrelationSchema.optional(),
  /** Public cross-session message metadata; the transport messageId remains the host deduplication id. */
  logicalMessageId: z.string().trim().min(1).max(512).optional(),
  threadId: z.string().trim().min(1).max(512).optional(),
  expectsReply: z.boolean().optional(),
  replyToMessageId: z.string().trim().min(1).max(512).optional(),
});
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const uuidPattern = new RegExp(`^${uuid}$`, 'i');
/** True for a bare UUID (the form DSH callers often pass), never for `session-<uuid>` or a custom id. */
export function isBareUuid(sessionId: string): boolean {
  return uuidPattern.test(sessionId);
}
/**
 * DSH session ids are lowercase `session-<uuid>` (aligning with `session-archive-scanner` and DSH
 * `resolveAgent`). Only a DSH host that receives a bare UUID needs the `session-` prefix and the
 * lowercase form: Codex uses bare thread UUIDs, and already-prefixed or non-UUID ids pass through
 * unchanged (so the transform is idempotent and never yields `session-session-...`).
 */
export function normalizeSessionIdForHost(host: SessionHost, sessionId: string): string {
  return host.kind === 'dsh' && isBareUuid(sessionId) ? `session-${sessionId.toLowerCase()}` : sessionId;
}
const queuedPattern = new RegExp(`^Queued message (${uuid}) for thread (${uuid})\\.?$`, 'i');
const maxReplyBytes = 64 * 1024;
function startupFailure(error: unknown): SessionDeliveryError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return new SessionDeliveryError('Codex queue could not start.', {
    retryable: code !== 'E2BIG' && code !== 'EINVAL', outcomeUnknown: false,
  });
}

/** Queue one message without starting a new host session or changing its configuration. */
export async function deliverSessionMessage(
  host: SessionHost, input: Message, signal?: AbortSignal,
): Promise<{ hostReceiptId?: string }> {
  if (!messageSchema.safeParse(input).success) {
    throw new SessionDeliveryError('Invalid session message.', { retryable: false, outcomeUnknown: false });
  }
  if (host.kind === 'codex' && !uuidPattern.test(input.sessionId)) {
    throw new SessionDeliveryError('Codex target must be a thread UUID.', { retryable: false, outcomeUnknown: false });
  }
  if (signal?.aborted) {
    throw new SessionDeliveryError('Session delivery cancelled before dispatch.', { retryable: true, outcomeUnknown: false });
  }
  return host.kind === 'codex' ? deliverCodex(host, input, signal) : deliverDsh(host, input, signal);
}

function deliverCodex(
  host: Extract<SessionHost, { kind: 'codex' }>, input: Message, signal?: AbortSignal,
): Promise<{ hostReceiptId: string }> {
  return new Promise((resolve, reject) => {
    const args = ['queue', `--thread=${input.sessionId}`, `--message=${input.text}`];
    if (host.remote) args.push(`--remote=${host.remote}`);
    if (host.remoteAuthTokenEnv) args.push(`--remote-auth-token-env=${host.remoteAuthTokenEnv}`);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(host.executable, args, { cwd: host.cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(startupFailure(error));
      return;
    }
    let started = child.pid !== undefined;
    let settled = false;
    let bytes = 0;
    const output: Buffer[] = [];
    const finish = (error?: SessionDeliveryError, receipt?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve({ hostReceiptId: receipt! });
    };
    const fail = (message: string): void => {
      finish(new SessionDeliveryError(message, { retryable: !started, outcomeUnknown: started }));
      child.kill('SIGKILL');
    };
    const abort = (): void => fail('Codex queue delivery cancelled; acceptance could not be confirmed.');
    const timer = setTimeout(() => fail('Codex queue timed out; acceptance could not be confirmed.'), host.timeoutMs);
    child.once('spawn', () => { started = true; });
    child.once('error', error => {
      if (!started) finish(startupFailure(error));
      else fail('Codex queue failed; acceptance could not be confirmed.');
    });
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxReplyBytes) { fail('Codex queue returned an invalid delivery receipt.'); return; }
      output.push(chunk);
    });
    // Drain diagnostics without retaining or exposing provider output or credentials.
    child.stderr!.resume();
    child.once('close', code => {
      if (settled) return;
      const receipts = Buffer.concat(output).toString('utf8').split(/\r?\n/)
        .map(line => queuedPattern.exec(line.trim())).filter(match => match !== null);
      const receipt = receipts.length === 1 ? receipts[0]! : undefined;
      const matchesThread = receipt && receipt[2]!.toLowerCase() === input.sessionId.toLowerCase();
      if (code !== 0 || !receipt || !matchesThread) {
        fail('Codex queue failed; acceptance could not be confirmed.');
        return;
      }
      finish(undefined, receipt[1]);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const dshReplySchema = z.object({
  type: z.literal('server-response'), rpcId: z.string(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value: z.object({ accepted: z.literal(true) }) }),
    // Older hosts send a bare `{ ok: false }`; newer ones add a structured reason. Any extra `error`
    // payload is intentionally stripped here: the host's free text must never reach the caller or the
    // durable ledger, so both shapes collapse to the same controlled failure below.
    z.object({ ok: z.literal(false) }),
  ]),
});

/**
 * Build the fixed, caller-safe failure for an `ok: false` host reply. The host's own `error.message`
 * / `error.code` is deliberately never copied into the message or persisted: a self-described reason
 * could leak credentials or internal detail. A structured 404 means the target session does not exist;
 * a 5xx (other than a retryable 503) means the host crashed with the delivery outcome unknown, so it is
 * surfaced as `outcomeUnknown: true` and must never be treated as a definitive rejection. Every other
 * refusal keeps the historical generic message. `httpStatus` is surfaced as a structured fact so a
 * caller can fail closed on a hard 404 or a temporary 429/503 without host free text.
 */
function dshRejection(status: number): SessionDeliveryError {
  if (status === 401 || status === 403) {
    return new SessionDeliveryError(`DSH rejected the session message (${status}): Authentication failed.`, {
      retryable: false, outcomeUnknown: false, httpStatus: status, code: 'AUTH_FAILED',
    });
  }
  if (status === 404) {
    return new SessionDeliveryError('DSH rejected the session message (404): Session not found.', {
      retryable: false, outcomeUnknown: false, httpStatus: 404, code: 'SESSION_NOT_FOUND',
    });
  }
  // A 5xx other than the explicitly retryable 503 means the host crashed internally after it may have
  // admitted the message. Its outcome is unknown, so the ledger must record `unknown` and never
  // `rejected`: a `rejected` verdict would make the gateway discard the delivery and invite a duplicate
  // resend of a message the target session already received.
  if (status >= 500 && status !== 503) {
    return new SessionDeliveryError(`DSH delivery could not be confirmed (${status}).`, {
      retryable: false, outcomeUnknown: true, httpStatus: status,
    });
  }
  return new SessionDeliveryError('DSH rejected the session message.', {
    retryable: status === 429 || status === 503, outcomeUnknown: false, httpStatus: status,
  });
}

async function deliverDshRpc(
  host: Extract<SessionHost, { kind: 'dsh' }>,
  endpoint: string,
  body: Record<string, unknown>,
  messageId: string,
  signal: AbortSignal | undefined,
  allowNotFoundFallback = false,
): Promise<{ hostReceiptId: string } | 'not_found'> {
  const deadline = AbortSignal.timeout(host.timeoutMs);
  try {
    const headers = new Headers(host.headers);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL(endpoint, host.url), {
      method: 'POST', headers, redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      body: JSON.stringify(body),
    });
    // An authentication refusal is a definitive rejection that never reached message admission. Check
    // it BEFORE any JSON parsing or 404 fallback so a plain-text 401/403 body can never be mistaken
    // for an invalid receipt (`unknown`): the status alone decides the fixed AUTH_FAILED outcome.
    if (response.status === 401 || response.status === 403) {
      await drainDshResponse(response);
      throw new SessionDeliveryError(`DSH rejected the session message (${response.status}): Authentication failed.`, {
        retryable: false, outcomeUnknown: false, httpStatus: response.status, code: 'AUTH_FAILED',
      });
    }
    if (allowNotFoundFallback && response.status === 404) {
      const raw = await readDshReply(response);
      const parsed = dshReplySchema.safeParse(raw);
      // Only fall back when the route itself is absent (not an RPC-level "session not found").
      if (!parsed.success) return 'not_found';
      if (parsed.data.rpcId !== messageId) {
        throw new SessionDeliveryError('DSH returned an invalid delivery receipt.', { retryable: false, outcomeUnknown: true });
      }
      // A structured 404 is the host saying the target session does not exist: fail closed with a fixed
      // controlled string and structured facts, never the host's own reason.
      if (!parsed.data.result.ok) throw dshRejection(response.status);
      throw new SessionDeliveryError('DSH returned an invalid delivery receipt.', { retryable: false, outcomeUnknown: true });
    }
    const raw = await readDshReply(response);
    const parsed = dshReplySchema.safeParse(raw);
    if (!parsed.success || parsed.data.rpcId !== messageId) {
      throw new SessionDeliveryError('DSH returned an invalid delivery receipt.', { retryable: false, outcomeUnknown: true });
    }
    if (!parsed.data.result.ok) {
      throw dshRejection(response.status);
    }
    if (!response.ok) {
      throw new SessionDeliveryError('DSH returned an invalid delivery receipt.', { retryable: false, outcomeUnknown: true });
    }
    return { hostReceiptId: parsed.data.rpcId };
  } catch (error) {
    if (error instanceof SessionDeliveryError) throw error;
    // Request IDs help deduplicate ordinary retries, but do not prove admission after a lost response or host restart.
    throw new SessionDeliveryError('DSH delivery could not be confirmed.', { retryable: false, outcomeUnknown: true });
  }
}

async function deliverDsh(
  host: Extract<SessionHost, { kind: 'dsh' }>, input: Message, signal?: AbortSignal,
): Promise<{ hostReceiptId: string }> {
  if (input.notice) {
    // An empty `correlation: {}` carries no context; the envelope omits the key entirely.
    const correlation = normalizeCorrelation(input.correlation);
    const structured = await deliverDshRpc(
      host,
      '/api/1agents-acp/session/deliver',
      {
        type: 'client-request',
        rpcId: input.messageId,
        method: '1agents-acp/session/deliver',
        payload: { args: { request: {
          requestId: input.messageId,
          sessionId: input.sessionId,
          mode: input.mode ?? 'queue',
          text: input.text,
          form: input.notice.form,
          ...(input.notice.form === 'notice' ? { summary: input.notice.summary } : {}),
          ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
          ...(input.fromHost ? { fromHost: input.fromHost } : {}),
          ...(correlation ? { correlation } : {}),
          ...(input.logicalMessageId ? { logicalMessageId: input.logicalMessageId } : {}),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.expectsReply !== undefined ? { expectsReply: input.expectsReply } : {}),
          ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        } } },
      },
      input.messageId,
      signal,
      true,
    );
    if (structured !== 'not_found') return structured;
  }
  const result = await deliverDshRpc(
    host,
    '/api/session/prompt',
    {
      type: 'client-request', rpcId: input.messageId, method: 'session/prompt',
      payload: { args: { request: {
        requestId: input.messageId, sessionId: input.sessionId, mode: input.mode ?? 'queue',
        content: [{ type: 'text', text: input.text }],
      } } },
    },
    input.messageId,
    signal,
    false,
  );
  return result as { hostReceiptId: string };
}

async function readDshReply(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxReplyBytes) {
      throw new SessionDeliveryError('DSH returned an invalid delivery receipt.', { retryable: false, outcomeUnknown: true });
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return undefined; }
}

/** Consume a refused response body without ever copying its bytes into an error or ledger field. */
async function drainDshResponse(response: Response): Promise<void> {
  try {
    if (!response.body) return;
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxReplyBytes) { await response.body.cancel(); return; }
    }
  } catch { /* the response body is being discarded deliberately */ }
}
