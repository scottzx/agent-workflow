/**
 * Read-only coordinator-session turn timeline (PR-T5).
 *
 * The Workbench could already show WHAT a trace cost and how it was wired, but not WHAT THE
 * COORDINATOR DID with its own turns: 19 rounds of local exploration interleaved with A2A dispatches
 * looked like one flat list of jobs, so "which turn dispatched which task" had to be reconstructed by
 * hand from timestamps. This module reads the DSH session journal for one `sessionId` and projects it
 * as turns — steps, tool calls, tokens, and the A2A jobs that turn dispatched.
 *
 * HARD PRIVACY CONTRACT (the reason this file exists separately from the gateway):
 *
 *   The DSH journal is a full transcript. It contains `user/message` bodies, assistant text, tool
 *   arguments and tool results — which routinely carry prompts, credentials, cookies and `.env`
 *   values. NOTHING from those fields is read into the timeline model: every parser below matches a
 *   structured metadata shape (turn number, step number, usage counters, todo count) and DROPS the
 *   payload. A record that does not match is skipped, not passed through. There is no "return the raw
 *   event for debugging" path, by construction. Journal content is never returned, never written to
 *   disk and never entered into the ledger.
 *
 * Everything else is fail-open: a missing, unreadable, oversized or corrupt session file yields an
 * `available: false` answer with a reason, never a thrown error, because a diagnostic panel must not be
 * able to fail a request.
 */
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

// -------------------------------------------------------------------------------------------------
// Limits (all deliberately explicit; a journal is attacker-adjacent input)
// -------------------------------------------------------------------------------------------------

/** A decompressed journal larger than this is refused instead of being parsed into memory. */
export const SESSION_TIMELINE_MAX_BYTES = 64 * 1024 * 1024;
/** How many turns one response may carry. A 19-round session fits easily; a runaway file does not. */
export const SESSION_TIMELINE_MAX_TURNS = 2000;
/** How many zstd frames are walked. DSH appends one frame per flush, so this bounds the work per file. */
const SESSION_TIMELINE_MAX_FRAMES = 200_000;

/**
 * The only characters a `sessionId` may contain.
 *
 * This is a security boundary, not cosmetics: the id becomes a path segment. `.` is allowed (DSH ids
 * look like `session-<uuid>`), but `..` as a whole segment, `/`, `\`, NUL, any control character and
 * any whitespace are refused before a single `stat` happens — see {@link isValidSessionId}.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * The DSH journal naming convention: `session.v<version>.jsonl`, optionally zstd-compressed.
 *
 * The literal `v` is part of the real name (`session.v4.jsonl.zstd`), so it must be in the pattern:
 * matching on digits alone would find no journal at all and report every session as missing. A journal
 * WITHOUT a schema version (`session.jsonl`, `session.jsonl.zstd`) is also accepted, because older or
 * tool-written journals do not carry one; it sorts as version 0, behind any versioned sibling.
 */
const JOURNAL_FILE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
/** `turn/end` reason kinds are identifiers, not prose: a whitelist keeps arbitrary text out of the API. */
const REASON_KIND = /^[a-z0-9_-]{1,32}$/i;

/**
 * Whether `sessionId` may be used as one path segment.
 *
 * Rejects anything with a separator, a control character, whitespace, a leading dot (so `.` / `..` and
 * hidden names never reach the filesystem) or a length outside the accepted window.
 */
export function isValidSessionId(sessionId: unknown): sessionId is string {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;
  // `..` cannot pass the regex (leading dot), but assert the intent explicitly so a future loosening
  // of the pattern cannot silently reintroduce traversal.
  return sessionId !== '.' && sessionId !== '..' && !sessionId.includes('..');
}

// -------------------------------------------------------------------------------------------------
// Model
// -------------------------------------------------------------------------------------------------

/**
 * The A2A job a turn dispatched, as the timeline anchors it.
 *
 * Identifiers, a caller-supplied title and a status ONLY: this is the ledger's own vocabulary, not the
 * journal's. A title is caller-controlled text and must be rendered as text, never as markup.
 */
export interface SessionTimelineJob {
  jobId: string;
  traceId: string;
  title?: string;
  executionStatus: string;
  createdAt?: string;
}

