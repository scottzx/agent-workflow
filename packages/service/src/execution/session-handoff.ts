/**
 * Read-only "session handoff packet" (PR-T19): one compact answer to the question a session that takes
 * over mid-flight must ask first — *where did my predecessor stop, what is still in flight, and what is
 * waiting for a human?*
 *
 * Before this module the answer had to be assembled by hand from four different surfaces: the DSH
 * journal (what the coordinator was doing), the A2A ledger (what it dispatched), the approvals queue
 * (what a person still has to decide) and `git worktree list` (which tree holds the uncommitted work).
 * A resuming session therefore either re-read a multi-megabyte transcript or guessed. This module
 * projects all four into ONE bounded packet (`schemaVersion: 1`) of a few thousand tokens.
 *
 * HARD CONTRACT — this is a diagnostic read, never an actor:
 *
 *   - It NEVER writes. No ledger mutation, no telemetry edge, no storage flush, no `git` command that
 *     changes a repository (only `worktree list` and `status --porcelain`).
 *   - It NEVER returns a credential. The journal is a full transcript, so the two places where text is
 *     allowed out (`userText`, `assistantTail`) are scrubbed with the reader's own deterministic
 *     credential scrubber and hard-clipped; tool calls leave as `{ name, summary, status }` with a
 *     bounded, allow-listed argument summary — never stdout, stderr, file contents or a raw argument
 *     object.
 *   - Everything else is fail-open: a missing/unreadable/oversized journal, a `git` binary that is
 *     absent or slow, a closed session store — each degrades to `available: false` plus a machine-code
 *     reason, never a thrown error, because a takeover panel must not be able to fail the request.
 *
 * ID NORMALIZATION: DSH stores one directory per session as `session-<uuid>` while 1ACP's ledger and
 * most callers use the bare `<uuid>` (and some use the prefixed form). Both spellings are accepted:
 * the id is validated with {@link isValidSessionId} BEFORE any filesystem access, then the journal
 * lookup matches either `session-<id>` or the id verbatim.
 */
import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { dshPaths, FileTooLargeError, redactTrajectoryText } from '@1agents/session-reader';
import {
  isValidSessionId, resolveCanonicalWorkspace,
} from './session-timeline.js';

// -------------------------------------------------------------------------------------------------
// Limits (all documented, all enforced)
// -------------------------------------------------------------------------------------------------

/** The packet shape this module emits. Bumped only when a field changes meaning. */
export const SESSION_HANDOFF_SCHEMA_VERSION = 1;
/** How many recent turns a packet carries by default. */
export const SESSION_HANDOFF_DEFAULT_TURNS = 3;
/** The accepted `recentTurns` window (the HTTP route and the MCP tool both refuse anything else). */
export const SESSION_HANDOFF_MIN_TURNS = 1;
export const SESSION_HANDOFF_MAX_TURNS = 10;
/** How many terminal A2A jobs a packet carries by default. */
export const SESSION_HANDOFF_DEFAULT_JOBS = 8;
/** The accepted `recentJobs` window; 0 is legal and means "no terminal jobs, please". */
export const SESSION_HANDOFF_MIN_JOBS = 0;
export const SESSION_HANDOFF_MAX_JOBS = 20;
/** `userText` / `assistantTail` per turn. */
export const SESSION_HANDOFF_TEXT_MAX_CHARS = 400;
/** How many completed/failed tool calls the last turn reports. */
export const SESSION_HANDOFF_TOOL_ACTIONS_MAX = 8;
/** `resultSummary` of a terminal job. */
export const SESSION_HANDOFF_RESULT_SUMMARY_MAX_CHARS = 200;
/**
 * How many in-flight jobs a packet lists. A coordinator that dispatched 60 jobs would otherwise blow the
 * packet's whole budget on the one section a takeover reader scans first; the exact total is still
 * reported in `takeoverGuidance`, so truncation never hides that there is more.
 */
export const SESSION_HANDOFF_MAX_ACTIVE_JOBS = 20;
/** A decompressed journal larger than this is reported, not parsed. */
export const SESSION_HANDOFF_JOURNAL_MAX_BYTES = 32 * 1024 * 1024;
/** Per-`git` invocation budget. A slow filesystem degrades the section, never the request. */
export const SESSION_HANDOFF_GIT_TIMEOUT_MS = 2_000;
/** How many worktrees get a `git status` probe. */
export const SESSION_HANDOFF_MAX_WORKTREES = 12;
/** How many project directories one lookup walks before giving up. */
const MAX_PROJECT_DIRECTORIES = 512;
/** How many approval items / inbox rows a packet lists (counts stay exact). */
const MAX_APPROVAL_ITEMS = 10;
const MAX_INBOX_ITEMS = 10;
/** How many raw tool observations one turn retains before trimming to its newest. */
const MAX_TOOL_OBSERVATIONS = 40;
/** A display title is a caller/agent-supplied line, so it is bounded like the reader bounds one. */
const MAX_TITLE_CHARS = 120;

// -------------------------------------------------------------------------------------------------
// Model
// -------------------------------------------------------------------------------------------------

/** How the session's LAST turn ended, in the coarse vocabulary a takeover decision needs. */
export type SessionHandoffEndState = 'completed' | 'quota_or_error' | 'interrupted' | 'working' | 'unknown';

/** One item of the last `update_steps` / `todo_write` checklist a turn produced. */
export interface SessionHandoffStep {
  title: string;
  status: string;
}

/** One settled tool call, summarised. Never carries stdout, stderr, file contents or raw arguments. */
export interface SessionHandoffToolAction {
  name: string;
  summary: string;
  status: string;
}

export interface SessionHandoffTurn {
  turnNo: number;
  startedAt?: string;
  endedAt?: string;
  /** The turn's own user prompt, scrubbed and clipped to {@link SESSION_HANDOFF_TEXT_MAX_CHARS}. */
  userText: string;
  /** The tail of the turn's last assistant message, scrubbed and clipped the same way. */
  assistantTail: string;
  /** Why the turn ended early (`error: quota …`, `aborted`, …), when it did. */
  abortedOrError?: string;
  /** The last `update_steps` checklist of this turn, when the turn wrote one. */
  latestSteps?: SessionHandoffStep[];
  /** The turn's newest settled tool calls (at most {@link SESSION_HANDOFF_TOOL_ACTIONS_MAX}). */
  recentToolActions?: SessionHandoffToolAction[];
}

export interface SessionHandoffSessionBlock {
  /** Exactly what the caller passed. */
  sessionId: string;
  /** The canonical spelling: `session-<uuid>`, or the on-disk directory name when the journal matched. */
  resolvedSessionId: string;
  title?: string;
  /** The canonical (main) workspace the session's `cwd` folds onto. */
  workspacePath?: string;
  workspaceLabel?: string;
  journalAvailable: boolean;
  /** A machine code (`session_not_found`, `file_too_large`, …), never a filesystem path. */
  journalReason?: string;
  totalTurns: number;
  lastEventAt?: string;
  endState: SessionHandoffEndState;
  endStateDetail?: string;
}

export interface SessionHandoffActiveJob {
  jobId: string;
  title?: string;
  targetId: string;
  cwd?: string;
  executionStatus: string;
  childSessionId?: string;
  updatedAt: string;
}

export interface SessionHandoffApprovalItem {
  kind: string;
  id: string;
  jobId: string;
  title?: string;
  summary?: string;
}

export interface SessionHandoffPendingApprovals {
  pendingProcessRequests: number;
  openTicketProposals: number;
  activeTickets: number;
  items: SessionHandoffApprovalItem[];
}

export interface SessionHandoffTerminalJob {
  jobId: string;
  title?: string;
  executionStatus: string;
  updatedAt: string;
  gateStatus?: 'passed' | 'rejected' | 'pending' | 'none';
  reviewStatus?: 'accepted' | 'changes_requested' | 'pending';
  resultSummary?: string;
}

export interface SessionHandoffInboxMessage {
  messageId: string;
  direction: 'in' | 'out';
  peerSessionId: string;
  summary?: string;
  expectsReply: boolean;
  createdAt: string;
}

