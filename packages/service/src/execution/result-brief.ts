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
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { safeErrorText } from '../safe-error-summary.js';

const require = createRequire(import.meta.url);
const SESSION_READER_PACKAGE = '@1agents/session-reader';

export const RESULT_BRIEF_MAX_CHARS = 500;
export const SUMMARIZE_MIN_SESSION_READER = '0.12.15';
const TEXT_ARTIFACT_MAX_BYTES = 256 * 1024;
const SESSION_READER_EXEC_TIMEOUT_MS = 8_000;
const VERSION_PROBE_TIMEOUT_MS = 2_000;
const VERSION_CACHE_TTL_MS = 10 * 60_000;

export interface ResultBriefMeta {
  source: 'explicit_submit' | 'summarize' | 'fallback';
  sessionReaderVersion?: string;
  textArtifactPaths?: string[];
  warnings?: string[];
  frozenAt: string;
}

export interface ResultBriefInput {
  cwd?: string;
  executionStatus?: string;
  /** Highest-priority summary explicitly submitted via `task_submit` or `ticket_submit.summary`. */
  explicitSummary?: string;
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

function readSessionReaderPackageVersion(pkgPath: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
    if (raw.name !== SESSION_READER_PACKAGE || typeof raw.version !== 'string') return undefined;
    return parseSemverTriplet(raw.version) ? raw.version.trim() : undefined;
  } catch { return undefined; }
}