/** One coordinator turn. Every counter is a count of structured events, never transcript content. */
export interface SessionTimelineTurn {
  /** 1-based turn number as the journal recorded it. */
  turn: number;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  /** Why the turn ended (`completed`, `canceled`, ...) when the journal recorded a reason kind. */
  reason?: string;
  /** How many steps the turn ran. */
  steps: number;
  /** How many `tool_use` / `tool-call` blocks the turn's assistant messages contained. */
  toolCalls: number;
  /** How many `todo/write` events happened inside the turn's window. */
  todoUpdates: number;
  /** Prompt-side tokens: `inputTokens + cacheReadTokens + cacheWriteTokens`, summed over steps. */
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** The A2A jobs this turn dispatched, in creation order. */
  dispatchedJobs: SessionTimelineJob[];
}

export interface SessionTimelineSummary {
  totalTurns: number;
  /** Turns that dispatched at least one A2A job. */
  a2aTurns: number;
  /** Turns that dispatched nothing (pure local exploration). */
  localOnlyTurns: number;
  totalSteps: number;
  totalToolCalls: number;
  totalTodoUpdates: number;
  /** Sum of the measured turn durations; absent when no turn has both anchors. */
  totalDurationMs?: number;
  /** `inputTokens + outputTokens` of the whole session. */
  totalTokens: number;
}

export interface SessionTimeline {
  sessionId: string;
  available: boolean;
  /** Why the timeline is unavailable, or which file was read. Never contains file CONTENT. */
  reason?: string;
  turns: SessionTimelineTurn[];
  /** Jobs whose time window matched no turn (e.g. dispatched before the journal starts). */
  unmatchedJobs: SessionTimelineJob[];
  summary: SessionTimelineSummary;
}

/** The empty answer every failure path returns: same shape, `available: false`, no throw. */
export function emptySessionTimeline(sessionId: string, reason: string): SessionTimeline {
  return { sessionId, available: false, reason, turns: [], unmatchedJobs: [],
    summary: { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0, totalToolCalls: 0,
      totalTodoUpdates: 0, totalTokens: 0 } };
}

// -------------------------------------------------------------------------------------------------
// Journal location
// -------------------------------------------------------------------------------------------------

/** `join(DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')`, the layout the archive scanner also reads. */
export function defaultSessionsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME?.trim();
  return join(home && home.length > 0 ? home : join(homedir(), '.dsh'), 'sessions');
}

/**
 * Every journal file for one session, newest schema version first.
 *
 * DSH writes `<sessions>/<encoded-workspace>/<sessionId>/session.<v>.jsonl[.zstd]`, so the workspace
 * directory is not known in advance: it is discovered by listing the session root. The listing is a
 * directory walk, never a glob built from the caller's string, and `sessionId` has already been
 * validated, so no entry can escape the root.
 *
 * S4: a symlinked workspace or session directory is refused, and every directory is resolved with
 * `realpathSync` and checked to stay under the resolved session root — the same boundary discipline as
 * `exemplar.ts`. Without this, a symlink inside the archive tree could point the walk at any directory
 * on the machine and the "read-only diagnostics" module would happily read a journal from there.
 */
export function locateSessionJournals(sessionsDirectory: string, sessionId: string): string[] {
  if (!isValidSessionId(sessionId)) return [];
  let root: string;
  try { root = realpathSync(sessionsDirectory); }
  catch { return []; }
  const found: Array<{ file: string; version: number; compressed: boolean }> = [];
  let workspaces: string[];
  try {
    workspaces = requireDirectoryEntries(root);
  } catch { return []; }
  for (const workspace of workspaces) {
    const workspaceDirectory = join(root, workspace);
    if (!isRealDirectory(workspaceDirectory)) continue;
    const directory = join(workspaceDirectory, sessionId);
    if (!isRealDirectory(directory)) continue;
    // Resolve the session directory and refuse anything that escaped the root through a link.
    let resolved: string;
    try { resolved = realpathSync(directory); }
    catch { continue; }
    if (!staysUnder(root, resolved)) continue;
    let entries: string[];
    try { entries = requireFileEntries(resolved); }
    catch { continue; }
    for (const entry of entries) {
      const match = JOURNAL_FILE.exec(entry);
      if (!match) continue;
      const file = join(resolved, entry);
      // A journal is a regular FILE, never a symlink to somewhere else.
      if (!isRealFile(file)) continue;
      found.push({ file, version: match[1] === undefined ? 0 : Number(match[1]),
        compressed: match[2] !== undefined });
    }
  }
  // Newest schema version first; within one version an uncompressed journal wins over the compressed
  // one (it is what a live host appends to), and the name breaks any remaining tie deterministically.
  found.sort((a, b) => b.version - a.version || Number(a.compressed) - Number(b.compressed) || a.file.localeCompare(b.file));
  return found.map(item => item.file);
}

/** A directory that exists, is not a symlink, and really is a directory. */
function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch { return false; }
}

/** A regular file that exists and is not a symlink. */
function isRealFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch { return false; }
}

