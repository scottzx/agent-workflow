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
 *   values. NOTHING from those fields is read into memory here, let alone returned: every parser below
 *   matches a structured metadata shape (turn number, step number, usage counters, todo count) and
 *   DROPS the payload. A record that does not match is skipped, not passed through. There is no
 *   "return the raw event for debugging" path, by construction.
 *
 * Everything else is fail-open: a missing, unreadable, oversized or corrupt session file yields an
 * `available: false` answer with a reason, never a thrown error, because a diagnostic panel must not be
 * able to fail a request.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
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
 * matching on digits alone would find no journal at all and report every session as missing.
 */
const JOURNAL_FILE = /^session\.v(\d+)\.jsonl(\.zstd)?$/;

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
 */
export function locateSessionJournals(sessionsDirectory: string, sessionId: string): string[] {
  if (!isValidSessionId(sessionId)) return [];
  const found: Array<{ file: string; version: number; compressed: boolean }> = [];
  let workspaces: string[];
  try {
    workspaces = requireDirectoryEntries(sessionsDirectory);
  } catch { return []; }
  for (const workspace of workspaces) {
    const directory = join(sessionsDirectory, workspace, sessionId);
    let entries: string[];
    try { entries = requireFileEntries(directory); }
    catch { continue; }
    for (const entry of entries) {
      const match = JOURNAL_FILE.exec(entry);
      if (!match) continue;
      found.push({ file: join(directory, entry), version: Number(match[1]), compressed: match[2] !== undefined });
    }
  }
  // Newest schema version first; within one version an uncompressed journal wins over the compressed
  // one (it is what a live host appends to), and the name breaks any remaining tie deterministically.
  found.sort((a, b) => b.version - a.version || Number(a.compressed) - Number(b.compressed) || a.file.localeCompare(b.file));
  return found.map(item => item.file);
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

/**
 * Decompress a zstd journal that may consist of MANY concatenated frames.
 *
 * DSH flushes one frame per append, so a real journal is thousands of frames, and
 * `zstdDecompressSync` decodes only the first one (the `session` header, ~239 bytes). Every frame is
 * therefore walked explicitly. The output is capped at {@link SESSION_TIMELINE_MAX_BYTES}: a
 * decompression bomb stops the walk instead of filling memory.
 */
export function decompressZstdFrames(buffer: Buffer, maxBytes = SESSION_TIMELINE_MAX_BYTES): Buffer {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const chunks: Buffer[] = [];
  let total = 0;
  let offset = 0;
  let frames = 0;
  for (;;) {
    const start = buffer.indexOf(magic, offset);
    if (start < 0) break;
    if (++frames > SESSION_TIMELINE_MAX_FRAMES) break;
    let decoded: Buffer;
    try { decoded = zstdDecompressSync(buffer.subarray(start)); }
    catch { break; }
    total += decoded.length;
    if (total > maxBytes) throw new Error(`session journal exceeds ${maxBytes} bytes when decompressed`);
    chunks.push(decoded);
    const next = buffer.indexOf(magic, start + magic.length);
    if (next < 0) break;
    offset = next;
  }
  return Buffer.concat(chunks, total);
}

/** Read one journal file as text, or throw with a reason the caller turns into `available: false`. */
export function readSessionJournal(file: string, maxBytes = SESSION_TIMELINE_MAX_BYTES): string {
  const size = statSync(file).size;
  // A compressed file is bounded by its own size first, so a huge file is refused before it is read.
  if (size > maxBytes) throw new Error(`session journal is ${size} bytes, over the ${maxBytes} byte limit`);
  const raw = readFileSync(file);
  const text = file.endsWith('.zstd') ? decompressZstdFrames(raw, maxBytes).toString('utf8') : raw.toString('utf8');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`session journal exceeds ${maxBytes} bytes`);
  return text;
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

/** The `usage` block of one assistant message, reduced to three integer counters. */
function usageOf(usage: unknown): { input: number; output: number; cached: number } | undefined {
  if (!isRecord(usage)) return undefined;
  // DSH reports `cacheReadTokens` / `cacheWriteTokens`; some hosts use `cachedTokens`. All are prompt
  // side and additive with `inputTokens`, so they are summed rather than picked.
  const input = asCount(usage.inputTokens) + asCount(usage.cacheReadTokens) + asCount(usage.cacheWriteTokens);
  const output = asCount(usage.outputTokens);
  const cached = asCount(usage.cacheReadTokens) + asCount(usage.cacheWriteTokens) + asCount(usage.cachedTokens);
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
    const at = typeof record.time === 'number' && Number.isFinite(record.time) ? new Date(record.time).toISOString() : undefined;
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
        const reason = isRecord(data.reason) && typeof data.reason.kind === 'string' ? data.reason.kind : undefined;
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
    let text: string;
    try { text = readSessionJournal(journal, input.maxBytes ?? SESSION_TIMELINE_MAX_BYTES); }
    catch (error) { lastError = `session_unreadable: ${messageOf(error)}`; continue; }
    const turns = parseSessionJournal(text);
    // A journal that parsed to zero turns is not a usable timeline: try the next version rather than
    // reporting a session that "exists but has nothing", which would hide a real parse failure.
    if (turns.length === 0) { lastError = 'session_has_no_turns'; continue; }
    const merged = mergeSessionTimelineWithJobs(turns, input.jobs ?? []);
    return { sessionId, available: true, reason: `journal: ${basename(journal)}`, ...merged };
  }
  return emptySessionTimeline(sessionId, lastError);
}

/** One sanitized line: never echoes a value, only the error's message head. */
function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

/** Test/ops helper: whether a session journal exists at all, without reading it. */
export function hasSessionJournal(sessionsDirectory: string, sessionId: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  try { return locateSessionJournals(sessionsDirectory, sessionId).some(file => existsSync(file)); }
  catch { return false; }
}
