/**
 * Conservative classifiers for standalone provider error banners emitted as plain assistant text
 * when a CLI/ACP backend finishes a turn with `end_turn` instead of returning a structured error.
 */

export interface StandaloneProviderErrorMatch {
  category: 'quota' | 'rate_limit' | 'auth' | 'timeout';
  code: 'QUOTA' | 'RATE_LIMIT' | 'AUTH' | 'TIMEOUT';
  retryable: boolean;
  /** Canonical safe message only; raw provider text is never forwarded. */
  message: string;
}

const BANNER_PREFIX = String.raw`^(?:[\u26a0\u274c\u2757]\ufe0f?\s*)?(?:(?:api\s+)?error(?:\s*\(\d{3}\))?:\s*)?`;
const BANNER_TAIL = String.raw`(?:(?:\s*[:—–-]\s*|\s*[\(\[]|\s*[.!?]*(?:\s*$))|(?:\s*[.!?]*\r?\n(?:please|try|retry|switch|upgrade|visit|see|check|contact|your|you|we|run|re-?authenticate|log\s*in|sign\s*in|wait|error|code|status|details?)\b)|(?:\.\s+(?:please|try|retry|switch|upgrade|visit|see|check|contact|your|you|we|run|re-?authenticate|log\s*in|sign\s*in|wait|billing|quota)\b))`;

const BANNER_RULES: ReadonlyArray<{
  pattern: RegExp;
  match: StandaloneProviderErrorMatch;
}> = [
  {
    pattern: new RegExp(
      `${BANNER_PREFIX}(?:third[- ]party\\s+quota\\s+reached|quota\\s+(?:reached|exceeded|exhausted)|insufficient[_\\s]+quota|quota_exhausted|ACCOUNT_QUOTA|you\\s+have\\s+reached\\s+your\\s+(?:usage|quota|plan)\\s+limit|usage\\s+limit\\s+reached|credit\\s+balance\\s+is\\s+too\\s+low|billing\\s+hard\\s+limit\\s+has\\s+been\\s+reached)${BANNER_TAIL}`,
      'i',
    ),
    match: {
      category: 'quota',
      code: 'QUOTA',
      retryable: false,
      message: 'Provider quota exhausted.',
    },
  },
  {
    pattern: new RegExp(
      `${BANNER_PREFIX}(?:rate\\s*limit\\s*(?:reached|exceeded)|too\\s+many\\s+requests|(?:http\\s*)?429\\b(?:\\s+too\\s+many\\s+requests)?)${BANNER_TAIL}`,
      'i',
    ),
    match: {
      category: 'rate_limit',
      code: 'RATE_LIMIT',
      retryable: true,
      message: 'Provider rate limit reached.',
    },
  },
  {
    pattern: new RegExp(
      `${BANNER_PREFIX}(?:invalid\\s+api\\s+key|authentication\\s+failed|unauthorized\\b|not\\s+logged\\s+in|please\\s+run\\s+\`?\\/?login\`?|sign[- ]?in\\s+required)${BANNER_TAIL}`,
      'i',
    ),
    match: {
      category: 'auth',
      code: 'AUTH',
      retryable: false,
      message: 'Provider authentication required.',
    },
  },
  {
    pattern: new RegExp(
      `${BANNER_PREFIX}(?:overloaded_error|service\\s+unavailable\\b|bad\\s+gateway\\b|gateway\\s+timeout\\b|request\\s+timed?\\s*out\\b|etimedout\\b|econnreset\\b|econnrefused\\b|fetch\\s+failed\\b|socket\\s+hang\\s+up\\b)${BANNER_TAIL}`,
      'i',
    ),
    match: {
      category: 'timeout',
      code: 'TIMEOUT',
      retryable: true,
      message: 'ACP execution timed out.',
    },
  },
];

/**
 * Detect short, standalone provider error banners (≤400 chars, ≤4 non-empty lines, not a Markdown
 * heading) so prose reports that merely mention quota/rate-limit/auth never trigger false failures.
 */
export function detectStandaloneProviderErrorText(text: string): StandaloneProviderErrorMatch | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 400) return undefined;
  if (/^#{1,6}\s/.test(trimmed)) return undefined;
  const nonEmptyLines = trimmed.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (nonEmptyLines.length > 4) return undefined;
  for (const rule of BANNER_RULES) {
    if (rule.pattern.test(trimmed)) return { ...rule.match };
  }
  return undefined;
}