export interface SessionHandoffLedger {
  /**
   * Whether the A2A ledger was actually read. `false` means "not projected" (the reader had no gateway
   * access), which is NOT the same as "nothing in flight" — every list below is then empty because
   * nothing was looked at, and `reason` says why.
   */
  available: boolean;
  reason?: string;
  activeJobs: SessionHandoffActiveJob[];
  /**
   * The TRUE number of in-flight jobs, which exceeds `activeJobs.length` when the list was capped at
   * {@link SESSION_HANDOFF_MAX_ACTIVE_JOBS}. Absent when nothing was truncated.
   */
  activeJobTotal?: number;
  pendingApprovals: SessionHandoffPendingApprovals;
  recentTerminalJobs: SessionHandoffTerminalJob[];
  pendingInboxMessages: SessionHandoffInboxMessage[];
}

export interface SessionHandoffWorktree {
  path: string;
  branch?: string;
  head?: string;
  detached?: boolean;
  locked?: boolean;
  dirtyCount?: number;
}

export interface SessionHandoffWorkspace {
  available: boolean;
  reason?: string;
  repoRoot?: string;
  headBranch?: string;
  headSha?: string;
  worktrees: SessionHandoffWorktree[];
}

export interface SessionHandoffGuidance {
  suggestedOriginSessionId: string;
  blockers: string[];
  nextActions: string[];
}

export interface SessionHandoffPacket {
  schemaVersion: 1;
  /** When this read happened. The only field that is not a fact about the session. */
  generatedAt: string;
  session: SessionHandoffSessionBlock;
  recentTurns: SessionHandoffTurn[];
  a2aLedger: SessionHandoffLedger;
  workspaceLiveState?: SessionHandoffWorkspace;
  takeoverGuidance: SessionHandoffGuidance;
}

// -------------------------------------------------------------------------------------------------
// Text hygiene
// -------------------------------------------------------------------------------------------------

/** `text` clipped to `max` CODE POINTS (so a clipped emoji never splits a surrogate pair). */
function clip(text: string, max: number): string {
  if (max <= 0) return '';
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

/** The LAST `max` code points of `text` — an assistant reply is read from its end. */
function clipTail(text: string, max: number): string {
  if (max <= 0) return '';
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(-max).join('');
}

/** Collapse a multi-line value into one bounded line. */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Scrub a value that is about to leave the packet.
 *
 * Reuses `@1agents/session-reader`'s deterministic credential scrubber (PEM blocks, URL credentials,
 * bearer tokens, `key=value` secrets, provider prefixes) instead of growing a second, drifting copy of
 * that list, then drops control characters so a log line cannot rewrite the packet's structure.
 */
function scrub(text: string): string {
  try { return oneLine(redactTrajectoryText(text).text); }
  catch { return oneLine(text); }
}

/** `clip(scrub(text), max)`. */
function scrubClip(text: string, max: number): string {
  return clip(scrub(text), max);
}

// -------------------------------------------------------------------------------------------------
// Session-id normalization
// -------------------------------------------------------------------------------------------------

/** DSH's on-disk directory spelling, as the reader's own resolver defines it. */
const SESSION_PREFIX = /^session-([0-9a-fA-F-]{8,})$/;

/** The bare id of `session-<uuid>` (unchanged when there is no prefix). */
export function bareSessionId(sessionId: string): string {
  return SESSION_PREFIX.exec(sessionId)?.[1] ?? sessionId;
}

/**
 * The canonical spelling of a session id: `session-<uuid>` when the caller passed a bare uuid, and the
 * caller's own value otherwise. Pure and total; validation is the caller's job.
 */
export function resolveSessionHandoffId(sessionId: string): string {
  return SESSION_PREFIX.test(sessionId) ? sessionId : `session-${bareSessionId(sessionId)}`;
}

/**
 * Every spelling of one session that a ledger row or a directory may use, in preference order.
 *
 * Empty when `sessionId` itself is not a valid id: the candidates become path segments, so validation
 * has to happen on the INPUT, not merely on each derived spelling. Otherwise an input like `.` or
 * `-leading` would fail its own check yet still produce a plausible `session-.` / `session--leading`
 * directory name, and a caller that forgot to validate first would reach the filesystem.
 */
