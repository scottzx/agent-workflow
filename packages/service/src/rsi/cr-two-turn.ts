/**
 * Same-session two-turn cross-model review (CR) gate and generic script-gate bounce feedback.
 *
 * Turn 1 of one review session must emit a strict L3 contract report (see QA.md):
 *   ## VERDICT         -> exactly one of `PASS` / `CHANGES_REQUESTED`
 *   ## MUST            -> only `无` / `none` when there is no blocker
 *   ## VERIFIED_CHECKS -> must be non-empty
 * `validateCrStage1Gate` is fail-closed: a missing heading, a dual conclusion, a non-empty MUST
 * or an empty VERIFIED_CHECKS never counts as PASS.
 *
 * Turn 2 reuses the same review session and only emits `## RUBRIC_OBSERVE` C1–C6 scores with
 * `path:line` citations. It never re-runs the whole diff and never changes the turn-1 verdict.
 *
 * `formatScriptGateBounceFeedback` turns a failed deterministic script gate into structured
 * rework feedback: exit code + a sanitized, length-capped error log (default 4000 chars) with
 * deterministic redaction of tokens / secrets / passwords / cookies / bearer credentials.
 */

export const DEFAULT_RUBRIC_PATH = '.1agents/roles/pr-delivery/rubric.json';
export const DEFAULT_BOUNCE_LOG_MAX_CHARS = 4000;

export type CrStage1Verdict = 'PASS' | 'CHANGES_REQUESTED';

export interface CrStage1GateResult {
  passed: boolean;
  verdict?: CrStage1Verdict;
  verifiedChecksCount: number;
  /** True when the `## MUST` section carries no blocking item (only `无` / `none`-style lines). */
  mustClear: boolean;
  reason?: string;
}

const VERDICT_TOKEN = /\b(CHANGES_REQUESTED|PASS)\b/gi;

/** Clear-MUST phrases that count as "no blocker". Deliberately narrow but tolerant of common spellings. */
const CLEAR_MUST_PHRASES = new Set([
  '无', '无阻塞项', '无阻塞缺陷', '无必须项', '无必须修改', 'none', 'n/a', 'na', 'nil',
  'no must', 'no must issues', 'no issues', 'empty',
]);

interface H2Section {
  label: 'verdict' | 'must' | 'verified_checks' | undefined;
  title: string;
  body: string;
}

interface FenceState {
  char: '`' | '~';
  len: number;
}

