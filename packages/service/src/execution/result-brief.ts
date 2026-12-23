/**
 * Frozen `resultBrief` for terminal attempts: bounded human summary for owner notifications
 * and execution_get, without replacing resultSummary / resultDigest.
 *
 * Contract:
 *  - The brief is a WRITE-ONCE projection of one terminal attempt. It never replaces
 *    `resultSummary` and never changes `resultDigest` / `resultRevision`.
 *  - `1session` is only asked for a `summarize` when the LOCAL reader is at least
 *    {@link SUMMARIZE_MIN_SESSION_READER}. An older, missing or failing reader degrades to the
 *    local bounded summary and records the reason in `meta.warnings` — it never throws and never
 *    blocks the completion notice.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { safeErrorText } from '../safe-error-summary.js';

export const RESULT_BRIEF_MAX_CHARS = 500;
export const SUMMARIZE_MIN_SESSION_READER = '0.12.15';
const TEXT_ARTIFACT_MAX_BYTES = 256 * 1024;
const SESSION_READER_EXEC_TIMEOUT_MS = 8_000;
const VERSION_PROBE_TIMEOUT_MS = 2_000;
const VERSION_CACHE_TTL_MS = 10 * 60_000;

export interface ResultBriefMeta {
  source: 'summarize' | 'fallback';
  sessionReaderVersion?: string;
  textArtifactPaths?: string[];
  warnings?: string[];
  frozenAt: string;
}

export interface ResultBriefInput {
  cwd?: string;
  resultSummary?: string;
  sessionId?: string;
  resultArtifacts?: unknown[];
  structuredResultRef?: unknown;
  sessionReaderExecutable?: string;
  now?: () => string;
}

export interface ResultBriefOutput {
  resultBrief: string;
  meta: ResultBriefMeta;
}

/** Parse `major.minor.patch` for capability gates (pre-release suffix ignored). */
export function parseSemverTriplet(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function semverAtLeast(version: string, minimum: string): boolean {
  const left = parseSemverTriplet(version);
  const right = parseSemverTriplet(minimum);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i++) {
    if (left[i]! > right[i]!) return true;
    if (left[i]! < right[i]!) return false;
  }
  return true;
}

/** Only a reader at (or above) the floor may produce a `summarize` brief. */
export function summarizeCapable(version: string | undefined): boolean {
  return Boolean(version && semverAtLeast(version, SUMMARIZE_MIN_SESSION_READER));
}

/** One probe per executable per TTL: the gateway must not spawn a process per poll. */
const versionCache = new Map<string, { version?: string; at: number }>();

export function resolveSessionReaderVersion(executable: string | undefined, current = Date.now()): string | undefined {
  if (!executable?.trim()) return undefined;
  const exe = executable.trim();
  const cached = versionCache.get(exe);
  if (cached && current - cached.at < VERSION_CACHE_TTL_MS) return cached.version;
  let version: string | undefined;
  try {
    const stdout = execFileSync(exe, ['--version'], { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf8' }).trim();
    version = /(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
  } catch { /* the reader may be missing or may not answer --version */ }
  if (!version) {
    try {
      const pkg = resolve(exe.replace(/\/$/, ''), '..', 'package.json');
      const raw = JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string };
      version = typeof raw.version === 'string' ? raw.version : undefined;
    } catch { version = undefined; }
  }
  versionCache.set(exe, { version, at: current });
  return version;
}

/** Test seam: forget the cached probe so a test can re-probe a fake reader. */
export function resetSessionReaderVersionCache(executable?: string): void {
  if (executable) versionCache.delete(executable);
  else versionCache.clear();
}

const sentenceEnd = /[。！？.!?…]\s*/gu;

/** ≤ maxChars UTF-16 units, ending on a sentence boundary when possible (never half a CJK sentence mid-clause). */
export function boundedSentenceSummary(text: string, maxChars = RESULT_BRIEF_MAX_CHARS): string {
  const cleaned = safeErrorText(text, 64 * 1024);
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars - 1);
  let lastEnd = -1;
  for (const match of slice.matchAll(sentenceEnd)) {
    const idx = match.index ?? -1;
    if (idx >= Math.floor(maxChars * 0.4)) lastEnd = idx + match[0].length;
  }
  const cut = lastEnd > 0 && lastEnd <= maxChars - 1
    ? slice.slice(0, lastEnd).trimEnd()
    : slice.trimEnd();
  const bounded = cut.endsWith('…') ? cut : `${cut}…`;
  return bounded.length <= maxChars ? bounded : `${bounded.slice(0, maxChars - 1)}…`;
}

function isTextMediaType(mediaType: unknown): boolean {
  return typeof mediaType === 'string' && (mediaType.startsWith('text/') || mediaType.includes('json') || mediaType.includes('markdown'));
}

function isTextArtifactPath(path: string): boolean {
  return /\.(md|txt|json|ya?ml|csv|log)$/i.test(path) || /summary|final|report/i.test(path);
}

/**
 * Collect the deterministic text-artifact paths of one attempt. Order is stable (host order first,
 * then the structured reference), duplicates collapse, and a binary artifact is never included.
 */
export function collectTextArtifactPaths(input: {
  resultArtifacts?: unknown[];
  structuredResultRef?: unknown;
}): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const path = value.trim();
    if (seen.has(path)) return;
    seen.add(path);
    paths.push(path);
  };
  for (const raw of input.resultArtifacts ?? []) {
    const item = raw as { path?: unknown; mediaType?: unknown };
    if (typeof item.path !== 'string') continue;
    if (isTextMediaType(item.mediaType) || isTextArtifactPath(item.path)) push(item.path);
  }
  if (typeof input.structuredResultRef === 'string') push(input.structuredResultRef);
  else if (input.structuredResultRef && typeof input.structuredResultRef === 'object') {
    for (const value of Object.values(input.structuredResultRef as Record<string, unknown>)) {
      if (typeof value === 'string' && isTextArtifactPath(value)) push(value);
    }
  }
  return paths;
}