export function sessionIdCandidates(sessionId: string): string[] {
  if (!isValidSessionId(sessionId)) return [];
  const bare = bareSessionId(sessionId);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of [sessionId, resolveSessionHandoffId(sessionId), bare, `session-${bare}`]) {
    if (seen.has(candidate) || !isValidSessionId(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

// -------------------------------------------------------------------------------------------------
// Journal reading (DSH JSONL / multi-frame `.jsonl.zstd`)
// -------------------------------------------------------------------------------------------------

/** The zstd frame magic; a DSH journal is a CONCATENATION of complete frames, one per flush. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_LOW = 0x184d2a50;
const SKIPPABLE_HIGH = 0x184d2a5f;
const DICTIONARY_ID_BYTES = [0, 1, 2, 4];
const CONTENT_SIZE_BYTES = [0, 2, 4, 8];

/**
 * The offset just past the zstd frame starting at `at`, or `undefined` when the bytes run out or the
 * header is not one we understand (RFC 8878 §3.1: a frame is a header plus self-delimiting blocks, so
 * the end is found WITHOUT inflating anything).
 */
function frameEnd(buf: Buffer, at: number): number | undefined {
  let index = at + 4;
  if (index >= buf.length) return undefined;
  const descriptor = buf[index++]!;
  const contentSizeFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const hasChecksum = (descriptor >> 2) & 1;
  index += singleSegment ? 0 : 1; // Window_Descriptor
  index += DICTIONARY_ID_BYTES[descriptor & 3]!;
  index += contentSizeFlag === 0 ? singleSegment : CONTENT_SIZE_BYTES[contentSizeFlag]!;
  for (;;) {
    if (index + 3 > buf.length) return undefined;
    const header = buf[index]! | (buf[index + 1]! << 8) | (buf[index + 2]! << 16);
    index += 3;
    const blockType = (header >> 1) & 3;
    if (blockType === 3) return undefined; // reserved: we are off the rails
    index += blockType === 1 ? 1 : header >>> 3; // RLE stores a single byte
    if (index > buf.length) return undefined;
    if (header & 1) break; // Last_Block
  }
  const end = index + (hasChecksum ? 4 : 0);
  return end <= buf.length ? end : undefined;
}

/**
 * Decompress every complete frame of a DSH `.jsonl.zstd` journal.
 *
 * Node's `zstdDecompressSync` stops after the FIRST frame, which on a real DSH journal (one frame per
 * flush — 1294 frames on a 10 MiB file) would silently yield a single line. A frame that fails to
 * inflate is skipped rather than failing the whole file: it is a flush that was interrupted, not a
 * reason to pretend the session is empty.
 *
 * `maxOutputBytes` is a hard ceiling on the CONCATENATED output, and it is also handed to every frame as
 * `maxOutputLength`. A journal is attacker-adjacent input (any process that can write the session store
 * can write one), so an unbounded inflate would be a zip bomb: 175 compressed bytes expand to 5 MB of
 * 'x'. The caller passes the same budget it later applies to the parsed text, so the ceiling is one
 * number, not two that can disagree. Throws `FileTooLargeError` — the same class the reader raises — so
 * a caller already handling that case needs no second branch.
 */
export function decodeJournalZstd(buf: Buffer, maxOutputBytes?: number): string {
  const parts: Buffer[] = [];
  let total = 0;
  let at = 0;
  while (at + 4 <= buf.length) {
    const magic = buf.readUInt32LE(at);
    if (magic >= SKIPPABLE_LOW && magic <= SKIPPABLE_HIGH) {
      if (at + 8 > buf.length) break;
      at += 8 + buf.readUInt32LE(at + 4);
      continue;
    }
    const end = magic === FRAME_MAGIC ? frameEnd(buf, at) : undefined;
    if (end === undefined) {
      // Not a frame start, or a truncated tail frame: resynchronize on the next magic.
      const next = buf.indexOf(ZSTD_MAGIC, at + 1);
      if (next < 0) break;
      at = next;
      continue;
    }
    try {
      // Budget what is LEFT, not the whole ceiling per frame: 1294 frames each allowed the full
      // `maxOutputBytes` would still be an unbounded total.
      const room = maxOutputBytes === undefined ? undefined : Math.max(1, maxOutputBytes - total);
      const chunk = room === undefined ? zstdDecompressSync(buf.subarray(at, end))
        : zstdDecompressSync(buf.subarray(at, end), { maxOutputLength: room });
      parts.push(chunk);
      total += chunk.length;
      if (maxOutputBytes !== undefined && total > maxOutputBytes) throw new FileTooLargeError('decompressed journal exceeds the read budget');
    } catch (error) {
      // A frame written mid-flush is not worth failing the whole session for; an over-budget frame is.
      // Node reports the ceiling as a `RangeError` with `ERR_BUFFER_TOO_LARGE`, NOT as a zstd error, so
      // that code is the one signal that means "too big" rather than "corrupt".
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (error instanceof FileTooLargeError || code === 'ERR_BUFFER_TOO_LARGE') {
        throw error instanceof FileTooLargeError ? error : new FileTooLargeError('decompressed journal exceeds the read budget');
      }
    }
    at = end;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** The transcript file names a DSH session directory may hold, newest supported version first. */
const JOURNAL_FILES = [
  'session.v4.jsonl',
  'session.v4.jsonl.zstd',
  'session.v2.jsonl',
  'session.v2.jsonl.zstd',
] as const;

interface LocatedJournal {
  file: string;
  /** The session directory's own name, which is the id spelling the host really used. */
  directoryName: string;
  /** Whether the file came from the cold archive rather than the hot store. */
  coldArchived: boolean;
}

/**
 * The DSH roots a lookup may consult, in priority order, when no directory was configured.
 *
 * A live copy always wins over a cold one, which is the reader's own rule (`parsers/dsh.ts` dedupes by
 * id with `coldArchived` losing). `dshPaths()` is the reader's single source of truth for these
 * locations, so this module cannot drift from it: it already honours `DSH_HOME`, `DSH_SESSIONS_DIR` and
 * `DSH_SESSIONS_ARCHIVE_DIR`.
 *
 * This deliberately REPLACES a `defaultSessionsDirectory()` fallback. That helper returns
 * `<DSH_HOME>/sessions` only: it silently ignores `DSH_SESSIONS_DIR` and never looks at
 * `sessions-archive`, so an already-cold-archived session would report `journalAvailable: false` and
 * "the transcript is not on this host" while the sibling `/timeline` route (which delegates to the
 * reader) reads it fine. That is the PR-T10 invariant: never narrow the search silently.
 */
function defaultJournalRoots(): Array<{ directory: string; coldArchived: boolean }> {
  try {
    const paths = dshPaths();
    const roots: Array<{ directory: string; coldArchived: boolean }> = [
      { directory: paths.sessionsDir, coldArchived: false },
      { directory: paths.archiveDir, coldArchived: true },
    ];
    // `DSH_SESSIONS_DIR` is already what the reader's `dshPaths()` sessions root resolves to, but an operator may
    // set BOTH it and `DSH_HOME`; keeping the explicit value first makes the intent unambiguous.
    const explicit = process.env.DSH_SESSIONS_DIR?.trim();
    if (explicit && explicit !== paths.sessionsDir) roots.unshift({ directory: explicit, coldArchived: false });
    return roots.filter((root, index) => roots.findIndex(item => item.directory === root.directory) === index);
  } catch {
    // `dshPaths()` is total today, but a hostile env must not make the packet throw: fall back to the
    // documented default rather than failing the read.
    return [{ directory: join(homedir(), '.dsh', 'sessions'), coldArchived: false },
      { directory: join(homedir(), '.dsh', 'sessions-archive'), coldArchived: true }];
  }
}

/**
 * Find one session's journal under one root.
 *
 * The walk is bounded (at most {@link MAX_PROJECT_DIRECTORIES} project directories), refuses symlinked
 * project/session directories (so a link cannot walk the reader out of the archive) and accepts only a
 * regular file whose name is one of {@link JOURNAL_FILES}. Any failure is "not found", never a throw.
 */
async function locateJournalIn(
  root: { directory: string; coldArchived: boolean },
  candidates: readonly string[],
): Promise<LocatedJournal | undefined> {
  let projects;
  try { projects = await readdir(root.directory, { withFileTypes: true }); }
  catch { return undefined; }
  const wanted = new Set(candidates);
  for (const project of projects.slice(0, MAX_PROJECT_DIRECTORIES)) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const projectDirectory = join(root.directory, project.name);
    let entries;
    try { entries = await readdir(projectDirectory, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !wanted.has(entry.name)) continue;
      const sessionDirectory = join(projectDirectory, entry.name);
      for (const name of JOURNAL_FILES) {
        const file = join(sessionDirectory, name);
        try {
          const info = await lstat(file);
          if (!info.isFile() || info.isSymbolicLink()) continue;
          return { file, directoryName: entry.name, coldArchived: root.coldArchived };
        } catch { /* try the next spelling */ }
      }
    }
  }
  return undefined;
}

/**
 * Find one session's journal across the configured root, or across the DSH hot store AND cold archive.
 *
 * An explicit `sessionsDirectory` is honoured EXCLUSIVELY: a test (or an operator pinning one root) must
 * never have a host-wide search leak into it.
 */
async function locateJournal(
  sessionsDirectory: string | undefined,
  candidates: readonly string[],
): Promise<LocatedJournal | undefined> {
  if (sessionsDirectory !== undefined) {
    return locateJournalIn({ directory: sessionsDirectory, coldArchived: false }, candidates);
  }
  for (const root of defaultJournalRoots()) {
    const located = await locateJournalIn(root, candidates);
    if (located) return located;
  }
  return undefined;
}

/** Normalize a checklist status into the three states a takeover reader can act on. */
function normalizeStepStatus(status: unknown): string {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (value === 'completed' || value === 'done' || value === 'skipped') return 'completed';
  if (value === 'in_progress' || value === 'running' || value === 'active') return 'in_progress';
  return 'pending';
}

/** Normalize an `update_steps` / `todo_write` / `todo/write` payload into a bounded checklist. */
function normalizeSteps(items: unknown): SessionHandoffStep[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const out: SessionHandoffStep[] = [];
  const seen = new Set<string>();
  for (const item of items.slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const raw = typeof record.content === 'string' ? record.content
      : typeof record.title === 'string' ? record.title : '';
    const title = scrubClip(raw, 160);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push({ title, status: normalizeStepStatus(record.status) });
  }
  return out.length > 0 ? out : undefined;
}

/** The one-line, allow-listed summary of a tool call's arguments. Never the whole argument object. */
function toolSummary(name: string, rawInput: unknown): string {
  if (typeof rawInput === 'string') return scrubClip(rawInput, 160);
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return scrubClip(name, 160);
  const input = rawInput as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof input[key] === 'string' && (input[key] as string).trim() ? input[key] as string : undefined;
  // A checklist write carries no prose worth quoting; its own counts are the useful summary.
  if (isChecklistTool(name)) {
    const steps = normalizeSteps(input.todos ?? input.steps);
    if (steps) {
      const done = steps.filter(step => step.status === 'completed').length;
      return scrubClip(`${steps.length} item(s), ${done} done`, 160);
    }
  }
  const declared = text('toolSummary') ?? text('description');
  if (declared) return scrubClip(declared, 160);
  for (const key of ['CommandLine', 'command', 'cmd']) {
    const value = text(key);
    if (value) return scrubClip(value.split(/\r?\n/)[0] ?? value, 160);
  }
  for (const key of ['Path', 'file_path', 'path']) {
    const value = text(key);
    if (value) return scrubClip(value, 160);
  }
  for (const key of ['Pattern', 'pattern', 'Query', 'query', 'Url', 'url']) {
    const value = text(key);
    if (value) return scrubClip(value, 160);
  }
  return scrubClip(name, 160);
}

/** The display name of an ACP tool snapshot: its `name`, else the `title` prefix, else its kind. */
function acpToolName(tool: Record<string, unknown>): string {
  const name = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (name) return scrubClip(name, 80);
  const title = typeof tool.title === 'string' ? tool.title.trim() : '';
  if (title) return scrubClip(title.split(/\r?\n/)[0] ?? title, 80);
  const kind = typeof tool.kind === 'string' ? tool.kind.trim() : '';
  return scrubClip(kind || 'tool', 80);
}

/** Whether an ACP tool snapshot is a checklist write (`update_steps`, `todo_write`, `TodoWrite`). */
function isChecklistTool(name: string): boolean {
  return /^(update_steps|todo_write|todowrite|write_todos)$/i.test(name);
}

/** One raw tool observation retained while a turn is being folded. */
interface ToolObservation {
  name: string;
  summary: string;
  status: string;
  order: number;
  sequence: number;
}

/** One turn being folded out of the journal. */
interface TurnAccumulator {
  turnNo: number;
  startedAt?: string;
  endedAt?: string;
  reasonKind?: string;
  reasonDetail?: string;
  userText: string;
  assistantText: string;
  observations: Map<string, ToolObservation>;
  steps?: SessionHandoffStep[];
  lastEventMs?: number;
}

/** The parsed facts of one journal, before it becomes a packet section. */
export interface SessionHandoffJournal {
  available: boolean;
  reason?: string;
  resolvedSessionId: string;
  title?: string;
  cwd?: string;
  /** The canonical (main) workspace the journal's `cwd` folds onto. */
  workspacePath?: string;
  workspaceLabel?: string;
  totalTurns: number;
  lastEventAt?: string;
  endState: SessionHandoffEndState;
  endStateDetail?: string;
  turns: SessionHandoffTurn[];
}

/** `{ type, seq, time, data }` — the record envelope DSH really writes. */
interface JournalRecord {
  type?: unknown;
  seq?: unknown;
  time?: unknown;
  data?: Record<string, unknown>;
}

/** A record's timestamp as epoch ms (DSH writes numbers; some hosts write ISO strings). */
function recordTimeMs(record: JournalRecord): number | undefined {
  const value = record.time;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** The last non-empty text block of an assistant `content`/`stream` block list. */
function assistantTextOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  let last = '';
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type !== 'text' || typeof record.text !== 'string') continue;
    if (record.text.trim()) last = record.text;
  }
  return last;
}

/** The user prompt of a `user/message`, or `''` when the record carries no readable text. */
function userTextOf(data: Record<string, unknown>): string {
  const source = data.source as { kind?: unknown } | undefined;
  // DSH injects catalogues/instructions as `user/message` records with a non-user source kind; those
  // are not the coordinator's prompt and must not become the packet's "user asked for".
  if (source && typeof source.kind === 'string' && source.kind !== 'user') return '';
  const content = data.content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as Record<string, unknown>;
    if (record.type === 'text' && typeof record.text === 'string' && record.text.trim()) parts.push(record.text);
  }
  return parts.join('\n');
}

/** Fold an `acpTool` snapshot (and any checklist it carries) into the turn being parsed. */
function observeAcpTool(turn: TurnAccumulator, projection: unknown, order: number): void {
  if (!projection || typeof projection !== 'object') return;
  const snapshot = projection as Record<string, unknown>;
  const tool = snapshot.tool;
  if (!tool || typeof tool !== 'object') return;
  const record = tool as Record<string, unknown>;
  const name = acpToolName(record);
  const status = typeof record.status === 'string' ? record.status : 'pending';
  const callId = typeof record.toolCallId === 'string' && record.toolCallId ? record.toolCallId : `order-${order}`;
  const sequence = typeof snapshot.sequence === 'number' && Number.isFinite(snapshot.sequence) ? snapshot.sequence : 0;
  // A settled snapshot supersedes an earlier `in_progress` one for the same call; an older sequence
  // never overwrites a newer one (DSH replays a message's live prefix before its settled content).
  const previous = turn.observations.get(callId);
  if (previous && previous.sequence > sequence) return;
  const rawInput = record.rawInput;
  turn.observations.set(callId, {
    name,
    summary: toolSummary(name, rawInput),
    status: typeof status === 'string' ? status : 'pending',
    order,
    sequence,
  });
  if (isChecklistTool(name) && rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const input = rawInput as Record<string, unknown>;
    const steps = normalizeSteps(input.todos ?? input.steps);
    if (steps) turn.steps = steps;
  }
}

/** Fold a native DSH `tool/call` record (non-ACP sessions) into the turn being parsed. */
function observeNativeToolCall(turn: TurnAccumulator, data: Record<string, unknown>, order: number): string | undefined {
  const name = typeof data.name === 'string' && data.name.trim() ? scrubClip(data.name, 80) : 'tool';
  const callId = typeof data.callId === 'string' && data.callId ? data.callId : `native-${order}`;
  let args: unknown = data.arguments;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* a non-JSON argument string is summarised verbatim */ }
  }
  turn.observations.set(callId, {
    name, summary: toolSummary(name, args), status: 'pending', order, sequence: order,
  });
  return callId;
}