function fenceMarker(line: string): FenceState | undefined {
  const match = /^(?: {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return undefined;
  return { char: match[1][0] as '`' | '~', len: match[1].length };
}

function stripFences(text: string): string {
  const kept: string[] = [];
  let fence: FenceState | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = fenceMarker(line);
    if (marker && (!fence || (marker.char === fence.char && marker.len >= fence.len))) {
      fence = fence ? undefined : marker;
      continue;
    }
    if (!fence) kept.push(line);
  }
  return kept.join('\n');
}

function canonicalLabel(title: string): H2Section['label'] {
  const core = title.replace(/\*\*|__/g, '').replace(/[:：].*$/, '').trim().toUpperCase();
  if (core === 'VERDICT') return 'verdict';
  if (core === 'MUST') return 'must';
  if (core === 'VERIFIED_CHECKS' || core === 'VERIFIED CHECKS') return 'verified_checks';
  return undefined;
}

function splitH2Sections(markdown: string): H2Section[] {
  const lines = markdown.split(/\r?\n/);
  const sections: H2Section[] = [];
  let current: { title: string; lines: string[] } | undefined;
  let fence: FenceState | undefined;
  const flush = () => {
    if (!current) return;
    sections.push({ label: canonicalLabel(current.title), title: current.title, body: current.lines.join('\n') });
    current = undefined;
  };
  for (const line of lines) {
    const marker = fenceMarker(line);
    if (marker && (!fence || (marker.char === fence.char && marker.len >= fence.len))) {
      fence = fence ? undefined : marker;
      if (current) current.lines.push(line);
      continue;
    }
    if (fence) {
      if (current) current.lines.push(line);
      continue;
    }
    const heading = /^##(?!#)\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const raw = heading[1]!.trim();
      const label = canonicalLabel(raw);
      const inlineBody: string[] = [];
      let title = raw;
      if (label) {
        // Support inline section bodies such as `## VERDICT: PASS` / `## MUST: 无` by peeling the
        // content after the first colon into the section body (the label keeps its canonical form).
        const inline = /^([^:：]+)[:：]\s*(.*)$/.exec(raw);
        if (inline && canonicalLabel(inline[1]!.trim()) === label) {
          title = inline[1]!.trim();
          const rest = inline[2]!.trim();
          if (rest) inlineBody.push(rest);
        }
      }
      current = { title, lines: inlineBody };
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();
  return sections;
}

function normalizeMustLine(line: string): string {
  let text = line.trim().replace(/^(?:(?:[-+>]|•)\s+|\*\s+)+/, '').trim();
  let wrapped = true;
  while (wrapped) {
    wrapped = false;
    for (const mark of ['**', '__', '`', '*', '_']) {
      if (text.startsWith(mark) && text.endsWith(mark) && text.length > mark.length * 2) {
        const inner = text.slice(mark.length, -mark.length).trim();
        if (inner) { text = inner; wrapped = true; break; }
      }
    }
  }
  return text.replace(/[\s。．.!?！？,，;；:：、]+$/g, '').trim().toLowerCase();
}

function isClearPhrase(value: string): boolean {
  if (!value) return true;
  if (CLEAR_MUST_PHRASES.has(value)) return true;
  return /^无（[^）]*）$/.test(value) || /^无\([^)]*\)$/.test(value);
}

function mustBodyIsClear(body: string): boolean {
  // Do NOT strip fences here: a real blocker hidden inside a fenced block must stay visible to the
  // gate (stripping would fail-open). Any fence marker or fenced line is itself a non-clear phrase,
  // so it fails closed. A blank `## MUST` is not a positive "no blocker" statement either.
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  return lines.every(line => isClearPhrase(normalizeMustLine(line)));
}

function countVerifiedChecks(body: string): number {
  const meaningful = stripFences(body)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !isClearPhrase(normalizeMustLine(line)));
  if (!meaningful.length) return 0;
  const bullets = meaningful.filter(line => /^(?:[-*+]|\d+\.)\s+\S/.test(line));
  return bullets.length || meaningful.length;
}

function verdictTokens(body: string): CrStage1Verdict[] {
  const visible = stripFences(body);
  const found: CrStage1Verdict[] = [];
  for (const match of visible.matchAll(VERDICT_TOKEN)) {
    found.push(match[1]!.toUpperCase() as CrStage1Verdict);
  }
  return found;
}

/**
 * Strict stage-1 gate for the first turn of the same-session CR. Returns `{ passed: true }` only
 * for a uniquely-PASS report whose MUST section is clear and whose VERIFIED_CHECKS is non-empty.
 * Everything else is fail-closed with a machine-readable `reason`.
 */
export function validateCrStage1Gate(reportText: string): CrStage1GateResult {
  const sections = splitH2Sections(typeof reportText === 'string' ? reportText : '');
  const verdictSections = sections.filter(section => section.label === 'verdict');
  const mustSections = sections.filter(section => section.label === 'must');
  const verifiedSections = sections.filter(section => section.label === 'verified_checks');

  const verdicts = new Set<CrStage1Verdict>();
  for (const section of verdictSections) {
    for (const token of verdictTokens(section.body)) verdicts.add(token);
  }
  const verdict = verdicts.size === 1 ? [...verdicts][0] : undefined;
  const mustClear = mustSections.length > 0
    && mustSections.every(section => mustBodyIsClear(section.body));
  const verifiedChecksCount = verifiedSections.reduce((sum, section) => sum + countVerifiedChecks(section.body), 0);

  const fail = (reason: string): CrStage1GateResult => ({
    passed: false,
    ...(verdict ? { verdict } : {}),
    verifiedChecksCount,
    mustClear,
    reason,
  });

  if (verdictSections.length === 0) return fail('missing_verdict_heading');
  if (verdictSections.length > 1) return fail('duplicate_verdict_heading');
  if (verdicts.size === 0) return fail('verdict_value_missing');
  if (verdicts.size > 1) return fail('dual_verdict_conclusion');
  if (verdict !== 'PASS') return fail('verdict_not_pass');
  if (mustSections.length === 0) return fail('missing_must_heading');
  if (!mustClear) return fail('must_not_clear');
  if (verifiedSections.length === 0) return fail('missing_verified_checks_heading');
  if (verifiedChecksCount === 0) return fail('verified_checks_empty');

  return { passed: true, verdict, verifiedChecksCount, mustClear };
}