/** Whether `resolved` is `root` itself or a descendant of it, using a separator-aware prefix test. */
function staysUnder(root: string, resolved: string): boolean {
  if (resolved === root) return true;
  return resolved.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** `readdirSync` with directory names only, kept in one place so the caller can wrap every failure. */
function requireDirectoryEntries(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
}

/** `readdirSync` with regular-file names only: a journal is a file, a stray directory is not one. */
function requireFileEntries(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
}

// -------------------------------------------------------------------------------------------------
// Journal reading (bounded, fail-open, metadata-only)
// -------------------------------------------------------------------------------------------------

/** The zstd decode primitive, injectable so a test can emulate the other platform's codec. */
export type ZstdFrameDecoder = (slice: Buffer, options: { maxOutputLength: number }) => Buffer;

/**
 * Decompress a zstd journal that may consist of MANY concatenated frames.
 *
 * DSH flushes one frame per append, so a real journal is thousands of frames. `zstdDecompressSync` is
 * NOT a reliable multi-frame reader across platforms: on macOS it returns only the FIRST frame, while
 * on newer libzstd (Linux) it decodes `offset..EOF` in one call. Walking by magic offset and calling it
 * once per candidate would therefore decode the tail again on Linux — the exact 3x duplication this
 * rewrite removes.
 *
 * The walk passes each real frame to the codec EXACTLY ONCE. It collects every magic offset (a possible
 * frame start) plus EOF as candidate ENDS, and decodes `subarray(offset)` once to get `whole` — the bytes
 * this frame contributes (one frame on macOS, every remaining frame on Linux). It then probes the next
 * candidate slice: equality with `whole` identifies a first-frame-only codec's real END, while a strict
 * prefix identifies an all-frames codec, where `whole` already covers the rest of the file (so the walk
 * accepts EOF and finishes). A false magic inside the stream can be neither — cutting there yields a
 * truncated decode (or, at worst, a non-prefix) — so the walk skips past it instead of truncating (S3).
 * Every decode is bounded by `maxOutputLength`, so a single frame cannot be a decompression bomb (S2).
 * This makes the total decoded bytes ~2× the journal on a first-frame codec (the whole-file probe plus
 * one exact slice) and ~2× on an all-frames codec, instead of the ~N²/2 tail re-decodes of the previous
 * boundary scan (S1).
 */
export function decompressZstdFrames(buffer: Buffer, maxBytes = SESSION_TIMELINE_MAX_BYTES,
  decode: ZstdFrameDecoder = zstdDecompressSync): Buffer {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  // Candidate frame starts: every magic byte sequence, in order. EOF is a candidate END, not a start.
  const starts: number[] = [];
  for (let at = buffer.indexOf(magic); at >= 0; at = buffer.indexOf(magic, at + magic.length)) {
    if (starts.length >= SESSION_TIMELINE_MAX_FRAMES) {
      throw new Error(`session journal has more than ${SESSION_TIMELINE_MAX_FRAMES} zstd frames`);
    }
    starts.push(at);
  }
  if (starts.length === 0) return Buffer.alloc(0);
  const boundaries = [...starts, buffer.length];
  const chunks: Buffer[] = [];
  let total = 0;
  let offset = starts[0]!;
  let cursor = 0; // index of the first boundary strictly after `offset`
  while (offset < buffer.length) {
    while (cursor < boundaries.length && boundaries[cursor]! <= offset) cursor += 1;
    if (cursor >= boundaries.length) break;
    const budget = (): number => Math.max(1, maxBytes - total);
    // What a decode from `offset` yields when it runs to EOF. The codec is NOT consistent across
    // platforms: macOS returns only the frame that starts at `offset`, newer libzstd on Linux returns
    // every remaining frame. Whatever it is, this is the output this frame contributes.
    let whole: Buffer;
    try { whole = decode(buffer.subarray(offset), { maxOutputLength: budget() }); }
    catch (error) {
      if (isOutputLimitError(error)) throw new Error(`session journal exceeds ${maxBytes} bytes when decompressed`);
      break; // a corrupt tail: keep what was already decoded
    }
    // The frame END is the SMALLEST candidate whose exact slice reproduces `whole`. A false magic
    // inside the frame cannot pass this: a slice cut there decodes to a strict prefix (or nothing),
    // never to the whole frame, so the walk advances past it instead of truncating (S3).
    let acceptedEnd = -1;
    for (let index = cursor; index < boundaries.length; index += 1) {
      const end = boundaries[index]!;
      if (end <= offset) continue;
      let decoded: Buffer;
      try { decoded = decode(buffer.subarray(offset, end), { maxOutputLength: budget() }); }
      catch (error) {
        if (isOutputLimitError(error)) throw new Error(`session journal exceeds ${maxBytes} bytes when decompressed`);
        continue;
      }
      if (decoded.equals(whole)) { acceptedEnd = end; break; }
      // All-frames codec (newer libzstd on Linux): one decode of a complete slice returns that frame,
      // which is a STRICT PREFIX of `whole` — evidence that the codec reads past `end` and that
      // `whole` may already span every remaining frame. A truncated decode of a FALSE magic can also
      // yield a prefix on some builds, so the prefix alone is not enough: the accepted test is that the
      // tail from `end` DECODES INDEPENDENTLY (not that the cut is provably a real frame boundary).
      // Jumping straight to EOF after that test is what makes the walk amortized O(1) per frame
      // instead of re-decoding every candidate (the S1 O(N²)); the tail probe costs one more pass,
      // keeping total decoded bytes at ~2× the output.
      if (decoded.length < whole.length && whole.subarray(0, decoded.length).equals(decoded)) {
        let tailDecodes = false;
        try {
          const tail = decode(buffer.subarray(end), { maxOutputLength: budget() });
          tailDecodes = tail.length > 0;
        } catch (error) {
          if (isOutputLimitError(error)) throw new Error(`session journal exceeds ${maxBytes} bytes when decompressed`);
        }
        if (tailDecodes) { acceptedEnd = buffer.length; break; }
      }
    }
    if (acceptedEnd < 0) break; // no boundary reproduces this frame: stop on corrupt data
    total += whole.length;
    if (total > maxBytes) throw new Error(`session journal exceeds ${maxBytes} bytes when decompressed`);
    if (whole.length > 0) chunks.push(whole);
    // On a first-frame-only codec this advances one frame; on an all-frames codec `whole` already
    // spans every remaining frame and `acceptedEnd` is EOF, so the file is decoded in a single pass.
    offset = acceptedEnd;
  }
  return Buffer.concat(chunks, total);
}

/** Whether a zstd failure is the `maxOutputLength` ceiling (a decompression bomb), not corrupt data. */
function isOutputLimitError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code) : '';
  if (code === 'ERR_BUFFER_TOO_LARGE') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /larger than|maxOutputLength|too large/i.test(message);
}