/** Mark a native `tool/result` as settled (and failed when the result says so). */
function settleNativeToolResult(turn: TurnAccumulator, data: Record<string, unknown>): void {
  const callId = typeof data.callId === 'string' && data.callId ? data.callId : undefined;
  if (!callId) return;
  const observation = turn.observations.get(callId);
  if (!observation) return;
  // A snapshot that already settled this call is the richer source: it carries the tool's own status
  // (which knows about cancellations a raw exit code cannot express), so a `tool/result` must not
  // overwrite it. Only an observation still pending is settled here.
  if (observation.status === 'completed' || observation.status === 'failed') return;
  const explicit = typeof data.isError === 'boolean' ? data.isError : undefined;
  const result = typeof data.result === 'string' ? data.result : '';
  const exitMatch = /\[(?:exit code:\s*|Command finished with exit code\s+)(\d+)\]\s*$/i.exec(result.trim());
  const failed = explicit === true || (exitMatch !== null && exitMatch[1] !== '0');
  observation.status = failed ? 'failed' : 'completed';
}

/** The newest settled tool calls of one turn, capped at {@link SESSION_HANDOFF_TOOL_ACTIONS_MAX}. */
function settledToolActions(turn: TurnAccumulator): SessionHandoffToolAction[] | undefined {
  const settled = [...turn.observations.values()]
    .filter(item => item.status === 'completed' || item.status === 'failed')
    .sort((a, b) => a.order - b.order)
    .slice(-SESSION_HANDOFF_TOOL_ACTIONS_MAX);
  if (settled.length === 0) return undefined;
  return settled.map(item => ({ name: item.name, summary: item.summary, status: item.status }));
}

/** Whether a turn's ending means "the provider refused / errored", including quota exhaustion. */
function classifyEndState(turn: TurnAccumulator): { state: SessionHandoffEndState; detail?: string } {
  const kind = turn.reasonKind;
  if (kind === undefined) return { state: 'working' };
  if (kind === 'completed') return { state: 'completed' };
  if (kind === 'error') {
    const detail = turn.reasonDetail ? scrubClip(turn.reasonDetail, 160) : '';
    return { state: 'quota_or_error', ...(detail ? { detail: `error: ${detail}` } : {}) };
  }
  if (kind === 'max-tokens') return { state: 'quota_or_error', detail: 'error: max-tokens' };
  const detail = turn.reasonDetail ? scrubClip(turn.reasonDetail, 160) : '';
  return { state: 'interrupted', ...(detail ? { detail: `${kind}: ${detail}` } : { detail: kind }) };
}

/** The reason detail of a `turn/end`, folded to one bounded line. */
function reasonDetailOf(reason: unknown): string | undefined {
  if (!reason || typeof reason !== 'object') return undefined;
  const record = reason as Record<string, unknown>;
  const error = record.error;
  const parts: string[] = [];
  if (error && typeof error === 'object') {
    const inner = error as Record<string, unknown>;
    if (typeof inner.code === 'string' && inner.code.trim()) parts.push(inner.code.trim());
    if (typeof inner.message === 'string' && inner.message.trim()) parts.push(inner.message.trim());
  }
  if (typeof record.detail === 'string' && record.detail.trim()) parts.push(record.detail.trim());
  const text = oneLine(parts.join(' · '));
  return text || undefined;
}

/**
 * Parse a decompressed journal into the packet's turn facts.
 *
 * Attribution rules (deliberately simple and deterministic, matching how DSH writes):
 *   - a `user/message` arriving with no open turn is the prompt that OPENS the next turn, so it is
 *     buffered and attached when that `turn/start` arrives (the usual shape: the prompt is appended
 *     just before the turn opens);
 *   - anything else is folded into the turn that is open at that instant;
 *   - `assistant/message` / `assistant/attempt` are scanned in BOTH places an ACP snapshot can live
 *     (`message.content[].acpTool` and `stream[].chunk.block.acpTool`), because a durable message
 *     carries its blocks twice.
 */
