/**
 * Redaction and classification helpers for read-only probe failures and `/invoke` rejections.
 *
 * These helpers are deliberately source-bound: they turn an arbitrary thrown value into a small,
 * fixed-shape record whose free-text fields have been stripped of URLs with credentials/query
 * strings, bearer tokens, `key=value` secrets and long opaque blobs. Nothing here is exposed as
 * an agent tool; it is used only for diagnostics the gateway logs and returns to trusted callers.
 */

export type ProbeFailureKind =
  | 'timeout'
  | 'aborted'
  | 'connection_refused'
  | 'dns'
  | 'tls'
  | 'http_status'
  | 'other';

export interface ProbeErrorInfo {
  kind: ProbeFailureKind;
  detail: string;
  httpStatus?: number;
  code?: string;
}

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA', 'EAI_NONAME', 'EAI_FAIL']);
const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER', 'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/** Strip everything that could carry a credential, a token or a query string out of a log line. */
export function redactForLog(raw: unknown, limit = 240): string {
  let text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
  text = text.replace(/https?:\/\/[^\s)"'<>]+/gi, match => {
    try {
      const url = new URL(match);
      const path = url.pathname === '/' ? '' : url.pathname;
      return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}${path}`;
    } catch { return '<url>'; }
  });
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer <redacted>');
  text = text.replace(/\b(token|secret|password|passwd|api[_-]?key|authorization|auth)\b\s*[:=]\s*[^&\s,;]+/gi, '$1=<redacted>');
  text = text.replace(/[?&](?:token|secret|key|auth|sig|signature|password|code)=[^&\s]+/gi, '?<redacted>');
  text = text.replace(/\b[A-Za-z0-9+/=_-]{24,}\b/g, '<opaque>');
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function walkCause(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (chain.includes(current)) break;
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function firstCode(chain: unknown[]): string | undefined {
  for (const item of chain) {
    const code = (item as { code?: unknown })?.code;
    if (typeof code === 'string' && code.trim()) return code.trim().toUpperCase();
  }
  return undefined;
}

function firstStatus(chain: unknown[], text: string): number | undefined {
  for (const item of chain) {
    for (const key of ['status', 'statusCode'] as const) {
      const value = (item as Record<string, unknown>)?.[key];
      if (typeof value === 'number' && value >= 100 && value <= 599) return value;
    }
    const response = (item as { response?: { status?: unknown } })?.response;
    if (response && typeof response.status === 'number' && response.status >= 100 && response.status <= 599) return response.status;
  }
  const statusPatterns = [
    /(?:HTTP|status)\s*[:=]?\s*(\d{3})/i,
    /:\s*(\d{3})\s*$/,
  ];
  for (const pattern of statusPatterns) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * Classify any thrown value into a bounded, safe diagnostic. The original error text survives only
 * as a redacted `detail`; the classification fields are derived from names/codes/status and never
 * carry a URL query string, a bearer token or an opaque blob.
 */
export function classifyProbeError(error: unknown): ProbeErrorInfo {
  const err = error instanceof Error ? error : new Error(typeof error === 'string' ? error : String(error ?? 'unknown'));
  const name = err.name || 'Error';
  const raw = err.message || name;
  const chain = walkCause(error);
  const code = firstCode(chain);
  const httpStatus = firstStatus(chain, raw);
  let kind: ProbeFailureKind = 'other';
  if (name === 'TimeoutError' || code === 'ETIMEDOUT' || /\b(?:timeout|timed out)\b/i.test(raw)) kind = 'timeout';
  else if (name === 'AbortError' || code === 'ABORT_ERR') kind = 'aborted';
  else if (code === 'ECONNREFUSED' || /\bECONNREFUSED\b|connection refused/i.test(raw)) kind = 'connection_refused';
  else if ((code && DNS_CODES.has(code)) || /\bgetaddrinfo\b|\bENOTFOUND\b|\bEAI_AGAIN\b/i.test(raw)) kind = 'dns';
  else if ((code && TLS_CODES.has(code)) || /\bcertificate\b|self[- ]signed/i.test(raw)) kind = 'tls';
  else if (httpStatus !== undefined) kind = 'http_status';
  return {
    kind,
    detail: redactForLog(raw),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code ? { code } : {}),
  };
}