/** Walk up from a resolved binary path to locate its owning `@1agents/session-reader` package.json. */
function findSessionReaderVersionFromPath(executablePath: string): string | undefined {
  let realPath: string;
  try { realPath = realpathSync(executablePath); } catch { return undefined; }
  let dir = dirname(realPath);
  for (;;) {
    const found = readSessionReaderPackageVersion(join(dir, 'package.json'));
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function findExecutableOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, `${name}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch { /* continue scanning PATH */ }
    }
  }
  return undefined;
}

function probeVersionFlag(exe: string): string | undefined {
  try {
    const stdout = execFileSync(exe, ['--version'], { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf8' }).trim();
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
  } catch { return undefined; }
}

export function resolveSessionReaderVersion(executable: string | undefined, current = Date.now()): string | undefined {
  if (!executable?.trim()) return undefined;
  const exe = executable.trim();
  const cached = versionCache.get(exe);
  if (cached && current - cached.at < VERSION_CACHE_TTL_MS) return cached.version;
  let version: string | undefined;
  const hasPathSep = exe.includes('/') || exe.includes('\\');
  if (hasPathSep) {
    // Prefer real package metadata first: `@1agents/session-reader@0.12.15` has no `--version` flag.
    version = findSessionReaderVersionFromPath(exe) ?? probeVersionFlag(exe);
  } else {
    const onPath = findExecutableOnPath(exe);
    if (onPath) version = findSessionReaderVersionFromPath(onPath);
    if (!version) version = probeVersionFlag(exe);
    if (!version && exe === '1session') {
      try {
        version = readSessionReaderPackageVersion(require.resolve(`${SESSION_READER_PACKAGE}/package.json`));
      } catch { version = undefined; }
    }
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

function trimTrailingHighSurrogate(value: string): string {
  if (!value.length) return value;
  const last = value.charCodeAt(value.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? value.slice(0, -1) : value;
}

/** ≤ maxChars UTF-16 units, ending on a sentence boundary when possible (never splitting surrogate pairs). */
export function boundedSentenceSummary(text: string, maxChars = RESULT_BRIEF_MAX_CHARS): string {
  const cleaned = safeErrorText(text, 64 * 1024);
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const maxContent = Math.max(0, maxChars - 1);
  const slice = trimTrailingHighSurrogate(cleaned.slice(0, maxContent));
  let lastEnd = -1;
  for (const match of slice.matchAll(sentenceEnd)) {
    const idx = match.index ?? -1;
    if (idx >= Math.floor(maxChars * 0.4)) lastEnd = idx + match[0].length;
  }
  const cut = trimTrailingHighSurrogate((lastEnd > 0 && lastEnd <= maxContent
    ? slice.slice(0, lastEnd).trimEnd()
    : slice.trimEnd()));
  const bounded = cut.endsWith('…') ? cut : `${cut}…`;
  return bounded.length <= maxChars ? bounded : `${trimTrailingHighSurrogate(bounded.slice(0, maxContent))}…`;
}

const BINARY_MEDIA_TYPE_PREFIXES = [
  'image/', 'audio/', 'video/', 'font/',
  'application/pdf', 'application/octet-stream', 'application/zip', 'application/gzip',
  'application/x-tar', 'application/x-7z-compressed', 'application/x-rar-compressed',
  'application/vnd.openxmlformats-officedocument.', 'application/vnd.ms-',
];

const BINARY_ARTIFACT_EXT = /\.(pdf|png|jpe?g|gif|webp|bmp|ico|svgz?|mp[34]|mov|avi|mkv|wav|flac|zip|tar|gz|bz2|xz|7z|rar|pptx?|xlsx?|docx?|bin|exe|dll|so|dylib|wasm|woff2?|ttf|otf|sqlite3?|db)$/i;

function isBinaryArtifact(path: string, mediaType: unknown): boolean {
  if (typeof mediaType === 'string') {
    const lower = mediaType.trim().toLowerCase();
    if (BINARY_MEDIA_TYPE_PREFIXES.some(prefix => lower.startsWith(prefix))) return true;
  }
  return BINARY_ARTIFACT_EXT.test(path.trim());
}

const NON_PROSE_MEDIA_TYPES = new Set([
  'text/html', 'text/css', 'text/javascript', 'application/javascript', 'application/xhtml+xml', 'image/svg+xml',
]);

const NON_PROSE_ARTIFACT_EXT = /\.(html?|css|js|mjs|cjs|ts|mts|cts|tsx|jsx|svg)$/i;

function isTextMediaType(mediaType: unknown): boolean {
  if (typeof mediaType !== 'string') return false;
  const lower = mediaType.split(';', 1)[0]!.trim().toLowerCase();
  if (NON_PROSE_MEDIA_TYPES.has(lower)) return false;
  return lower.startsWith('text/') || lower.includes('json') || lower.includes('markdown');
}

function isTextArtifactPath(path: string): boolean {
  const trimmed = path.trim();
  if (NON_PROSE_ARTIFACT_EXT.test(trimmed)) return false;
  return /\.(md|txt|json|ya?ml|csv|log)$/i.test(trimmed) || /summary|final|report/i.test(trimmed);
}

const HTML_DOC_PREFIX_RE = /^(?:```(?:html?|xml|svg)[^\n]*\r?\n)?\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<style[\s>]|<svg[\s>]|<body[\s>]|<div[\s>])/i;
const HTML_TITLE_RE = /<title[^>]*>([^<]{1,120})<\/title>/i;
const FENCED_BLOCK_RE = /^```([a-zA-Z0-9_+-]*)[ \t]*\r?\n/;
const PROSE_FENCE_LANGS = new Set(['md', 'markdown', 'text', 'txt']);
const JSON_OBJECT_PREFIX_RE = /^[\[{]\s*"[^"]+"\s*:/;
const INTERNAL_RESULT_METADATA_RE = /^result-metadata\.[^/\\]+\.json$/i;

function isInternalResultMetadataPath(path: string): boolean {
  const trimmed = path.trim();
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  return INTERNAL_RESULT_METADATA_RE.test(base);
}

function classifyNonProsePayload(trimmed: string): 'html' | 'code_fence' | 'json' | undefined {
  if (!trimmed) return undefined;
  if (HTML_DOC_PREFIX_RE.test(trimmed)) return 'html';
  const fenceMatch = FENCED_BLOCK_RE.exec(trimmed);
  if (fenceMatch) {
    const lang = (fenceMatch[1] ?? '').toLowerCase();
    if (!PROSE_FENCE_LANGS.has(lang)) return 'code_fence';
  }
  if (trimmed.length > 160 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    let isJsonBlob = JSON_OBJECT_PREFIX_RE.test(trimmed);
    if (!isJsonBlob) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        isJsonBlob = Boolean(parsed && typeof parsed === 'object');
      } catch {
        isJsonBlob = false;
      }
    }
    if (isJsonBlob) return 'json';
  }
  return undefined;
}

/**
 * Prevent raw HTML/CSS/code/JSON payloads from leaking into completion `resultBrief` text.
 * Non-completed rounds keep their original diagnostic text untouched so failures are never masked.
 */
export function sanitizeNoticeBrief(
  text: string,
  options: { maxChars?: number; artifactPaths?: string[]; executionStatus?: string; preserveShortProse?: boolean } = {},
): string {
  const maxChars = options.maxChars ?? RESULT_BRIEF_MAX_CHARS;
  if (options.executionStatus !== undefined && options.executionStatus !== 'completed') {
    return boundedSentenceSummary(text, maxChars);
  }
  const trimmed = text.trim();
  if (!trimmed) return '';
  const nonProse = classifyNonProsePayload(trimmed);
  if (nonProse === 'html') {
    const titleMatch = HTML_TITLE_RE.exec(trimmed);
    const title = titleMatch ? safeErrorText(titleMatch[1]!, 120) : '';
    return title
      ? `已生成 HTML 文档《${title}》（正文为源码，请按 jobId 查详情）。`
      : '已生成 HTML 文档（正文为源码，请按 jobId 查详情）。';
  }
  const fenceMatch = FENCED_BLOCK_RE.exec(trimmed);
  if (fenceMatch && !nonProse) {
    const inner = trimmed.slice(fenceMatch[0].length).replace(/\r?\n```\s*$/, '');
    return boundedSentenceSummary(inner, maxChars);
  }
  if (nonProse === 'code_fence') {
    const paths = options.artifactPaths?.filter(Boolean) ?? [];
    const artifactHint = paths.length ? `产物：${paths.slice(0, 3).join('、')}；` : '';
    return `已输出代码内容（${artifactHint}请按 jobId 查详情）。`;
  }
  if (nonProse === 'json') {
    return '已返回结构化 JSON 数据（请按 jobId 查详情）。';
  }
  if (options.preserveShortProse && trimmed.length <= maxChars && Buffer.byteLength(trimmed) <= 48 * 1024) {
    return trimmed;
  }
  return boundedSentenceSummary(text, maxChars);
}