export function parseSessionHandoffJournal(text: string, recentTurns: number): {
  turns: SessionHandoffTurn[];
  totalTurns: number;
  title?: string;
  cwd?: string;
  lastEventAt?: string;
  endState: SessionHandoffEndState;
  endStateDetail?: string;
} {
  const limit = Math.max(SESSION_HANDOFF_MIN_TURNS, Math.min(SESSION_HANDOFF_MAX_TURNS, Math.trunc(recentTurns)));
  const turns: TurnAccumulator[] = [];
  let open: TurnAccumulator | undefined;
  let pendingUserText = '';
  let title: string | undefined;
  let cwd: string | undefined;
  let lastEventMs: number | undefined;
  let observationOrder = 0;

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); }
    catch { continue; } // a truncated line is a flush artifact, not a fatal error
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as JournalRecord;
    const type = typeof record.type === 'string' ? record.type : '';
    const data = record.data && typeof record.data === 'object' ? record.data : {};
    const timeMs = recordTimeMs(record);
    if (timeMs !== undefined && (lastEventMs === undefined || timeMs > lastEventMs)) lastEventMs = timeMs;

    if (type === 'session') {
      // The header is the one record DSH writes WITHOUT a `data` envelope: `{type, version, id, createdAt,
      // cwd, ...}`. Read both spellings so a future envelope change cannot silently lose the workspace.
      const header = record as unknown as Record<string, unknown>;
      const headerCwd = typeof header.cwd === 'string' ? header.cwd : undefined;
      if (headerCwd && headerCwd.trim()) cwd ??= headerCwd;
      else if (typeof data.cwd === 'string' && data.cwd.trim()) cwd ??= data.cwd;
      continue;
    }
    if (type === 'session/title') {
      const next = typeof data.title === 'string' ? scrubClip(data.title, MAX_TITLE_CHARS) : '';
      if (next) title = next;
      continue;
    }
    if (type === 'turn/start') {
      const turnNo = typeof data.turn === 'number' && Number.isFinite(data.turn) ? data.turn : turns.length + 1;
      const accumulator: TurnAccumulator = {
        turnNo,
        ...(timeMs !== undefined ? { startedAt: new Date(timeMs).toISOString() } : {}),
        userText: pendingUserText,
        assistantText: '',
        observations: new Map(),
        ...(timeMs !== undefined ? { lastEventMs: timeMs } : {}),
      };
      pendingUserText = '';
      turns.push(accumulator);
      open = accumulator;
      continue;
    }
    if (type === 'turn/end') {
      const turnNo = typeof data.turn === 'number' && Number.isFinite(data.turn) ? data.turn : undefined;
      const target = (turnNo === undefined ? undefined : turns.find(item => item.turnNo === turnNo)) ?? open;
      if (target) {
        if (timeMs !== undefined) target.endedAt = new Date(timeMs).toISOString();
        const reason = data.reason;
        const kind = reason && typeof reason === 'object' ? (reason as Record<string, unknown>).kind : undefined;
        if (typeof kind === 'string' && kind.trim()) target.reasonKind = scrubClip(kind, 32);
        const detail = reasonDetailOf(reason);
        if (detail) target.reasonDetail = detail;
        if (timeMs !== undefined) target.lastEventMs = Math.max(target.lastEventMs ?? 0, timeMs);
      }
      if (open && (target === undefined || target === open)) open = undefined;
      continue;
    }
    if (type === 'user/message') {
      const prompt = userTextOf(data);
      if (!prompt) continue;
      if (open) open.userText = open.userText ? `${open.userText}\n${prompt}` : prompt;
      else pendingUserText = pendingUserText ? `${pendingUserText}\n${prompt}` : prompt;
      continue;
    }
    if (type === 'todo/write') {
      const steps = normalizeSteps(data.todos);
      if (steps && open) open.steps = steps;
      continue;
    }
    if (type === 'tool/call') {
      if (open) observeNativeToolCall(open, data, observationOrder++);
      continue;
    }
    if (type === 'tool/result') {
      if (open) settleNativeToolResult(open, data);
      continue;
    }
    if (type === 'assistant/message' || type === 'assistant/attempt') {
      if (!open) continue;
      const message = data.message && typeof data.message === 'object' ? data.message as Record<string, unknown> : undefined;
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          observeAcpTool(open, (block as Record<string, unknown>).acpTool, observationOrder++);
        }
        const text = assistantTextOf(content);
        if (text.trim()) open.assistantText = text;
      }
      const stream = data.stream;
      if (Array.isArray(stream)) {
        for (const entry of stream) {
          if (!entry || typeof entry !== 'object') continue;
          const chunk = (entry as Record<string, unknown>).chunk;
          if (!chunk || typeof chunk !== 'object') continue;
          const block = (chunk as Record<string, unknown>).block;
          if (!block || typeof block !== 'object') continue;
          observeAcpTool(open, (block as Record<string, unknown>).acpTool, observationOrder++);
        }
      }
      continue;
    }
  }

  // A prompt with no turn after it still belongs to the session: it is what the NEXT session resumes.
  if (pendingUserText && turns.length === 0) {
    turns.push({ turnNo: 1, userText: pendingUserText, assistantText: '', observations: new Map() });
  }
  const totalTurns = turns.length;
  const selected = turns.slice(-limit).map((turn): SessionHandoffTurn => {
    const steps = turn.steps;
    const actions = settledToolActions(turn);
    const classification = classifyEndState(turn);
    return {
      turnNo: turn.turnNo,
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      userText: scrubClip(turn.userText, SESSION_HANDOFF_TEXT_MAX_CHARS),
      assistantTail: clipTail(scrub(turn.assistantText), SESSION_HANDOFF_TEXT_MAX_CHARS),
      ...(classification.state === 'quota_or_error' || classification.state === 'interrupted'
        ? { abortedOrError: classification.detail ?? classification.state }
        : {}),
      ...(steps ? { latestSteps: steps.slice(0, 20) } : {}),
      ...(actions ? { recentToolActions: actions } : {}),
    };
  });
  const lastTurn = turns[turns.length - 1];
  const end = lastTurn ? classifyEndState(lastTurn) : { state: 'unknown' as SessionHandoffEndState };
  return {
    turns: selected,
    totalTurns,
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    ...(lastEventMs !== undefined ? { lastEventAt: new Date(lastEventMs).toISOString() } : {}),
    endState: end.state,
    ...(end.detail ? { endStateDetail: end.detail } : {}),
  };
}

export interface ReadSessionHandoffJournalOptions {
  /**
   * Pin the DSH sessions root. Omitted (the normal case) means "search the host": the hot store from
   * `dshPaths()` (which honours `DSH_HOME` and `DSH_SESSIONS_DIR`) and then the cold archive
   * `sessions-archive`, live copy first. An explicit value is honoured EXCLUSIVELY, so a test or an
   * operator pinning one root never gets a host-wide search leaking into it.
   */
  sessionsDirectory?: string;
  /** How many turns to return (1..10). */
  recentTurns?: number;
  /** A decompressed journal larger than this is reported instead of parsed. */
  maxBytes?: number;
}

/**
 * Read one session's journal and fold it into the packet's session/turn facts.
 *
 * Fail-open by contract: an unusable id is `invalid_session_id`, a missing file is `session_not_found`,
 * an oversized one is `file_too_large`, and anything else is `session_unreadable`. Every reason is a
 * machine code — an absolute path in an error string would leak the operator's directory layout.
 */