function readBoundedTextFile(cwd: string | undefined, relOrAbs: string, budget: { remaining: number }): string {
  if (budget.remaining <= 0) return '';
  const base = cwd ? resolve(cwd) : process.cwd();
  const target = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(base, relOrAbs);
  if (cwd && !target.startsWith(base)) return '';
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > budget.remaining) return '';
    const bytes = readFileSync(target);
    budget.remaining -= bytes.byteLength;
    return bytes.toString('utf8').replace(/\u0000/g, '');
  } catch { return ''; }
}

function runSessionReaderText(executable: string, args: string[]): { text?: string; reason?: string } {
  try {
    const lower = executable.toLowerCase();
    const isScript = lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');
    const stdout = execFileSync(isScript ? process.execPath : executable,
      isScript ? [executable, ...args] : args,
      { encoding: 'utf8', timeout: SESSION_READER_EXEC_TIMEOUT_MS, maxBuffer: 512 * 1024 });
    return { text: stdout.trim() || undefined };
  } catch { return { reason: 'summarize_failed' }; }
}

function summarizeViaSessionReader(executable: string, sessionId: string, version: string): { text?: string; reason?: string } {
  if (!summarizeCapable(version)) return { reason: `session_reader_below_${SUMMARIZE_MIN_SESSION_READER}` };
  const raw = runSessionReaderText(executable, ['summarize', sessionId, '--json']);
  if (!raw.text) return { reason: raw.reason ?? 'summarize_failed' };
  try {
    const parsed = JSON.parse(raw.text) as { brief?: string; summary?: string; text?: string; narrative?: string; markdown?: string };
    const text = [parsed.brief, parsed.summary, parsed.text, parsed.narrative, parsed.markdown]
      .find(value => typeof value === 'string' && value.trim());
    return text ? { text: text.trim() } : { reason: 'summarize_empty' };
  } catch { return { reason: 'summarize_invalid_json' }; }
}

/**
 * Generate one freeze-ready brief (never throws; records the reason in `meta.warnings`).
 *
 * Precedence: `1session summarize` (only on a capable reader) → the attempt's text artifacts →
 * the bounded `resultSummary`. Every text artifact is read, so a multi-artifact attempt is never
 * silently dropped; unreadable paths become observable warnings instead of noise.
 */
export function generateResultBrief(input: ResultBriefInput): ResultBriefOutput {
  const now = input.now?.() ?? new Date().toISOString();
  const executable = input.sessionReaderExecutable ?? '1session';
  const version = resolveSessionReaderVersion(executable);
  const warnings: string[] = [];
  const paths = collectTextArtifactPaths(input);
  const budget = { remaining: TEXT_ARTIFACT_MAX_BYTES };
  const artifactTexts: string[] = [];
  const seenDigests = new Set<string>();
  for (const path of paths) {
    const chunk = readBoundedTextFile(input.cwd, path, budget);
    if (!chunk) { warnings.push(`artifact_unreadable:${path}`); continue; }
    const digest = createHash('sha256').update(chunk).digest('hex');
    if (seenDigests.has(digest)) { warnings.push(`artifact_duplicate:${path}`); continue; }
    seenDigests.add(digest);
    artifactTexts.push(chunk);
  }
  if (paths.length > 1) warnings.push(`multi_text_artifacts:${paths.length}`);
  const combinedArtifacts = artifactTexts.join('\n\n---\n\n');
  let text: string | undefined;
  let source: ResultBriefMeta['source'] = 'fallback';
  if (input.sessionId?.trim() && /^[\w:.-]+$/.test(input.sessionId.trim())) {
    const fromReader = summarizeViaSessionReader(executable, input.sessionId.trim(), version ?? '0.0.0');
    if (fromReader.reason) warnings.push(fromReader.reason);
    if (fromReader.text) { text = fromReader.text; source = 'summarize'; }
  } else if (input.sessionId?.trim()) {
    warnings.push('unsafe_session_id');
  }
  if (!text && combinedArtifacts.trim()) {
    text = combinedArtifacts;
    warnings.push('brief_from_text_artifacts');
  }
  if (!text) text = input.resultSummary ?? '';
  const resultBrief = boundedSentenceSummary(text);
  if (!resultBrief) {
    return {
      resultBrief: '任务已完成，详细结果请通过 execution_get 查询。',
      meta: { source: 'fallback', frozenAt: now, ...(version ? { sessionReaderVersion: version } : {}), warnings: [...warnings, 'empty_source'] },
    };
  }
  return {
    resultBrief,
    meta: {
      source,
      frozenAt: now,
      ...(version ? { sessionReaderVersion: version } : {}),
      ...(paths.length ? { textArtifactPaths: paths } : {}),
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

export function resultBriefIdentity(brief: string, meta: ResultBriefMeta): string {
  return createHash('sha256').update(JSON.stringify([brief, meta.source, meta.frozenAt])).digest('hex');
}
