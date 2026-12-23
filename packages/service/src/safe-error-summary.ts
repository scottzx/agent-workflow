/** The whitelisted failure facts a remote task, ledger record or notice may carry. */
import type { SafeErrorCategory, SafeErrorOrigin } from '@1agents/acp-service/runtime';
import { redactTodoText } from './execution/async-todo.js';

/**
 * A bounded projection of the runtime's SafeError. Only these fields are
 * carried; provider text, credentials and arbitrary data never are.
 */
export interface SafeErrorSummary {
  category: SafeErrorCategory;
  message: string;
  retryable: boolean;
  outcomeUnknown?: boolean;
  providerCode?: string;
  code?: string;
  detailCode?: string;
  origin?: SafeErrorOrigin;
}

const categories: ReadonlySet<string> = new Set<SafeErrorCategory>([
  'quota', 'rate_limit', 'budget', 'auth', 'cancelled', 'timeout', 'permission', 'unknown',
]);
const origins: ReadonlySet<string> = new Set<SafeErrorOrigin>([
  'cli', 'runtime', 'queue', 'acp', 'service', 'transport', 'dsh', 'a2a',
]);

/** A machine code is a short identifier. Anything else is not a code. */
const identifier = /^[A-Za-z0-9._:-]{1,64}$/u;

/** Control characters and line breaks never belong in a rendered field. */
const control = /[\u0000-\u001f\u007f\u0085\u2028\u2029]+/gu;

const GENERIC_FAILURE_MESSAGE = 'ACP execution failed.';

const CODE_FALLBACK_MESSAGES: Readonly<Record<string, string>> = {
  UNKNOWN_AGENT_PRESET: 'The requested agent preset is not supported by this host.',
  UNKNOWN_MODEL_OR_GROUP: 'Unknown model or routing group.',
  UNKNOWN_REASONING_EFFORT: 'The requested reasoning effort is not supported for this model.',
  MODEL_UNAVAILABLE: 'The requested model is not in the DSH model catalog.',
  MODEL_SELECTION_UNSUPPORTED: 'provider and model apply only to standard presets',
  PRESET_UNSUPPORTED: 'The requested agent preset is not supported by this host.',
  OPTION_UNAVAILABLE: 'The requested ACP option is not advertised by this agent.',
  OPTION_KIND_MISMATCH: 'The requested ACP option does not match this agent preset.',
  INVALID_ACP_MODE: 'The requested ACP mode is not advertised by this agent.',
  INVALID_ACP_OPTION: 'The requested ACP option is not advertised by this agent.',
};

/** Static human-readable fallback message for whitelisted host validation codes. */
export function fallbackErrorMessageForCode(code: string | undefined): string | undefined {
  return code && Object.hasOwn(CODE_FALLBACK_MESSAGES, code) ? CODE_FALLBACK_MESSAGES[code] : undefined;
}

/** Validate a whitelisted short machine error code identifier. */
export function safeErrorCode(value: unknown): string | undefined {
  return optionalIdentifier(value);
}

/** Strip control characters, redact secrets/local paths, collapse whitespace and bound the length of a rendered text. */
export function safeErrorText(value: unknown, limit = 512): string {
  if (typeof value !== 'string') return '';
  return redactTodoText(value.replace(control, ' ')).replace(control, ' ').replace(/\s+/gu, ' ').trim().slice(0, limit);
}

function optionalIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || !identifier.test(value)) return undefined;
  return value;
}

function optionalString(value: unknown, allowed?: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (allowed && !allowed.has(value)) return undefined;
  return value;
}

/**
 * Project a remote failure into the whitelisted summary. A malformed or
 * unrecognised record yields no summary rather than a partial one.
 */
export function safeErrorSummary(value: unknown): SafeErrorSummary | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const category = optionalString(record.category);
  if (!category || !categories.has(category)) return undefined;
  const retryable = record.retryable === true;
  const outcomeUnknown = record.outcomeUnknown === true;
  const providerCode = optionalIdentifier(record.providerCode);
  const code = optionalIdentifier(record.code);
  const detailCode = optionalIdentifier(record.detailCode);
  const origin = optionalString(record.origin, origins);
  const rawMessage = safeErrorText(record.message);
  const fallback = fallbackErrorMessageForCode(code);
  const message = fallback && (!rawMessage || rawMessage === GENERIC_FAILURE_MESSAGE) ? fallback : rawMessage;
  return {
    category: category as SafeErrorCategory,
    message,
    retryable,
    ...(outcomeUnknown ? { outcomeUnknown } : {}),
    ...(providerCode ? { providerCode } : {}),
    ...(code ? { code } : {}),
    ...(detailCode ? { detailCode } : {}),
    ...(origin ? { origin: origin as SafeErrorOrigin } : {}),
  };
}

/** One-line whitelisted failure digest for notices and ledger summaries (never raw provider text). */
export function readableErrorDigest(error: SafeErrorSummary): string {
  const tokens: string[] = [];
  if (error.code) tokens.push(`code=${error.code}`);
  if (error.detailCode) tokens.push(`detailCode=${error.detailCode}`);
  tokens.push(`category=${error.category}`);
  const message = safeErrorText(error.message) || '远端未提供失败说明';
  return `失败摘要：${tokens.join(' ')} message=${message}`;
}

/**
 * The compact failure facts a notice carries: the cause, its retry policy and
 * the safe public message, without the transport bookkeeping.
 */
export function noticeErrorSummary(value: unknown): SafeErrorSummary | undefined {
  const summary = safeErrorSummary(value);
  if (!summary) return undefined;
  return {
    category: summary.category, message: summary.message, retryable: summary.retryable,
    ...(summary.outcomeUnknown !== undefined ? { outcomeUnknown: summary.outcomeUnknown } : {}),
    ...(summary.providerCode ? { providerCode: summary.providerCode } : {}),
    ...(summary.code ? { code: summary.code } : {}),
    ...(summary.detailCode ? { detailCode: summary.detailCode } : {}),
  };
}