export async function readSessionHandoffJournal(
  sessionId: string,
  options: ReadSessionHandoffJournalOptions = {},
): Promise<SessionHandoffJournal> {
  const recentTurns = options.recentTurns ?? SESSION_HANDOFF_DEFAULT_TURNS;
  const resolvedSessionId = resolveSessionHandoffId(sessionId);
  const empty = (reason: string, extra: Partial<SessionHandoffJournal> = {}): SessionHandoffJournal => ({
    available: false, reason, resolvedSessionId, totalTurns: 0, endState: 'unknown', turns: [], ...extra,
  });
  if (!isValidSessionId(sessionId)) return empty('invalid_session_id');
  const candidates = sessionIdCandidates(sessionId);
  if (candidates.length === 0) return empty('invalid_session_id');
  const located = await locateJournal(options.sessionsDirectory, candidates);
  if (!located) return empty('session_not_found');
  const maxBytes = options.maxBytes ?? SESSION_HANDOFF_JOURNAL_MAX_BYTES;
  let bytes: Buffer;
  try {
    const info = await lstat(located.file);
    if (!info.isFile() || info.isSymbolicLink()) return empty('session_not_found');
    if (info.size > maxBytes) return empty('file_too_large', { resolvedSessionId: located.directoryName });
    bytes = await readFile(located.file);
  } catch { return empty('session_unreadable', { resolvedSessionId: located.directoryName }); }
  let text: string;
  try {
    text = located.file.endsWith('.zstd') ? decodeJournalZstd(bytes, maxBytes) : bytes.toString('utf8');
  } catch (error) {
    // An over-budget inflate is a size answer, not a corruption answer: the caller asked for a bounded
    // read and the file is simply too big to be one.
    return empty(error instanceof FileTooLargeError ? 'file_too_large' : 'session_unreadable',
      { resolvedSessionId: located.directoryName });
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return empty('file_too_large', { resolvedSessionId: located.directoryName });
  const parsed = parseSessionHandoffJournal(text, recentTurns);
  const workspace = parsed.cwd ? resolveCanonicalWorkspace(parsed.cwd) : undefined;
  if (parsed.totalTurns === 0) {
    return {
      available: false, reason: 'session_has_no_turns', resolvedSessionId: located.directoryName,
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
      ...(parsed.lastEventAt ? { lastEventAt: parsed.lastEventAt } : {}),
      totalTurns: 0, endState: 'unknown', turns: [],
    };
  }
  return {
    available: true,
    resolvedSessionId: located.directoryName,
    ...(parsed.title ? { title: parsed.title } : {}),
    ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    ...(workspace ? { workspacePath: workspace.workspacePath, workspaceLabel: workspace.workspaceLabel } : {}),
    totalTurns: parsed.totalTurns,
    ...(parsed.lastEventAt ? { lastEventAt: parsed.lastEventAt } : {}),
    endState: parsed.endState,
    ...(parsed.endStateDetail ? { endStateDetail: parsed.endStateDetail } : {}),
    turns: parsed.turns,
  };
}

// -------------------------------------------------------------------------------------------------
// Workspace live state (read-only git probes)
// -------------------------------------------------------------------------------------------------

/** Runs one `git` command and returns its stdout, or `undefined` when it fails/times out. */
export type GitRunner = (args: readonly string[], cwd: string, timeoutMs: number) => Promise<string | undefined>;

const defaultGitRunner: GitRunner = (args, cwd, timeoutMs) => new Promise(resolve => {
  execFile('git', [...args], { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
    resolve(error ? undefined : String(stdout));
  });
});

/** A collector a test (or an operator) may substitute for the real `git` probe. */
export type WorkspaceLiveStateCollector = (
  workspacePath: string,
  options: { timeoutMs: number; maxWorktrees: number },
) => Promise<SessionHandoffWorkspace>;

/**
 * Probe the workspace with two strictly read-only git commands:
 *
 *   1. `git worktree list --porcelain` — the repo root, the checked-out branch/sha of every worktree;
 *   2. `git status --porcelain` per worktree (at most {@link SESSION_HANDOFF_MAX_WORKTREES}), for a
 *      dirty-file count.
 *
 * Never `add`/`commit`/`stash`/`fetch`; never a network call. Every failure (no git binary, not a
 * repository, a slow filesystem, a timeout) degrades to `available: false` with a code.
 */
export const collectWorkspaceLiveState: WorkspaceLiveStateCollector = async (workspacePath, options) => {
  const run = defaultGitRunner;
  const timeoutMs = Math.max(100, Math.min(options.timeoutMs, SESSION_HANDOFF_GIT_TIMEOUT_MS));
  // Clamp HERE as well as at the call site: the collector is exported and a caller may hand in any
  // number, and one `git status` per worktree on a repo with hundreds of them is a real cost.
  const maxWorktrees = Math.max(0, Math.min(Math.trunc(options.maxWorktrees), SESSION_HANDOFF_MAX_WORKTREES));
  const listing = await run(['worktree', 'list', '--porcelain'], workspacePath, timeoutMs);
  if (listing === undefined) return { available: false, reason: 'git_unavailable', worktrees: [] };
  const worktrees: SessionHandoffWorktree[] = [];
  let current: SessionHandoffWorktree | undefined;
  for (const line of listing.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) { current = undefined; continue; }
    const space = trimmed.indexOf(' ');
    const key = space < 0 ? trimmed : trimmed.slice(0, space);
    const value = space < 0 ? '' : trimmed.slice(space + 1).trim();
    if (key === 'worktree') {
      current = { path: value };
      worktrees.push(current);
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value.slice(0, 40);
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'locked') current.locked = true;
  }
  if (worktrees.length === 0) return { available: false, reason: 'not_a_repository', worktrees: [] };
  const repoRoot = worktrees[0]!.path;
  const focused = worktrees.find(item => item.path === workspacePath) ?? worktrees[0]!;
  // Dirty counts, bounded: one `status` per worktree, never more than the documented cap.
  await Promise.all(worktrees.slice(0, maxWorktrees).map(async worktree => {
    try {
      const info = await lstat(worktree.path);
      if (!info.isDirectory()) return;
    } catch { return; }
    const status = await run(['status', '--porcelain'], worktree.path, timeoutMs);
    if (status === undefined) return;
    worktree.dirtyCount = status.split('\n').filter(line => line.trim().length > 0).length;
  }));
  return {
    available: true,
    ...(repoRoot ? { repoRoot } : {}),
    ...(focused.branch ? { headBranch: focused.branch } : {}),
    ...(focused.head ? { headSha: focused.head } : {}),
    worktrees,
  };
};

// -------------------------------------------------------------------------------------------------
// Ledger facts the caller (the gateway) projected read-only
// -------------------------------------------------------------------------------------------------

/** One job the caller's ledger reports, already reduced to the fields a takeover needs. */
export interface SessionHandoffJobFacts {
  jobId: string;
  title?: string;
  targetId: string;
  cwd?: string;
  executionStatus: string;
  childSessionId?: string;
  updatedAt: string;
  createdAt?: string;
  inFlightAttemptIds: readonly string[];
  unresolvedAttemptIds: readonly string[];
  resultSummary?: string;
  gateStatus?: 'passed' | 'rejected' | 'pending' | 'none';
  reviewStatus?: 'accepted' | 'changes_requested' | 'pending';
}

/** The approval queue for one session, exactly as the gateway's own projection counts it. */
export interface SessionHandoffApprovalFacts {
  pendingProcessRequests: number;
  openTicketProposals: number;
  activeTickets: number;
  items: readonly SessionHandoffApprovalItem[];
}

/** Everything the gateway contributes to a packet; the module owns the projection. */
export interface SessionHandoffFacts {
  jobs: readonly SessionHandoffJobFacts[];
  approvals: SessionHandoffApprovalFacts;
  inbox: readonly SessionHandoffInboxMessage[];
  /**
   * Set to `false` when the caller could not read the ledger at all (no gateway, or its storage is
   * unavailable). The packet then says so instead of implying an empty, quiet session.
   */
  ledgerAvailable?: boolean;
  /** Why the ledger could not be read. A machine code, never a path or a credential. */
  ledgerReason?: string;
}

/** The empty facts bag: a packet is still a valid answer without any A2A history. */
export function emptySessionHandoffFacts(reason = 'no_ledger_source'): SessionHandoffFacts {
  return {
    jobs: [],
    approvals: { pendingProcessRequests: 0, openTicketProposals: 0, activeTickets: 0, items: [] },
    inbox: [],
    ledgerAvailable: false,
    ledgerReason: reason,
  };
}

/** Statuses that are not "still in flight" for a takeover reader. */
const HANDOFF_TERMINAL = new Set(['completed', 'failed', 'canceled', 'rejected']);

/** Whether a job is still in flight (dispatched, unresolved, or holding an open attempt). */
export function isHandoffActiveJob(job: SessionHandoffJobFacts): boolean {
  if (job.inFlightAttemptIds.length > 0 || job.unresolvedAttemptIds.length > 0) return true;
  return !HANDOFF_TERMINAL.has(job.executionStatus);
}

/** Newest-first by `updatedAt`, with a stable `jobId` tie-break so two reads agree. */
function byUpdatedAtDesc(left: { updatedAt: string; jobId: string }, right: { updatedAt: string; jobId: string }): number {
  const diff = String(right.updatedAt).localeCompare(String(left.updatedAt));
  return diff !== 0 ? diff : left.jobId.localeCompare(right.jobId);
}