/** Read one journal file as text, or throw with a reason the caller turns into `available: false`. */
export function readSessionJournal(file: string, maxBytes = SESSION_TIMELINE_MAX_BYTES,
  decode: ZstdFrameDecoder = zstdDecompressSync): string {
  const size = statSync(file).size;
  // A compressed file is bounded by its own size first, so a huge file is refused before it is read.
  if (size > maxBytes) throw new Error(`session journal is ${size} bytes, over the ${maxBytes} byte limit`);
  const raw = readFileSync(file);
  const text = file.endsWith('.zstd') ? decompressZstdFrames(raw, maxBytes, decode).toString('utf8') : raw.toString('utf8');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`session journal exceeds ${maxBytes} bytes`);
  return text;
}

// -------------------------------------------------------------------------------------------------
// Bounded in-process journal cache
//
// The Workbench re-opens the same coordinator session on every visit and on every timeline click. A
// long journal is hundreds of zstd frames, so parsing it again on every render is pure repeated work.
// The cache is keyed by the file identity that matters — resolved path, mtime, size and the byte
// budget — so an append, rewrite or a different `maxBytes` invalidates itself without a watcher, and
// it is bounded (LRU, 64 entries) so a process that has seen thousands of sessions cannot grow without
// limit. Only PARSED TURNS are cached, never raw journal text: the privacy contract above stays
// intact, and the per-request job merge still runs against fresh ledger input. Entries are
// defensively cloned in both directions, so a caller mutating the answer cannot poison later reads.
//
// A caller-supplied decoder bypasses the cache entirely: an injected codec is a test seam, and
// caching its output would make a decode-count regression test pass vacuously on the second call.
// -------------------------------------------------------------------------------------------------

/** How many parsed journals one process remembers. */
export const SESSION_TIMELINE_CACHE_LIMIT = 64;

/** Observable cache counters (diagnostics/tests); never contains a path or journal content. */
export interface SessionTimelineCacheStats {
  size: number;
  limit: number;
  hits: number;
  misses: number;
}

interface CachedJournalTurns {
  /** The exact stat identity the entry was parsed from. */
  mtimeMs: number;
  size: number;
  turns: SessionTimelineTurn[];
}

const journalTurnsCache = new Map<string, CachedJournalTurns>();
let cacheHits = 0;
let cacheMisses = 0;