/**
 * Build the turn-2 follow-up prompt for the *same* review session. It must reuse the prior turn's
 * context and only append a `## RUBRIC_OBSERVE` block with C1–C6 scores and `path:line` evidence;
 * it must not re-run the full diff and must not change the stage-1 verdict.
 */
export function buildRubricObserveFollowUpPrompt(options: { rubricPath?: string } = {}): string {
  const rubricPath = options.rubricPath ?? DEFAULT_RUBRIC_PATH;
  return [
    '继续在同一次审查会话中作答：复用前文已经核验过的提交与 diff 上下文，不要重复重跑全量 diff。',
    `只输出一个 ## RUBRIC_OBSERVE 区块，对照 ${rubricPath} 给 C1–C6 打分并引证。`,
    '每条按 `C1 met=1 evidence=<path:line 或引文> — 一句话理由` 写；C1/C2/C3/C5/C6 为二元，C4 用 0/1/2 三档，C6 为负向条目，met=1 表示命中。',
    '这一段是 observe-only：不改变第一段的 ## VERDICT，也不替代脚本关口 checks/l1-gate.mjs 的确定性结论。',
  ].join('\n');
}

const BEARER_TOKEN = /(\bbearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const AUTH_HEADER = /(\bauthorization\s*[:=]\s*)([^\r\n]+)/gi;
// Sensitive keys may carry arbitrary prefixes/suffixes (`access_token`, `GITHUB_TOKEN`,
// `AWS_SECRET_ACCESS_KEY`, `db_password`, `client_secret`, ...), so match the keyword anywhere
// inside a run of key characters instead of relying on a word boundary. The value may contain
// spaces and runs to the end of the line or the next `,`/`;` separator, so a multi-word secret
// such as `password=my secret NNN` is fully redacted instead of leaking `secret NNN`.
const SENSITIVE_KEY_VALUE =
  /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|cookie)[A-Za-z0-9_.-]*[ \t]*[:=][ \t]*)("[^"]*"|'[^']*'|[^\r\n,;]+)/gi;

/** Deterministic redaction: every sensitive key/value and bearer credential becomes `[REDACTED]`. */
function redactSecrets(text: string): string {
  return text
    .replace(BEARER_TOKEN, '$1[REDACTED]')
    .replace(AUTH_HEADER, '$1[REDACTED]')
    .replace(SENSITIVE_KEY_VALUE, '$1[REDACTED]');
}

/**
 * Redact then cap a bounce log. Redaction happens before truncation so a partially cut secret can
 * never survive, and the returned string is never longer than `maxChars` (default 4000).
 */
export function sanitizeBounceLog(text: string, maxChars: number = DEFAULT_BOUNCE_LOG_MAX_CHARS): string {
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_BOUNCE_LOG_MAX_CHARS;
  const redacted = redactSecrets(typeof text === 'string' ? text : String(text ?? ''));
  if (redacted.length <= cap) return redacted;
  const marker = '\n…[truncated]';
  if (cap <= marker.length) return redacted.slice(0, cap);
  return redacted.slice(0, cap - marker.length) + marker;
}

export interface ScriptGateBounceInput {
  checkId: string;
  exitCode: number;
  stdout?: string;
  stderr?: string;
  summary?: string;
  maxChars?: number;
}

/**
 * Structured rework feedback for a failed deterministic script gate: check id, exit code, an
 * optional redacted summary, and the redacted + truncated error log.
 */
export function formatScriptGateBounceFeedback(input: ScriptGateBounceInput): string {
  const maxChars = input.maxChars ?? DEFAULT_BOUNCE_LOG_MAX_CHARS;
  const rawLog = [input.stdout, input.stderr]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  const log = sanitizeBounceLog(rawLog, maxChars);
  const summary = input.summary ? redactSecrets(input.summary) : undefined;
  const lines = [`脚本关口打回（script gate bounce）：check=${input.checkId}，退出码=${input.exitCode}`];
  if (summary) lines.push(`摘要：${summary}`);
  lines.push(`错误日志（已脱敏，上限 ${maxChars} 字符）：`);
  lines.push(log.length ? log : '（无输出）');
  return lines.join('\n');
}