// -------------------------------------------------------------------------------------------------
// Packet assembly
// -------------------------------------------------------------------------------------------------

export interface BuildSessionHandoffOptions extends ReadSessionHandoffJournalOptions {
  /** How many terminal jobs to list (0..20). */
  recentJobs?: number;
  /** `false` skips the workspace probe entirely (no `git` process is spawned). */
  includeWorkspace?: boolean;
  /** Override the workspace probe (tests, or an operator with a non-git workspace). */
  workspaceCollector?: WorkspaceLiveStateCollector;
  /** Clock injection so a packet is reproducible. */
  now?: () => Date;
}

/**
 * Build the whole packet: journal facts + A2A ledger facts + a bounded workspace probe + guidance.
 *
 * Read-only end to end. Every sub-read is fail-open, so a packet is always returned: the worst case is
 * `journalAvailable: false` plus the ledger's own view of the session.
 */
export async function buildSessionHandoffPacket(
  sessionId: string,
  facts: SessionHandoffFacts,
  options: BuildSessionHandoffOptions = {},
): Promise<SessionHandoffPacket> {
  const recentJobs = Math.max(SESSION_HANDOFF_MIN_JOBS,
    Math.min(SESSION_HANDOFF_MAX_JOBS, Math.trunc(options.recentJobs ?? SESSION_HANDOFF_DEFAULT_JOBS)));
  const journal = await readSessionHandoffJournal(sessionId, {
    ...(options.sessionsDirectory ? { sessionsDirectory: options.sessionsDirectory } : {}),
    ...(options.recentTurns === undefined ? {} : { recentTurns: options.recentTurns }),
    ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
  });

  const activeJobFacts = facts.jobs.filter(isHandoffActiveJob).sort(byUpdatedAtDesc);
  const activeJobs: SessionHandoffActiveJob[] = activeJobFacts
    .slice(0, SESSION_HANDOFF_MAX_ACTIVE_JOBS)
    .map(job => ({
      jobId: job.jobId,
      ...(job.title ? { title: scrubClip(job.title, MAX_TITLE_CHARS) } : {}),
      targetId: job.targetId,
      ...(job.cwd ? { cwd: job.cwd } : {}),
      executionStatus: job.executionStatus,
      ...(job.childSessionId ? { childSessionId: job.childSessionId } : {}),
      updatedAt: job.updatedAt,
    }));

  const recentTerminalJobs: SessionHandoffTerminalJob[] = facts.jobs
    .filter(job => HANDOFF_TERMINAL.has(job.executionStatus))
    .sort(byUpdatedAtDesc)
    .slice(0, recentJobs)
    .map(job => ({
      jobId: job.jobId,
      ...(job.title ? { title: scrubClip(job.title, MAX_TITLE_CHARS) } : {}),
      executionStatus: job.executionStatus,
      updatedAt: job.updatedAt,
      ...(job.gateStatus ? { gateStatus: job.gateStatus } : {}),
      ...(job.reviewStatus ? { reviewStatus: job.reviewStatus } : {}),
      ...(job.resultSummary ? { resultSummary: scrubClip(job.resultSummary, SESSION_HANDOFF_RESULT_SUMMARY_MAX_CHARS) } : {}),
    }));

  const pendingInboxMessages = [...facts.inbox]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.messageId.localeCompare(b.messageId))
    .slice(0, MAX_INBOX_ITEMS)
    .map(item => ({
      messageId: item.messageId,
      direction: item.direction,
      peerSessionId: item.peerSessionId,
      ...(item.summary ? { summary: scrubClip(item.summary, 160) } : {}),
      expectsReply: item.expectsReply,
      createdAt: item.createdAt,
    }));

  const a2aLedger: SessionHandoffLedger = {
    available: facts.ledgerAvailable !== false,
    ...(facts.ledgerReason ? { reason: facts.ledgerReason } : {}),
    activeJobs,
    ...(activeJobFacts.length > activeJobs.length ? { activeJobTotal: activeJobFacts.length } : {}),
    pendingApprovals: {
      pendingProcessRequests: facts.approvals.pendingProcessRequests,
      openTicketProposals: facts.approvals.openTicketProposals,
      activeTickets: facts.approvals.activeTickets,
      items: facts.approvals.items.slice(0, MAX_APPROVAL_ITEMS).map(item => ({
        kind: scrubClip(item.kind, 40),
        id: scrubClip(item.id, 80),
        jobId: scrubClip(item.jobId, 80),
        ...(item.title ? { title: scrubClip(item.title, 120) } : {}),
        ...(item.summary ? { summary: scrubClip(item.summary, 160) } : {}),
      })),
    },
    recentTerminalJobs,
    pendingInboxMessages,
  };

  const workspacePath = journal.workspacePath;
  let workspaceLiveState: SessionHandoffWorkspace | undefined;
  if (options.includeWorkspace !== false) {
    if (!workspacePath) workspaceLiveState = { available: false, reason: 'no_workspace', worktrees: [] };
    else {
      const collector = options.workspaceCollector ?? collectWorkspaceLiveState;
      try {
        workspaceLiveState = await collector(workspacePath, {
          timeoutMs: SESSION_HANDOFF_GIT_TIMEOUT_MS,
          maxWorktrees: SESSION_HANDOFF_MAX_WORKTREES,
        });
      } catch { workspaceLiveState = { available: false, reason: 'probe_failed', worktrees: [] }; }
    }
  }

  const session: SessionHandoffSessionBlock = {
    sessionId,
    resolvedSessionId: journal.resolvedSessionId,
    ...(journal.title ? { title: journal.title } : {}),
    ...(workspacePath ? { workspacePath } : {}),
    ...(journal.workspaceLabel ? { workspaceLabel: journal.workspaceLabel } : {}),
    journalAvailable: journal.available,
    ...(journal.reason ? { journalReason: journal.reason } : {}),
    totalTurns: journal.totalTurns,
    ...(journal.lastEventAt ? { lastEventAt: journal.lastEventAt } : {}),
    endState: journal.endState,
    ...(journal.endStateDetail ? { endStateDetail: journal.endStateDetail } : {}),
  };

  const packet: SessionHandoffPacket = {
    schemaVersion: SESSION_HANDOFF_SCHEMA_VERSION,
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    session,
    recentTurns: journal.turns,
    a2aLedger,
    ...(workspaceLiveState ? { workspaceLiveState } : {}),
    takeoverGuidance: { suggestedOriginSessionId: journal.resolvedSessionId, blockers: [], nextActions: [] },
  };
  packet.takeoverGuidance = buildTakeoverGuidance(packet);
  return packet;
}

/**
 * The deterministic "what blocks a takeover, and what to do next" list.
 *
 * It is derived ONLY from the packet's own fields, so a caller can recompute it from a serialized packet
 * and get the same answer — and so it can never claim a fact the packet does not show.
 */