/** Deep-enough clone for the timeline model: every turn and every anchored job is a fresh object. */
function cloneTurns(turns: readonly SessionTimelineTurn[]): SessionTimelineTurn[] {
  return turns.map(turn => ({
    ...turn,
    dispatchedJobs: turn.dispatchedJobs.map(job => ({ ...job })),
  }));
}

function cacheKey(file: string, maxBytes: number, mtimeMs: number, size: number): string {
  return `${file}\u0000${maxBytes}\u0000${mtimeMs}\u0000${size}`;
}

/** Read one cache entry (defensive copy) and mark it most-recently-used. */
function cachedTurns(file: string, maxBytes: number, mtimeMs: number, size: number): SessionTimelineTurn[] | undefined {
  const key = cacheKey(file, maxBytes, mtimeMs, size);
  const entry = journalTurnsCache.get(key);
  if (!entry) { cacheMisses += 1; return undefined; }
  cacheHits += 1;
  journalTurnsCache.delete(key);
  journalTurnsCache.set(key, entry);
  return cloneTurns(entry.turns);
}

/** Store a defensive copy of one parsed journal, evicting the LRU entry when the bound is exceeded. */
function rememberTurns(file: string, maxBytes: number, mtimeMs: number, size: number, turns: SessionTimelineTurn[]): void {
  const key = cacheKey(file, maxBytes, mtimeMs, size);
  journalTurnsCache.delete(key);
  journalTurnsCache.set(key, { mtimeMs, size, turns: cloneTurns(turns) });
  while (journalTurnsCache.size > SESSION_TIMELINE_CACHE_LIMIT) {
    const oldest = journalTurnsCache.keys().next();
    if (oldest.done) break;
    journalTurnsCache.delete(oldest.value);
  }
}

/** Current cache size and hit/miss counters. Read-only diagnostic surface; no paths or content. */
export function sessionTimelineCacheStats(): SessionTimelineCacheStats {
  return { size: journalTurnsCache.size, limit: SESSION_TIMELINE_CACHE_LIMIT, hits: cacheHits, misses: cacheMisses };
}

/** Drop every cached journal and reset the counters. Used by tests and long-lived admin flows. */
export function resetSessionTimelineCache(): void {
  journalTurnsCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

// -------------------------------------------------------------------------------------------------
// Metadata-only parsing
// -------------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asCount = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const asTurnNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
/**
 * A record timestamp as ISO text, or undefined.
 *
 * DSH writes epoch milliseconds, but journals written by other tools (or hand-migrated ones) can carry
 * an ISO-8601 string. Both are accepted; neither is echoed beyond `toISOString()` (S8).
 */
const timeOf = (value: unknown): string | undefined => {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value
    : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

/** The `usage` block of one assistant message, reduced to three integer counters. */
function usageOf(usage: unknown): { input: number; output: number; cached: number } | undefined {
  if (!isRecord(usage)) return undefined;
  // DSH reports `cacheReadTokens` / `cacheWriteTokens`; some hosts use `cachedTokens` as an alias for
  // the READ side only. `input` is the billed prompt side and is additive; `cached` is the cache-READ
  // portion alone, matching `a2a-executor.ts` (`cachedTokens = cacheRead`, never cacheWrite — a cache
  // write is uncached prompt that is merely stored, not a hit). An alias is used only when the read
  // counter is absent, so the two names can never double-count.
  const input = asCount(usage.inputTokens) + asCount(usage.cacheReadTokens) + asCount(usage.cacheWriteTokens);
  const output = asCount(usage.outputTokens);
  const cached = usage.cacheReadTokens !== undefined ? asCount(usage.cacheReadTokens) : asCount(usage.cachedTokens);
  if (input === 0 && output === 0 && cached === 0) return undefined;
  return { input, output, cached };
}

/** How many tool-call blocks one assistant message carries. The arguments are never inspected. */
function toolCallCountOf(message: Record<string, unknown>): number {
  const content = message.content;
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'tool-call' || block.type === 'tool_use') count += 1;
  }
  return count;
}

/**
 * Parse one journal into turns. Metadata only, by construction.
 *
 * Recognised records (everything else — `user/message`, `assistant/message` TEXT, `tool/call`,
 * `tool/result`, `system/message`, ... — is ignored):
 *
 *   - `turn/start`        → `data.turn`
 *   - `turn/end`          → `data.turn`, `data.reason.kind`
 *   - `step/start`        → `data.turn`, counts one step
 *   - `assistant/message` → `data.turn`, `data.usage` counters and tool-call count ONLY
 *   - `todo/write`        → `data.todos.length`, attributed to the enclosing turn by `data.turn` when
 *                           present, else to the turn that is open at that instant
 *
 * A record whose shape does not match is skipped. Nothing is thrown: a corrupt line is a gap in the
 * timeline, not a failed request.
 */
