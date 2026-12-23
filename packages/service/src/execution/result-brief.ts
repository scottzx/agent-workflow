/**
 * Frozen `resultBrief` for terminal attempts: bounded human summary for owner notifications
 * and execution_get, without replacing resultSummary / resultDigest.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { safeErrorText } from '../safe-error-summary.js';

export const RESULT_BRIEF_MAX_CHARS = 500;
const SUMMARIZE_MIN_SESSION_READER = '0.12.15';
const TEXT_ARTIFACT_MAX_BYTES = 256 * 1024;
const SESSION_READER_EXEC_TIMEOUT_MS = 8_000;

export interface ResultBriefMeta {
  source: 'summarize' | 'digest' | 'trajectory_brief' | 'fallback';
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

export function resolveSessionReaderVersion(executable: string | undefined): string | undefined {
  if (!executable?.trim()) return undefined;
  const exe = executable.trim();
  try {
    const stdout = execFileSync(exe, ['--version'], { timeout: 2_000, encoding: 'utf8' }).trim();
    const fromLine = /(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
    if (fromLine) return fromLine;
  } catch { /* fall through to package.json */ }
  try {
    const pkg = resolve(exe.replace(/\/$/, ''), '..', 'package.json');
    const raw = JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string };
    return typeof raw.version === 'string' ? raw.version : undefined;
  } catch { return undefined; }
}

export function summarizeCapable(version: string | undefined): boolean {
  return Boolean(version && semverAtLeast(version, SUMMARIZE_MIN_SESSION_READER));
}

const sentenceEnd = /[。！？.!?…]\s*/gu;

/** ≤ maxChars UTF-16 units, ending on a sentence boundary when possible (never half a CJK sentence mid-clause). */
export function boundedSentenceSummary(text: string, maxChars = RESULT_BRIEF_MAX_CHARS): string {
  const cleaned = safeErrorText(text, 64 * 1024);
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars);
  let lastEnd = -1;
  for (const match of slice.matchAll(sentenceEnd)) {
    const idx = match.index ?? -1;
    if (idx >= Math.floor(maxChars * 0.4)) lastEnd = idx + match[0].length;
  }
  const cut = lastEnd > 0 ? slice.slice(0, lastEnd).trimEnd() : slice.trimEnd();
  return cut.endsWith('…') ? cut : `${cut}…`;
}

function isTextMediaType(mediaType: unknown): boolean {
  return typeof mediaType === 'string' && (mediaType.startsWith('text/') || mediaType.includes('json') || mediaType.includes('markdown'));
}

function isTextArtifactPath(path: string): boolean {
  return /\.(md|txt|json|ya?ml|csv|log)$/i.test(path) || path.endsWith('/SUMMARY') || path.includes('manifest');
}

/** Collect deterministic text paths from host artifacts (order stable). */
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
  if (!target.startsWith(base) && cwd) return '';
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > budget.remaining) return '';
    const bytes = readFileSync(target);
    budget.remaining -= bytes.byteLength;
    return bytes.toString('utf8').replace(/\u0000/g, '');
  } catch { return ''; }
}

function runSessionReaderText(executable: string, args: string[]): string | undefined {
  try {
    const lower = executable.toLowerCase();
    const isScript = lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs');
    const stdout = execFileSync(isScript ? process.execPath : executable,
      isScript ? [executable, ...args] : args,
      { encoding: 'utf8', timeout: SESSION_READER_EXEC_TIMEOUT_MS, maxBuffer: 512 * 1024 });
    return stdout.trim() || undefined;
  } catch { return undefined; }
}

function summarizeViaSessionReader(executable: string, sessionId: string, version: string): { text?: string; source: ResultBriefMeta['source']; warnings?: string[] } {
  const warnings: string[] = [];
  if (summarizeCapable(version)) {
    const digestJson = runSessionReaderText(executable, ['digest', sessionId, '--focus', 'full', '--json']);
    if (digestJson) {
      try {
        const parsed = JSON.parse(digestJson) as { digest?: string; narrative?: string; summary?: string };
        const text = typeof parsed.digest === 'string' ? parsed.digest
          : typeof parsed.narrative === 'string' ? parsed.narrative
            : typeof parsed.summary === 'string' ? parsed.summary : undefined;
        if (text?.trim()) return { text: text.trim(), source: 'summarize' };
      } catch { warnings.push('summarize_invalid_json'); }
    } else {
      warnings.push('summarize_failed');
    }
  } else {
    warnings.push(`session_reader_below_${SUMMARIZE_MIN_SESSION_READER}`);
  }
  const trajectoryJson = runSessionReaderText(executable, ['trajectory', sessionId, '--view', 'brief', '--no-index', '--json']);
  if (trajectoryJson) {
    try {
      const parsed = JSON.parse(trajectoryJson) as { markdown?: string };
      if (typeof parsed.markdown === 'string' && parsed.markdown.trim()) {
        return { text: parsed.markdown.trim(), source: 'trajectory_brief', warnings };
      }
    } catch { warnings.push('trajectory_invalid_json'); }
  }
  const digestOnly = runSessionReaderText(executable, ['digest', sessionId, '--focus', 'review', '--json']);
  if (digestOnly) {
    try {
      const parsed = JSON.parse(digestOnly) as { digest?: string };
      if (parsed.digest?.trim()) return { text: parsed.digest.trim(), source: 'digest', warnings };
    } catch { /* ignore */ }
  }
  return { source: 'fallback', warnings };
}

/** Generate one freeze-ready brief (never throws; records warnings in meta). */
export function generateResultBrief(input: ResultBriefInput): ResultBriefOutput {
  const now = input.now?.() ?? new Date().toISOString();
  const executable = input.sessionReaderExecutable ?? '1session';
  const version = resolveSessionReaderVersion(executable);
  const warnings: string[] = [];
  const paths = collectTextArtifactPaths(input);
  const budget = { remaining: TEXT_ARTIFACT_MAX_BYTES };
  const artifactTexts: string[] = [];
  for (const path of paths) {
    const chunk = readBoundedTextFile(input.cwd, path, budget);
    if (chunk) artifactTexts.push(chunk);
    else if (path) warnings.push(`artifact_unreadable:${path}`);
  }
  const combinedArtifacts = artifactTexts.join('\n\n---\n\n');
  let text: string | undefined;
  let source: ResultBriefMeta['source'] = 'fallback';
  if (input.sessionId?.trim() && /^[\w:.-]+$/.test(input.sessionId.trim())) {
    const fromReader = summarizeViaSessionReader(executable, input.sessionId.trim(), version ?? '0.0.0');
    if (fromReader.warnings?.length) warnings.push(...fromReader.warnings);
    if (fromReader.text) {
      text = fromReader.text;
      source = fromReader.source;
    }
  }
  if (!text && combinedArtifacts.trim()) {
    text = combinedArtifacts;
    source = 'fallback';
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