export function buildTakeoverGuidance(packet: SessionHandoffPacket): SessionHandoffGuidance {
  const { session, a2aLedger } = packet;
  const blockers: string[] = [];
  const nextActions: string[] = [];
  if (!session.journalAvailable) {
    blockers.push(`no readable journal (${session.journalReason ?? 'unknown'})`);
    nextActions.push('work from the A2A ledger below; the transcript is not on this host');
  } else {
    nextActions.push(`resume after turn ${session.totalTurns} (${session.endState})`);
  }
  if (session.endState === 'quota_or_error') {
    blockers.push(`the last turn ended in error (${session.endStateDetail ?? 'unknown'})`);
    nextActions.push('re-dispatch or continue the interrupted work once the provider is usable again');
  } else if (session.endState === 'interrupted') {
    blockers.push(`the last turn was interrupted (${session.endStateDetail ?? 'unknown'})`);
    nextActions.push('confirm the interrupted turn left no half-applied change before continuing');
  } else if (session.endState === 'working') {
    blockers.push('the last turn has not ended; the session may still be running');
  }
  if (!a2aLedger.available) {
    blockers.push(`the A2A ledger was not read (${a2aLedger.reason ?? 'unknown'})`);
    nextActions.push('read the ledger from the gateway (or the workbench page) before assuming nothing is in flight');
  }
  if (a2aLedger.activeJobs.length > 0) {
    // Say the TRUE total when the list was truncated, so a reader never mistakes the shown slice for all.
    const total = a2aLedger.activeJobTotal ?? a2aLedger.activeJobs.length;
    blockers.push(total > a2aLedger.activeJobs.length
      ? `${total} A2A job(s) still in flight (showing the newest ${a2aLedger.activeJobs.length})`
      : `${total} A2A job(s) still in flight`);
    for (const job of a2aLedger.activeJobs.slice(0, 3)) {
      nextActions.push(`check ${job.jobId} with task({ action: "query", jobId }) before starting duplicate work`);
    }
  }
  const approvals = a2aLedger.pendingApprovals;
  if (approvals.pendingProcessRequests > 0) {
    blockers.push(`${approvals.pendingProcessRequests} process request(s) waiting for a human`);
    nextActions.push('answer the pending process request(s) from the workbench page or approval({ action: "answer" })');
  }
  if (approvals.openTicketProposals > 0) {
    blockers.push(`${approvals.openTicketProposals} open ticket proposal(s)`);
    nextActions.push('settle the open ticket proposal(s) before closing the task');
  }
  if (a2aLedger.pendingInboxMessages.length > 0) {
    blockers.push(`${a2aLedger.pendingInboxMessages.length} cross-session message(s) awaiting a reply`);
    nextActions.push('reply to the waiting message(s) with conversation_send({ replyToMessageId })');
  }
  const dirty = (packet.workspaceLiveState?.worktrees ?? []).filter(worktree => (worktree.dirtyCount ?? 0) > 0);
  if (dirty.length > 0) {
    blockers.push(`${dirty.length} worktree(s) hold uncommitted changes`);
    nextActions.push(`inspect the uncommitted work in ${dirty[0]!.path}`);
  }
  if (blockers.length === 0) nextActions.push('no blocker found; continue the task from the recent turns');
  return { suggestedOriginSessionId: session.resolvedSessionId, blockers, nextActions };
}

// -------------------------------------------------------------------------------------------------
// Markdown
// -------------------------------------------------------------------------------------------------

/** A checklist status as a one-character marker. */
function stepMarker(status: string): string {
  return status === 'completed' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]';
}

/**
 * Render a packet as compact, copy-pasteable Markdown for the session that takes over.
 *
 * Deliberately dense: the whole point is that a resuming agent can read this instead of a transcript,
 * so every line is either a fact it can act on or is omitted.
 */
export function formatSessionHandoffMarkdown(packet: SessionHandoffPacket): string {
  const { session, a2aLedger, workspaceLiveState, takeoverGuidance } = packet;
  const lines: string[] = [];
  lines.push(`# Session handoff · ${session.resolvedSessionId}`);
  lines.push('');
  lines.push(`- schemaVersion: ${packet.schemaVersion} · generatedAt: ${packet.generatedAt}`);
  if (session.title) lines.push(`- title: ${session.title}`);
  if (session.workspaceLabel || session.workspacePath) {
    lines.push(`- workspace: ${session.workspaceLabel ?? ''}${session.workspacePath ? ` (${session.workspacePath})` : ''}`.replace('  ', ' '));
  }
  lines.push(session.journalAvailable
    ? `- journal: available · ${session.totalTurns} turn(s)${session.lastEventAt ? ` · last event ${session.lastEventAt}` : ''}`
    : `- journal: unavailable (${session.journalReason ?? 'unknown'})`);
  lines.push(`- end state: ${session.endState}${session.endStateDetail ? ` — ${session.endStateDetail}` : ''}`);

  if (packet.recentTurns.length > 0) {
    lines.push('');
    lines.push(`## Recent turns (${packet.recentTurns.length} of ${session.totalTurns})`);
    for (const turn of packet.recentTurns) {
      lines.push('');
      const clock = [turn.startedAt, turn.endedAt].filter(Boolean).join(' → ');
      lines.push(`### Turn ${turn.turnNo}${clock ? ` · ${clock}` : ''}${turn.abortedOrError ? ` · ${turn.abortedOrError}` : ''}`);
      if (turn.userText) lines.push(`- user: ${turn.userText}`);
      if (turn.assistantTail) lines.push(`- assistant: ${turn.assistantTail}`);
      if (turn.latestSteps && turn.latestSteps.length > 0) {
        lines.push(`- steps: ${turn.latestSteps.map(step => `${stepMarker(step.status)} ${step.title}`).join(' · ')}`);
      }
      if (turn.recentToolActions && turn.recentToolActions.length > 0) {
        lines.push(`- tools: ${turn.recentToolActions.map(tool => `${tool.name} — ${tool.summary} (${tool.status})`).join('; ')}`);
      }
    }
  }

  lines.push('');
  lines.push('## A2A ledger');
  if (!a2aLedger.available) {
    lines.push(`- not read (${a2aLedger.reason ?? 'unknown'}) — the empty lists below are NOT "nothing in flight"`);
  }
  lines.push(`- active jobs (${a2aLedger.activeJobs.length})`);
  for (const job of a2aLedger.activeJobs) {
    lines.push(`  - ${job.jobId}${job.title ? ` “${job.title}”` : ''} → ${job.targetId} · ${job.executionStatus}${job.cwd ? ` · ${job.cwd}` : ''}${job.childSessionId ? ` · child ${job.childSessionId}` : ''}`);
  }
  const approvals = a2aLedger.pendingApprovals;
  lines.push(`- pending approvals: ${approvals.pendingProcessRequests} process request(s) · ${approvals.openTicketProposals} ticket proposal(s) · ${approvals.activeTickets} active ticket(s)`);
  for (const item of approvals.items) {
    lines.push(`  - ${item.kind} ${item.id} on ${item.jobId}${item.title ? ` “${item.title}”` : ''}${item.summary ? ` — ${item.summary}` : ''}`);
  }
  lines.push(`- recent terminal jobs (${a2aLedger.recentTerminalJobs.length})`);
  for (const job of a2aLedger.recentTerminalJobs) {
    lines.push(`  - ${job.jobId}${job.title ? ` “${job.title}”` : ''} · ${job.executionStatus}${job.gateStatus ? ` · gate ${job.gateStatus}` : ''}${job.reviewStatus ? ` · review ${job.reviewStatus}` : ''} · ${job.updatedAt}${job.resultSummary ? ` — ${job.resultSummary}` : ''}`);
  }
  lines.push(`- inbox awaiting reply (${a2aLedger.pendingInboxMessages.length})`);
  for (const message of a2aLedger.pendingInboxMessages) {
    lines.push(`  - ${message.direction} ${message.messageId} ↔ ${message.peerSessionId}${message.summary ? ` — ${message.summary}` : ''}${message.expectsReply ? ' · expects reply' : ''}`);
  }

  if (workspaceLiveState) {
    lines.push('');
    lines.push('## Workspace live state');
    if (!workspaceLiveState.available) {
      lines.push(`- unavailable (${workspaceLiveState.reason ?? 'unknown'})`);
    } else {
      lines.push(`- repo: ${workspaceLiveState.repoRoot ?? 'unknown'}${workspaceLiveState.headBranch ? ` @ ${workspaceLiveState.headBranch}` : ''}${workspaceLiveState.headSha ? ` (${workspaceLiveState.headSha.slice(0, 12)})` : ''}`);
      for (const worktree of workspaceLiveState.worktrees) {
        const facts = [
          worktree.branch ? worktree.branch : worktree.detached ? 'detached' : 'no branch',
          worktree.head ? worktree.head.slice(0, 12) : undefined,
          worktree.dirtyCount === undefined ? undefined : `${worktree.dirtyCount} dirty`,
          worktree.locked ? 'locked' : undefined,
        ].filter(Boolean).join(' · ');
        lines.push(`  - ${worktree.path}${facts ? ` (${facts})` : ''}`);
      }
    }
  }

  lines.push('');
  lines.push('## Takeover guidance');
  lines.push(`- suggested origin session: ${takeoverGuidance.suggestedOriginSessionId}`);
  if (takeoverGuidance.blockers.length === 0) lines.push('- blockers: none');
  else for (const blocker of takeoverGuidance.blockers) lines.push(`- blocker: ${blocker}`);
  for (const action of takeoverGuidance.nextActions) lines.push(`- next: ${action}`);
  lines.push('');
  return lines.join('\n');
}