export function parseSessionJournal(text: string): SessionTimelineTurn[] {
  const byTurn = new Map<number, SessionTimelineTurn>();
  /** The turn currently open, for records that carry no explicit turn number (`todo/write`). */
  let openTurn: number | undefined;
  const turnOf = (turn: number): SessionTimelineTurn => {
    let entry = byTurn.get(turn);
    if (!entry) {
      entry = { turn, steps: 0, toolCalls: 0, todoUpdates: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
        dispatchedJobs: [] };
      byTurn.set(turn, entry);
    }
    return entry;
  };
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try { record = JSON.parse(trimmed); } catch { continue; }
    if (!isRecord(record) || typeof record.type !== 'string') continue;
    const data = isRecord(record.data) ? record.data : undefined;
    if (!data) continue;
    const at = timeOf(record.time);
    switch (record.type) {
      case 'turn/start': {
        const turn = asTurnNumber(data.turn);
        if (turn === undefined) break;
        const entry = turnOf(turn);
        if (at !== undefined) entry.startedAt ??= at;
        openTurn = turn;
        break;
      }
      case 'turn/end': {
        const turn = asTurnNumber(data.turn);
        if (turn === undefined) break;
        const entry = turnOf(turn);
        if (at !== undefined) entry.endedAt = at;
        // `reason.kind` is echoed through the API, so it is constrained to an identifier: a journal
        // cannot smuggle arbitrary free text (a prompt fragment, a path, a secret) into the response.
        const kind = isRecord(data.reason) && typeof data.reason.kind === 'string' ? data.reason.kind : undefined;
        const reason = kind !== undefined && REASON_KIND.test(kind) ? kind : undefined;
        if (reason !== undefined) entry.reason = reason;
        if (openTurn === turn) openTurn = undefined;
        break;
      }
      case 'step/start': {
        const turn = asTurnNumber(data.turn);
        if (turn === undefined) break;
        turnOf(turn).steps += 1;
        break;
      }
      case 'assistant/message': {
        const turn = asTurnNumber(data.turn);
        if (turn === undefined) break;
        const entry = turnOf(turn);
        const message = isRecord(data.message) ? data.message : undefined;
        if (!message) break;
        entry.toolCalls += toolCallCountOf(message);
        // The usage block may live on the envelope (`data.usage`, what DSH writes) or inside the
        // message (some hosts); both are structured counters, never text.
        const usage = usageOf(data.usage) ?? usageOf(message.usage);
        if (usage) {
          entry.inputTokens += usage.input;
          entry.outputTokens += usage.output;
          entry.cachedTokens += usage.cached;
        }
        break;
      }
      case 'todo/write': {
        const turn = asTurnNumber(data.turn) ?? openTurn;
        if (turn === undefined) break;
        // Only the COUNT matters: the todo items themselves are the model's prose.
        turnOf(turn).todoUpdates += Array.isArray(data.todos) ? data.todos.length : 0;
        break;
      }
      default:
        break;
    }
  }
  const turns = [...byTurn.values()].sort((a, b) => a.turn - b.turn);
  for (const turn of turns) {
    const started = turn.startedAt === undefined ? Number.NaN : Date.parse(turn.startedAt);
    const ended = turn.endedAt === undefined ? Number.NaN : Date.parse(turn.endedAt);
    if (Number.isFinite(started) && Number.isFinite(ended)) turn.durationMs = Math.max(0, ended - started);
  }
  return turns.slice(0, SESSION_TIMELINE_MAX_TURNS);
}

// -------------------------------------------------------------------------------------------------
// Anchoring A2A jobs to turns (pure)
// -------------------------------------------------------------------------------------------------

/** The 1ACP ledger's view of one dispatched job, as the caller supplies it. */
export interface TimelineJobInput {
  jobId: string;
  traceId?: string;
  title?: string;
  executionStatus: string;
  createdAt?: string;
}