/**
 * Collect the deterministic text-artifact paths of one attempt. Order is stable (host order first,
 * then the structured reference), duplicates collapse, and binary artifacts are always excluded.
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
    if (isInternalResultMetadataPath(item.path)) continue;
    if (isBinaryArtifact(item.path, item.mediaType)) continue;
    if (isTextMediaType(item.mediaType) || isTextArtifactPath(item.path)) push(item.path);
  }
  if (typeof input.structuredResultRef === 'string') {
    if (!isInternalResultMetadataPath(input.structuredResultRef) && !isBinaryArtifact(input.structuredResultRef, undefined)) {
      push(input.structuredResultRef);
    }
  } else if (input.structuredResultRef && typeof input.structuredResultRef === 'object') {
    for (const value of Object.values(input.structuredResultRef as Record<string, unknown>)) {
      if (typeof value === 'string' && !isInternalResultMetadataPath(value) && !isBinaryArtifact(value, undefined) && isTextArtifactPath(value)) {
        push(value);
      }
    }
  }
  return paths;
}

function readBoundedTextFile(cwd: string | undefined, relOrAbs: string, budget: { remaining: number }): string {
  if (budget.remaining <= 0 || !cwd?.trim()) return '';
  let realBase: string;
  try { realBase = realpathSync(resolve(cwd)); } catch { return ''; }
  const candidate = isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(realBase, relOrAbs);
  let realTarget: string;
  try { realTarget = realpathSync(candidate); } catch { return ''; }
  const rel = relative(realBase, realTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return '';
  try {
    const stat = statSync(realTarget);
    if (!stat.isFile() || stat.size > budget.remaining) return '';
    const bytes = readFileSync(realTarget);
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
    const parsed = JSON.parse(raw.text) as {
      brief?: unknown;
      summary?: unknown;
      text?: unknown;
      narrative?: unknown;
      markdown?: unknown;
    };
    const summaryObj = parsed.summary && typeof parsed.summary === 'object' && !Array.isArray(parsed.summary)
      ? parsed.summary as { text?: unknown; brief?: unknown; summary?: unknown; narrative?: unknown; markdown?: unknown }
      : undefined;
    const text = [
      parsed.brief,
      parsed.summary,
      summaryObj?.text,
      summaryObj?.brief,
      summaryObj?.summary,
      summaryObj?.narrative,
      summaryObj?.markdown,
      parsed.text,
      parsed.narrative,
      parsed.markdown,
    ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    return text ? { text: text.trim() } : { reason: 'summarize_empty' };
  } catch { return { reason: 'summarize_invalid_json' }; }
}

function emptyBriefPlaceholder(executionStatus: string | undefined): string {
  switch (executionStatus) {
    case 'completed':
      return '任务已完成，详情请按 jobId 查询回执。';
    case 'failed':
      return '任务已失败，详情请按 jobId 查询回执。';
    case 'canceled':
      return '任务已取消，详情请按 jobId 查询回执。';
    case 'rejected':
      return '任务已被拒绝，详情请按 jobId 查询回执。';
    default:
      return '任务已结束，详情请按 jobId 查询回执。';
  }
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
  const allowSummarize = input.executionStatus === undefined || input.executionStatus === 'completed';
  const explicitSummary = input.explicitSummary?.trim() ?? '';
  if (allowSummarize && explicitSummary) {
    text = explicitSummary;
    source = 'explicit_submit';
    warnings.push('brief_from_explicit_submit');
  } else if (!allowSummarize) {
    warnings.push('summarize_skipped_non_completed');
  } else if (input.sessionId?.trim() && /^[\w:.-]+$/.test(input.sessionId.trim())) {
    const fromReader = summarizeViaSessionReader(executable, input.sessionId.trim(), version ?? '0.0.0');
    if (fromReader.reason) warnings.push(fromReader.reason);
    if (fromReader.text) { text = fromReader.text; source = 'summarize'; }
  } else if (input.sessionId?.trim()) {
    warnings.push('unsafe_session_id');
  }
  if (!text && combinedArtifacts.trim()) {
    const trimmedArtifacts = combinedArtifacts.trim();
    const trimmedSummary = input.resultSummary?.trim() ?? '';
    if (
      allowSummarize
      && classifyNonProsePayload(trimmedArtifacts) !== undefined
      && trimmedSummary
      && classifyNonProsePayload(trimmedSummary) === undefined
    ) {
      text = input.resultSummary;
      warnings.push('brief_summary_over_non_prose_artifact');
    } else {
      text = combinedArtifacts;
      warnings.push('brief_from_text_artifacts');
    }
  }
  if (!text) text = input.resultSummary ?? '';
  const resultBrief = sanitizeNoticeBrief(text, {
    artifactPaths: paths,
    executionStatus: input.executionStatus,
    ...(source === 'explicit_submit' ? { preserveShortProse: true } : {}),
  });
  if (!resultBrief) {
    return {
      resultBrief: emptyBriefPlaceholder(input.executionStatus),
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