const jobCreatedMs = (job: TimelineJobInput): number => {
  const parsed = job.createdAt === undefined ? Number.NaN : Date.parse(job.createdAt);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

/** `endedAt - startedAt` in ms, or `undefined` when either anchor is missing/unparsable. */
const durationBetween = (turn: SessionTimelineTurn): number | undefined => {
  const started = turn.startedAt === undefined ? Number.NaN : Date.parse(turn.startedAt);
  const ended = turn.endedAt === undefined ? Number.NaN : Date.parse(turn.endedAt);
  return Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : undefined;
};

const anchorOf = (turn: SessionTimelineTurn): number | undefined => {
  const started = turn.startedAt === undefined ? Number.NaN : Date.parse(turn.startedAt);
  return Number.isFinite(started) ? started : undefined;
};
const endOf = (turn: SessionTimelineTurn): number | undefined => {
  const ended = turn.endedAt === undefined ? Number.NaN : Date.parse(turn.endedAt);
  return Number.isFinite(ended) ? ended : undefined;
};

/**
 * Attach the A2A jobs a session dispatched to the turn that was running at the time.
 *
 * The rule, in order (deterministic, no clock):
 *
 *   1. The job's `createdAt` falls inside `[turn.startedAt, turn.endedAt]` → that turn.
 *   2. Otherwise it falls in the gap BEFORE a turn → the PRECEDING turn (the one that was still the
 *      last thing the coordinator did). A dispatch that lands between two turns is still a consequence
 *      of the earlier one, so it is anchored forward, not dropped.
 *   3. It is before the first turn, after the last one, or has no usable timestamp → `unmatchedJobs`.
 *
 * Turns with no anchor at all cannot own anything: without `startedAt` there is no window to test, so
 * jobs are matched by the nearest preceding anchored turn only.
 */
export function mergeSessionTimelineWithJobs(
  turns: readonly SessionTimelineTurn[],
  jobs: readonly TimelineJobInput[],
): { turns: SessionTimelineTurn[]; unmatchedJobs: SessionTimelineJob[]; summary: SessionTimelineSummary } {
  // Copy so the pure function never mutates its input; keep the caller's turn order stable by number.
  const ordered = [...turns].sort((a, b) => a.turn - b.turn)
    .map(turn => ({ ...turn, dispatchedJobs: [] as SessionTimelineJob[] }));
  const unmatchedJobs: SessionTimelineJob[] = [];
  const anchored = ordered.filter(turn => anchorOf(turn) !== undefined);
  const project = (job: TimelineJobInput): SessionTimelineJob => ({
    jobId: job.jobId,
    traceId: job.traceId ?? job.jobId,
    ...(job.title ? { title: job.title } : {}),
    executionStatus: job.executionStatus,
    ...(job.createdAt ? { createdAt: job.createdAt } : {}),
  });
  // Jobs are attached in creation order so a turn's dispatch list reads chronologically.
  const orderedJobs = [...jobs].sort((a, b) => {
    const left = jobCreatedMs(a), right = jobCreatedMs(b);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
    if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1;
    return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
  });
  for (const job of orderedJobs) {
    const created = jobCreatedMs(job);
    const entry = project(job);
    if (!Number.isFinite(created) || anchored.length === 0) { unmatchedJobs.push(entry); continue; }
    // Rule 1: inside a turn's own window (the LAST such turn wins, so an overlap is attributed to the
    // most recent turn rather than the oldest).
    let owner: SessionTimelineTurn | undefined;
    for (const turn of anchored) {
      const started = anchorOf(turn)!;
      const ended = endOf(turn);
      if (created >= started && (ended === undefined || created <= ended)) owner = turn;
    }
    // Rule 2: a gap — the preceding turn still owns the dispatch, but ONLY when that turn is still
    // open or a later turn follows it. A dispatch that lands after the LAST turn ended belongs to no
    // recorded turn: the session went on doing something the journal never opened a turn for, and
    // guessing the old turn would silently inflate it.
    if (!owner) {
      let preceding: SessionTimelineTurn | undefined;
      for (const turn of anchored) {
        if (anchorOf(turn)! <= created) preceding = turn;
        else break;
      }
      if (preceding) {
        const precedingEnd = endOf(preceding);
        const isLast = preceding === anchored[anchored.length - 1];
        if (precedingEnd === undefined || !isLast || created <= precedingEnd) owner = preceding;
      }
    }
    if (owner) owner.dispatchedJobs.push(entry);
    else unmatchedJobs.push(entry);
  }
  // Summarise from the MERGED turns, so "A2A turns" counts real anchors, not optimistic guesses.
  let a2aTurns = 0, localOnlyTurns = 0, totalSteps = 0, totalToolCalls = 0, totalTodoUpdates = 0;
  let durationSum = 0, durationMeasured = false, totalTokens = 0;
  for (const turn of ordered) {
    if (turn.dispatchedJobs.length > 0) a2aTurns += 1; else localOnlyTurns += 1;
    totalSteps += turn.steps;
    totalToolCalls += turn.toolCalls;
    totalTodoUpdates += turn.todoUpdates;
    totalTokens += turn.inputTokens + turn.outputTokens;
    // A turn's duration is `endedAt - startedAt`; `durationMs` is the parser's cached form of it. Both
    // are accepted so a caller that built turns by hand (or an older payload) still totals correctly.
    const measured = turn.durationMs ?? durationBetween(turn);
    if (measured !== undefined) { durationSum += Math.max(0, measured); durationMeasured = true; }
  }
  return {
    turns: ordered,
    unmatchedJobs,
    summary: {
      totalTurns: ordered.length,
      a2aTurns,
      localOnlyTurns,
      totalSteps,
      totalToolCalls,
      totalTodoUpdates,
      ...(durationMeasured ? { totalDurationMs: durationSum } : {}),
      totalTokens,
    },
  };
}

// -------------------------------------------------------------------------------------------------
// The one entry point the gateway route calls
// -------------------------------------------------------------------------------------------------

/**
 * Build the timeline of one coordinator session: locate the journal, read it, parse metadata only,
 * anchor the ledger's A2A jobs. NEVER throws — every failure is an `available: false` answer.
 *
 * `sessionsDirectory` is injected so the gateway config (or a test) can point at a fixture tree; when
 * it is omitted the DSH default is used.
 */
export function buildSessionTimeline(input: {
  sessionId: string;
  jobs?: readonly TimelineJobInput[];
  sessionsDirectory?: string;
  maxBytes?: number;
  /** Injectable zstd codec (same seam as {@link decompressZstdFrames}); used by the cache test. */
  decode?: ZstdFrameDecoder;
}): SessionTimeline {
  const { sessionId } = input;
  if (!isValidSessionId(sessionId)) return emptySessionTimeline(sessionId, 'invalid_session_id');
  const directory = input.sessionsDirectory ?? defaultSessionsDirectory();
  let journals: string[];
  try { journals = locateSessionJournals(directory, sessionId); }
  catch (error) { return emptySessionTimeline(sessionId, `session_directory_unreadable: ${messageOf(error)}`); }
  if (journals.length === 0) return emptySessionTimeline(sessionId, 'session_not_found');
  let lastError = 'session_not_found';
  for (const journal of journals) {
    // Stat BEFORE reading: (path, mtime, size) is the cache identity. A second call on the same
    // unchanged journal never opens or decompresses it again.
    let journalStat;
    try { journalStat = statSync(journal); }
    catch (error) { lastError = `session_unreadable: ${messageOf(error)}`; continue; }
    const maxBytes = input.maxBytes ?? SESSION_TIMELINE_MAX_BYTES;
    // An injected codec is a test seam: skip the cache so every call really exercises that codec.
    const cacheable = input.decode === undefined;
    let turns = cacheable ? cachedTurns(journal, maxBytes, journalStat.mtimeMs, journalStat.size) : undefined;
    if (!turns) {
      let text: string;
      try { text = readSessionJournal(journal, maxBytes, input.decode); }
      catch (error) { lastError = `session_unreadable: ${messageOf(error)}`; continue; }
      turns = parseSessionJournal(text);
      // Cache only a real parse; a zero-turn file is retried on the next call so a half-written
      // journal that later becomes readable is not remembered as permanently empty.
      if (cacheable && turns.length > 0) rememberTurns(journal, maxBytes, journalStat.mtimeMs, journalStat.size, turns);
    }
    // A journal that parsed to zero turns is not a usable timeline: try the next version rather than
    // reporting a session that "exists but has nothing", which would hide a real parse failure.
    if (turns.length === 0) { lastError = 'session_has_no_turns'; continue; }
    const merged = mergeSessionTimelineWithJobs(turns, input.jobs ?? []);
    return { sessionId, available: true, reason: `journal: ${basename(journal)}`, ...merged };
  }
  return emptySessionTimeline(sessionId, lastError);
}

/**
 * One sanitized reason token: never echoes a value or a machine-local path.
 *
 * A Node filesystem error carries a `.code` (`ENOENT`, `EACCES`, ...) and a `.path`; only the code is
 * stable and path-free, so it is preferred. When there is no code the message is stripped of absolute
 * path fragments (POSIX and Windows) and reduced to a bounded single line (S6).
 */
function messageOf(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string' && error.code.length > 0
    && /^[A-Za-z0-9_]+$/.test(error.code)) {
    return error.code.slice(0, 64);
  }
  const message = error instanceof Error ? error.message : String(error);
  return message
    // POSIX absolute paths (`/Users/x/...`, `/home/...`) and bare `.../file` fragments.
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s'"`]+)+/g, '<path>')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
}
