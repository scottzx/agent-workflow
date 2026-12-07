/**
 * Read-only coordinator-session turn timeline (PR-T5, re-based on `@1agents/session-reader` in PR-T10).
 *
 * The Workbench could already show WHAT a trace cost and how it was wired, but not WHAT THE
 * COORDINATOR DID with its own turns: 19 rounds of local exploration interleaved with A2A dispatches
 * looked like one flat list of jobs, so "which turn dispatched which task" had to be reconstructed by
 * hand from timestamps. This module projects one `sessionId` as turns — steps, tool calls, tokens, and
 * the A2A jobs that turn dispatched.
 *
 * RESPONSIBILITY SPLIT (PR-T10, deliberate and load-bearing):
 *
 *   `@1agents/session-reader` OWNS the read side of a session log. It locates the file across every
 *   supported host (DSH hot store, DSH cold archive, Claude Code, Codex, Antigravity, Grok), decompresses
 *   multi-frame zstd, parses JSONL, extracts zero-content metadata (`title`, `cwd`, pure-fs worktree
 *   normalization) and per-turn structural metrics, and keeps its own bounded in-process LRU caches.
 *
 *   1ACP OWNS every orchestration and ledger fact. A2A dispatch/fork anchoring, `returnTurn` merges,
 *   `returnedJobs`, `childSessionId`, `branchKind`, cross-session message edges, gates, approvals and the
 *   vertical Git branch tree are computed HERE, from the ledger, and are never the reader's business.
 *
 * This file therefore contains NO journal scanner, NO zstd walker, NO JSONL parser and NO turn/metadata
 * cache: those were duplicated 1ACP-side copies of the reader's own logic and were removed in PR-T10. What
 * remains is the session-id boundary check, the canonical-workspace fold for the ledger's own recorded
 * `cwd`, the empty-answer shape, the pure job/message merge, and thin async delegates.
 *
 * HARD PRIVACY CONTRACT (unchanged, and now structurally the reader's too):
 *
 *   A session log is a full transcript. It contains `user/message` bodies, assistant text, tool arguments
 *   and tool results — which routinely carry prompts, credentials, cookies and `.env` values. NOTHING from
 *   those fields is read into the timeline model: the reader matches structured metadata shapes only
 *   (turn number, step number, usage counters, todo counts) and DROPS the payload. There is no "return the
 *   raw event for debugging" path, by construction. Journal content is never returned, never written to
 *   disk and never entered into the ledger.
 *
 * Everything else is fail-open: a missing, unreadable, oversized or corrupt session file yields an
 * `available: false` answer with a reason, never a thrown error, because a diagnostic panel must not be
 * able to fail a request.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize, sep } from 'node:path';
import {
  DEFAULT_METADATA_MAX_BYTES, DEFAULT_MAX_TURNS, DEFAULT_TURNS_MAX_BYTES,
  isSessionMetadataCached as readerIsSessionMetadataCached,
  readSessionMetadata as readerReadSessionMetadata,
  readSessionTurns as readerReadSessionTurns,
  resetTelemetryCache as readerResetTelemetryCache,
  type SessionMetadataResult, type SessionTurnMetrics,
} from '@1agents/session-reader';

// -------------------------------------------------------------------------------------------------
// Limits
//
// Re-exported from the reader so 1ACP and the reader can never disagree about the documented caps, and so
// existing importers of this module keep compiling.
// -------------------------------------------------------------------------------------------------

/** A decompressed session log larger than this is refused by the reader instead of being parsed. */
export const SESSION_TIMELINE_MAX_BYTES = DEFAULT_TURNS_MAX_BYTES;
/** How many turns one response may carry. A 19-round session fits easily; a runaway file does not. */
export const SESSION_TIMELINE_MAX_TURNS = DEFAULT_MAX_TURNS;
/**
 * The reader's SMALLER single-file byte cap for a metadata read. Reading `cwd`/`title` only needs the head
 * of a huge journal, and the metadata path runs inside a hot list/spectrum request — so it must never
 * decompress a 64 MiB journal just to learn a session's title.
 */
export const SESSION_METADATA_MAX_BYTES = DEFAULT_METADATA_MAX_BYTES;

/**
 * The only characters a `sessionId` may contain.
 *
 * This is a security boundary, not cosmetics: the id becomes a path segment. `.` is allowed (DSH ids
 * look like `session-<uuid>`), but `..` as a whole segment, `/`, `\`, NUL, any control character and
 * any whitespace are refused before a single `stat` happens — see {@link isValidSessionId}.
 */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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
// Canonical workspace resolution (PR-T7)
//
// A job runs inside a DSH session whose `cwd` is written into the session journal. That `cwd` is often
// a git WORKTREE path (`<repo>/.1agents/worktrees/<name>` etc.), which would scatter one logical
// project across many rows in the trace list. This function collapses such paths back to the MAIN
// workspace, so a fan of historical worktrees groups under one `workspaceLabel`. It is a pure, bounded,
// read-only lookup — it never spawns a child process and never writes. It recognizes a LIVE git
// worktree through the `.git` "file" (contents start with `gitdir:`), and a DELETED/PATH-ONLY worktree
// through the project's own stable worktree directory conventions.
// -------------------------------------------------------------------------------------------------

/** One canonical workspace a session's `cwd` maps onto. */
export interface CanonicalWorkspace {
  /** The main (non-worktree) workspace directory the trace belongs to. */
  workspacePath: string;
  /** `basename(workspacePath)`: the display label the list groups by. */
  workspaceLabel: string;
  /** True when the original `cwd` pointed at a git worktree that was folded into the main workspace. */
  isWorktree: boolean;
}

/** Bounded in-process cache keyed by the exact stat identity the resolution read. */
export const WORKSPACE_RESOLVE_CACHE_LIMIT = 256;

// The project's own worktree directory conventions. A trace may come from an already-deleted historical
// worktree whose `.git` file (and the whole worktree dir) is gone — the path in the journal is all that
// survives. Stripping the fixed suffix that follows `<root>` folds the path back onto its main workspace.
// `<root>/<suffix>` → the workspace is `<root>`.
export const WORKTREE_PATH_PATTERNS: ReadonlyArray<{ suffix: string }> = [
  { suffix: `${sep}.1agents${sep}worktrees` },
  { suffix: `${sep}.1agents${sep}runtime${sep}worktrees` },
  { suffix: `${sep}.agents${sep}worktrees` },
  { suffix: `${sep}.claude${sep}worktrees` },
  { suffix: `${sep}.worktrees` },
];

interface WorkspaceCacheEntry {
  mtimeMs: number;
  size: number;
  workspace: CanonicalWorkspace;
}
const workspaceResolveCache = new Map<string, WorkspaceCacheEntry>();

/** Drop every cached workspace resolution and reset. Used by tests. */
export function resetCanonicalWorkspaceCache(): void {
  workspaceResolveCache.clear();
}

/** `path` with trailing separators removed; the filesystem root `/` stays `/`. */
function stripTrailingSeparators(input: string): string {
  let value = input;
  const isRoot = value === '/' || /^[A-Za-z]:[\\/]?$/.test(value);
  while (!isRoot && value.length > 1 && value.endsWith(sep)) value = value.slice(0, -1);
  return value;
}

/** `basename` of a resolved path, treating both `/` and the OS separator as separators for unix-like roots. */
function workspaceLabelOf(workspacePath: string): string {
  const clean = stripTrailingSeparators(workspacePath);
  const base = clean.split(/[\\/]/).filter(Boolean).pop() ?? clean;
  return base || clean;
}

/** Whether `path` is a regular file (not a symlink, not a directory). */
function isRegularFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch { return false; }
}

/** A directory that exists, is not a symlink, and really is a directory. */
function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch { return false; }
}

/**
 * Resolve a live git worktree's `gitdir` target back to its MAIN workspace.
 *
 * `gitdir` is the target of a `gitdir:`-prefixed `.git` file (a linked worktree). Two shapes exist:
 *
 *   1. The modern split-directory layout: `<gitdir>/commondir` names the shared common directory
 *      (usually `../..`) resolved relative to `gitdir`; that resolves to `<mainRepo>/.git`, whose parent
 *      is the main working tree.
 *   2. The conventional layout: `gitdir` is `<mainRepo>/.git/worktrees/<name>`, so the main workspace is
 *      the ancestor two levels above `.../.git`.
 */
function resolveWorktreeGitdirPath(gitdir: string): string | undefined {
  // Shape 1: `<gitdir>/commondir` → `<mainRepo>/.git`, whose parent is the main workspace.
  if (isRegularFile(join(gitdir, 'commondir'))) {
    try {
      const commondirText = readFileSync(join(gitdir, 'commondir'), 'utf8').trim();
      if (commondirText) {
        const common = stripTrailingSeparators(normalize(join(gitdir, commondirText)));
        // S7: `common` MUST be the `.../.git` directory itself (e.g. `../..` from
        // `<mainRepo>/.git/worktrees/<name>`). Refusing anything that does not end in `.git` stops a
        // malicious `commondir: ../../..` from walking the resolver out onto an arbitrary system path.
        if (basename(common) !== '.git') return undefined;
        // Its parent is the main working tree.
        const main = dirname(common);
        if (isRealDirectory(common) && isRealDirectory(main)) return stripTrailingSeparators(main);
      }
    } catch { /* fall through to the conventional shape */ }
  }
  // Shape 2: `gitdir` = `.../.git/worktrees/<name>`; walk up one `.git` to the main working tree.
  const dotGitIndex = gitdir.lastIndexOf(`${sep}.git`);
  if (dotGitIndex >= 0) {
    const main = gitdir.slice(0, dotGitIndex);
    if (main) return stripTrailingSeparators(main);
  }
  return undefined;
}

/** Apply all five worktree-directory suffixes and return the main workspace when `cwd` sits under one. */
function collapseKnownWorktreePath(input: string): string | undefined {
  for (const { suffix } of WORKTREE_PATH_PATTERNS) {
    const index = input.lastIndexOf(`${suffix}${sep}`);
    if (index < 0) continue;
    const workspacesStart = index + suffix.length + 1;
    const rest = input.slice(workspacesStart);
    // Must be `<name>` or `<name>/<deeper>` — the suffix must be followed by at least a worktree name.
    const nameEnd = rest.indexOf(sep);
    const name = nameEnd < 0 ? rest : rest.slice(0, nameEnd);
    if (!name) continue;
    const root = stripTrailingSeparators(input.slice(0, index));
    if (root) return root;
  }
  return undefined;
}

/**
 * Resolve a session working directory to its canonical (main) workspace.
 *
 * Order of attempts, all fail-open:
 *
 *   1. LIVE git worktree: walk up from `cwd` to the nearest directory containing a `.git` entry; when
 *      that entry is a regular FILE whose contents start with `gitdir:`, dereference it to the main
 *      working tree (via `commondir` or the `.git/worktrees/<name>` convention).
 *   2. DELETED/path-only worktree: strip the five known worktree directory suffixes back to the project
 *      root. Categories [.1agents, .1agents/runtime, .agents, .claude, .worktrees].
 *   3. Otherwise the path IS the workspace: trailing separators removed, `isWorktree: false`.
 *
 * Pure & bounded: no subprocess, no cache of anything but the resolution, keyed by `(path, mtime, size)`
 * so a file being added/removed on disk invalidates itself. Missing/unreadable input yields the path
 * itself, never a throw.
 */
export function resolveCanonicalWorkspace(cwd: string): CanonicalWorkspace {
  const base = typeof cwd === 'string' ? stripTrailingSeparators(cwd) : '';
  if (!base) return { workspacePath: '.', workspaceLabel: '.', isWorktree: false };
  // Realpath a live directory so symlinks and `..` do not make two spellings of one workspace differ;
  // a DELETED historical worktree path has no target, so it is kept verbatim (the suffix rule still
  // applies to it).
  let resolved = base;
  try { resolved = stripTrailingSeparators(realpathSync(base)); } catch { /* keep base */ }
  // Bounded cache keyed by `(resolvedPath, mtimeMs, size)`. A path that no longer exists has no stat:
  // it is computed every time, which is both correct (it may be recreated) and cheap (pattern matching).
  let stat: { mtimeMs: number; size: number } | undefined;
  try {
    const info = lstatSync(resolved);
    if (info.isDirectory()) stat = { mtimeMs: info.mtimeMs, size: info.size };
  } catch { /* not a live directory */ }
  const cacheKey = stat === undefined ? undefined : `${resolved}\u0000${stat.mtimeMs}\u0000${stat.size}`;
  const cached = cacheKey === undefined ? undefined : workspaceResolveCache.get(cacheKey);
  if (cached) return cached.workspace;
  const workspace = resolveUncachedWorkspace(resolved);
  if (cacheKey !== undefined) {
    workspaceResolveCache.set(cacheKey, { mtimeMs: stat!.mtimeMs, size: stat!.size, workspace });
    while (workspaceResolveCache.size > WORKSPACE_RESOLVE_CACHE_LIMIT) {
      const oldest = workspaceResolveCache.keys().next();
      if (oldest.done) break;
      workspaceResolveCache.delete(oldest.value);
    }
  }
  return workspace;
}

function tryRealpath(candidate: string): string {
  try { return stripTrailingSeparators(realpathSync(candidate)); }
  catch { return stripTrailingSeparators(candidate); }
}

function resolveUncachedWorkspace(resolved: string): CanonicalWorkspace {
  // 1) If the directory is LIVE on disk, check live git boundaries first: a `.git` FILE resolves the
  //    worktree to its main repo (`isWorktree: true`), while a `.git` DIRECTORY stops the walk (so a
  //    nested independent repo inside a worktree never escapes to the outer repo).
  if (isRealDirectory(resolved)) {
    const discovered = discoverGitRoot(resolved);
    if (discovered) {
      const canonical = tryRealpath(discovered.workspacePath);
      return { workspacePath: canonical, workspaceLabel: workspaceLabelOf(canonical), isWorktree: discovered.isWorktree };
    }
  }
  // 2) Deleted/historical worktree-directory convention (or live non-git worktree path), stripped back
  //    to the project root. Running this before `discoverGitRoot` for non-existent paths ensures a
  //    deleted `<mainRepo>/.1agents/worktrees/x` is still counted as `isWorktree: true` instead of
  //    walking up into `<mainRepo>/.git` and looking like a plain subdir.
  const stripped = collapseKnownWorktreePath(resolved);
  if (stripped) {
    const canonical = tryRealpath(stripped);
    return { workspacePath: canonical, workspaceLabel: workspaceLabelOf(canonical), isWorktree: true };
  }
  // 3) Fallback git-root walk for non-existent subdirectories of a live repo.
  const discovered = discoverGitRoot(resolved);
  if (discovered) {
    const canonical = tryRealpath(discovered.workspacePath);
    return { workspacePath: canonical, workspaceLabel: workspaceLabelOf(canonical), isWorktree: discovered.isWorktree };
  }
  // 4) The path itself is the workspace.
  return { workspacePath: resolved, workspaceLabel: workspaceLabelOf(resolved), isWorktree: false };
}

/**
 * The first git boundary `directory` (or an ancestor) sits inside, or `undefined` when none.
 *
 * Ascends from `directory`. At each level:
 *  - a `.git` that is a REGULAR FILE pointing at a live linked worktree → the worktree's MAIN workspace,
 *    `isWorktree: true`;
 *  - a `.git` that is a DIRECTORY → this level IS a normal repository root, `isWorktree: false`; the
 *    walk STOPS here so a nested repo never leaks up into (or past) an outer worktree (S6/S10).
 */
function discoverGitRoot(directory: string): { workspacePath: string; isWorktree: boolean } | undefined {
  let cursor = directory;
  for (let depth = 0; depth < 64; depth += 1) {
    const gitEntry = join(cursor, '.git');
    if (isRegularFile(gitEntry)) {
      const target = readGitdirTarget(gitEntry, cursor);
      if (target) {
        const main = resolveWorktreeGitdirPath(target);
        if (main) return { workspacePath: main, isWorktree: true };
      }
    }
    if (isRealDirectory(gitEntry)) {
      // A real `.git` directory ends the search: this is the repo root for `cursor`.
      return { workspacePath: stripTrailingSeparators(cursor), isWorktree: false };
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

/**
 * The `gitdir:` target of a live linked-worktree `.git` file, or `undefined` when it is not one.
 * `gitFile` is `<dir>/.git`; a relative target resolves against `dir`.
 */
function readGitdirTarget(gitFile: string, dir: string): string | undefined {
  let contents = '';
  try { contents = readFileSync(gitFile, 'utf8'); } catch { return undefined; }
  const match = /^\s*gitdir:\s*(.+?)\s*($|\r?\n)/.exec(contents);
  if (!match || !match[1]) return undefined;
  const gitdir = match[1]!.trim();
  // Git writes absolute paths, but a relative target resolves against the `.git` file's directory.
  const target = gitdir.startsWith(sep) ? gitdir : join(dir, gitdir);
  return isRealDirectory(target) ? stripTrailingSeparators(target) : undefined;
}

// -------------------------------------------------------------------------------------------------
// Model
// -------------------------------------------------------------------------------------------------

/**
 * The semantic class of a dispatched sub-task branch, used for coloring the Git-branch tree (PR-T9).
 *
 *   - `dispatch` — an ordinary fan-out task;
 *   - `review` — a reviewer/read-only round that inspects rather than executes;
 *   - `rework` — a re-run of a task that already had a previous attempt (a rework round).
 */
export type TimelineBranchKind = 'dispatch' | 'review' | 'rework';

/** Bounded, privacy-safe failure reason enum for orphan (failed/canceled/rejected) branches (PR-T13). */
export type TimelineFailureReason =
  | 'timeout' | 'cancelled' | 'rejected' | 'auth' | 'quota' | 'permission' | 'rate_limit' | 'budget' | 'unknown';

/** Authoritative 1ACP gate mechanism kinds observed for a job (PR-T13). */
export type TimelineGateKind = 'review' | 'acceptance' | 'approval' | 'workflow';

/** Aggregated gate outcome for a job (PR-T13). `none` marks tasks without any recorded gate. */
export type TimelineGateStatus = 'passed' | 'rejected' | 'pending' | 'none';

/** Read-only gate summary derived strictly from 1ACP ledger & telemetry facts (never transcript text). */
export interface SessionTimelineGate {
  status: TimelineGateStatus;
  kinds: TimelineGateKind[];
  /** Number of independent `review_of` CR rounds targeting this job, when > 0. */
  reviewRounds?: number;
  /** Total attempt count for this job when > 1 (indicates rework/retry rounds). */
  attempts?: number;
}

/**
 * The A2A job a turn dispatched, as the timeline anchors it.
 *
 * Identifiers, a caller-supplied title and a status ONLY: this is the ledger's own vocabulary, not the
 * journal's. A title is caller-controlled text and must be rendered as text, never as markup.
 *
 * PR-T9 adds the vertical-branch-tree metadata. `childSessionId` is the session the sub-task ran in
 * (used to drill down by swapping it to be the new trunk), `returnTurn` is the TRUNK turn the sub-task's
 * receipt was anchored to (computed from `completedAt`), `durationMs` the sub-task's measured runtime,
 * and `branchKind` the branch's semantic class.
 */
export interface SessionTimelineJob {
  jobId: string;
  traceId: string;
  title?: string;
  executionStatus: string;
  createdAt?: string;
  /** The sub-task session the job ran in; clicking a branch drills down (swaps the reference frame). */
  childSessionId?: string;
  /** The trunk turn this sub-task's receipt was anchored to — `>=` the turn that dispatched it. */
  returnTurn?: number;
  /** Measured sub-task runtime in ms. */
  durationMs?: number;
  /** Branch semantic class, used for coloring. */
  branchKind?: TimelineBranchKind;
  /** PR-T13: bounded failure reason enum for failed/canceled/rejected orphan branches. */
  failureReason?: TimelineFailureReason;
  /** PR-T13: authoritative 1ACP gate summary (independent CR, acceptance, approval, workflow). */
  gate?: SessionTimelineGate;
}

/**
 * A cross-session message exchanged with another session that a timeline slot anchors (PR-T9).
 *
 * Only identifiers and bounded metadata, plus the peer's display title (caller-controlled text). NO
 * message content is ever read or returned — the DSH journal's tool arguments / tool results never
 * leave the recognizer, exactly like every other timeline field.
 */
export interface SessionTimelineMessage {
  messageId: string;
  /** `out` = this trunk session sent it to `peerSessionId`; `in` = we received it from the peer. */
  direction: 'out' | 'in';
  peerSessionId: string;
  peerSessionTitle?: string;
  sentAt?: string;
  latencyMs?: number;
  /** The trunk turn this message was anchored to. */
  turn?: number;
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
  /**
   * Number of tool calls recorded in the turn (provider-specific via `@1agents/session-reader`:
   * `tool/call` records for DSH journals; tool-call blocks for Claude/Codex hosts).
   */
  toolCalls: number;
  /** How many `todo/write` items were listed inside the turn's window (legacy cumulative count). */
  todoUpdates: number;
  /** Distinct todo items newly introduced by `todo/write` events in this turn. */
  todoCreated: number;
  /** Status transitions on existing open todos (e.g. `pending` → `in_progress`) in this turn. */
  todoUpdated: number;
  /** Todos entering a closed status (`completed`/`done`/`cancelled`) or removed while open in this turn. */
  todoClosed: number;
  /** Prompt-side tokens: `inputTokens + cacheReadTokens + cacheWriteTokens`, summed over steps. */
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** The A2A jobs this turn dispatched, in creation order. */
  dispatchedJobs: SessionTimelineJob[];
  /** PR-T9: the completed sub-tasks whose receipt anchored to THIS turn (a merge back to the trunk). */
  returnedJobs?: SessionTimelineJob[];
  /** PR-T9: the cross-session messages this trunk turn anchored. */
  crossSessionMessages?: SessionTimelineMessage[];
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
  totalTodoCreated: number;
  totalTodoUpdated: number;
  totalTodoClosed: number;
  /** Sum of the measured turn durations; absent when no turn has both anchors. */
  totalDurationMs?: number;
  /** `inputTokens + outputTokens` of the whole session. */
  totalTokens: number;
}

export interface SessionTimeline {
  sessionId: string;
  available: boolean;
  /** Why the timeline is unavailable, or which reader/host served it. Never contains file CONTENT. */
  reason?: string;
  turns: SessionTimelineTurn[];
  /** Jobs whose time window matched no turn (e.g. dispatched before the journal starts). */
  unmatchedJobs: SessionTimelineJob[];
  summary: SessionTimelineSummary;
  /** PR-T9: a human display title for this session, so drill-down headers never show a bare id. */
  sessionTitle?: string;
  /** PR-T9: the display label of the canonical workspace this session ran in. */
  workspaceLabel?: string;
  /** PR-T10: which host's log this timeline was read from (`dsh`, `claude`, `codex`, ...). */
  provider?: string;
}

/** The empty answer every failure path returns: same shape, `available: false`, no throw. */
export function emptySessionTimeline(sessionId: string, reason: string): SessionTimeline {
  return { sessionId, available: false, reason, turns: [], unmatchedJobs: [],
    summary: { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0, totalToolCalls: 0,
      totalTodoUpdates: 0, totalTodoCreated: 0, totalTodoUpdated: 0, totalTodoClosed: 0, totalTokens: 0 } };
}

// -------------------------------------------------------------------------------------------------
// Session directory default
// -------------------------------------------------------------------------------------------------

/**
 * `join(DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')`, the DSH hot-store layout.
 *
 * PR-T10: this is now only the value a caller may EXPLICITLY inject (gateway config, a test fixture). It
 * must NOT be passed to the reader on the normal path: `@1agents/session-reader` searches every host
 * (DSH hot store, DSH cold archive, Claude Code, Codex, Antigravity, Grok) when `sessionsDirectory` is
 * omitted, and an explicit directory narrows that search to a single DSH root.
 */
export function defaultSessionsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME?.trim();
  return join(home && home.length > 0 ? home : join(homedir(), '.dsh'), 'sessions');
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
  /** The sub-task session the job ran in (for branch drill-down). */
  childSessionId?: string;
  /** When the sub-task's receipt reached the trunk (or its terminal time). Used to anchor `returnTurn`. */
  completedAt?: string;
  /** Measured sub-task runtime in ms. */
  durationMs?: number;
  /** Branch semantic class, used for coloring. */
  branchKind?: TimelineBranchKind;
  /** PR-T13: bounded failure reason enum for failed/canceled/rejected orphan branches. */
  failureReason?: TimelineFailureReason;
  /** PR-T13: authoritative 1ACP gate summary derived from 1ACP ledger & telemetry. */
  gate?: SessionTimelineGate;
  /**
   * PR-T11: when `completedAt` is a queued delivery/terminal timestamp (no explicit `noticeAckedAt`),
   * an async A2A notice that arrives while `forkTurn` is still running cannot be read mid-turn — it
   * is dequeued by the next turn (`N+1`). When true and `returnTurn === forkTurn`, advance to the
   * immediately following recorded turn if one exists.
   */
  deferSameTurnReturn?: boolean;
}

/**
 * A cross-session message the gateway observed, still to be anchored to a trunk turn by `sentAt`.
 *
 * Only identifiers and bounded metadata; never message content.
 */
export interface TimelineMessageInput {
  messageId: string;
  direction: 'out' | 'in';
  peerSessionId: string;
  peerSessionTitle?: string;
  sentAt?: string;
  latencyMs?: number;
  turn?: number;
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
 * The trunk turn a sub-task receipt (at `completedMs`) anchors to.
 *
 * The WINDOW rule is shared with dispatch (an overlap resolves to the LAST matching turn), but the GAP
 * rule is deliberately the OPPOSITE of dispatch, because a fork and a merge are opposite events:
 *
 *   1. inside a turn's own `[startedAt, endedAt]` window → that turn; an OVERLAP is attributed to the
 *      LAST matching turn, exactly like {@link mergeSessionTimelineWithJobs} does for dispatches;
 *   2. in a gap between two turns → the immediately FOLLOWING turn. A DISPATCH in a gap belongs to the
 *      preceding turn (the coordinator was still acting on it), but a RECEIPT in a gap is news the trunk
 *      has not read yet, so it is handled by the next turn that starts — anchored FORWARD, never back;
 *   3. after every turn has started → the trunk's last recorded turn (reaching this point implies
 *      `completedMs >=` every `startedAt`, so there is nothing left to test).
 */
function anchorReturnTurn(completedMs: number, anchored: readonly SessionTimelineTurn[]): number | undefined {
  if (anchored.length === 0) return undefined;
  let owner: number | undefined;
  for (const turn of anchored) {
    const started = anchorOf(turn)!;
    const ended = endOf(turn);
    if (completedMs >= started && (ended === undefined || completedMs <= ended)) owner = turn.turn;
  }
  if (owner !== undefined) return owner;
  const next = anchored.find(turn => anchorOf(turn)! > completedMs);
  if (next) return next.turn;
  return anchored[anchored.length - 1]!.turn;
}

/**
 * Attach the A2A jobs a session dispatched to the turn that was running at the time.
 *
 * The rule, in order (deterministic, no clock):
 *
 *   1. The job's `createdAt` falls inside `[turn.startedAt, turn.endedAt]` → that turn.
 *   2. Otherwise it falls in the gap BEFORE a turn → the PRECEDING turn (the one that was still the
 *      last thing the coordinator did). A dispatch that lands between two turns is still a consequence
 *      of the earlier one, so it is anchored BACK to it rather than dropped — the opposite direction
 *      from a receipt, which anchors forward (see {@link anchorReturnTurn}).
 *   3. It is before the first turn, after the last one, or has no usable timestamp → `unmatchedJobs`.
 *
 * PR-T9 additionally anchors each sub-task's RETURN: when a job carries a `completedAt`, that time is
 * anchored to the trunk turn whose `[startedAt, endedAt]` window contains it, to the turn immediately
 * following a gap (a receipt that arrives between turns is handled by the next turn), or to the last
 * turn when it is the trunk's latest activity. The resulting `returnTurn` is never allowed to be
 * earlier than the turn that dispatched the job. Every job whose `returnTurn === turn` is attached to
 * that turn's `returnedJobs` (so one trunk turn can merge back many parallel sub-tasks at once), and
 * cross-session messages handed in via `messages` are anchored to their `sentAt` turn's
 * `crossSessionMessages`.
 */
export function mergeSessionTimelineWithJobs(
  turns: readonly SessionTimelineTurn[],
  jobs: readonly TimelineJobInput[],
  messages?: readonly TimelineMessageInput[],
): { turns: SessionTimelineTurn[]; unmatchedJobs: SessionTimelineJob[]; summary: SessionTimelineSummary } {
  // Copy so the pure function never mutates its input; keep the caller's turn order stable by number.
  const ordered = [...turns].sort((a, b) => a.turn - b.turn)
    .map(turn => ({ ...turn, dispatchedJobs: [] as SessionTimelineJob[], returnedJobs: [] as SessionTimelineJob[],
      crossSessionMessages: [] as SessionTimelineMessage[] }));
  const unmatchedJobs: SessionTimelineJob[] = [];
  const anchored = ordered.filter(turn => anchorOf(turn) !== undefined);
  const project = (job: TimelineJobInput): SessionTimelineJob => ({
    jobId: job.jobId,
    traceId: job.traceId ?? job.jobId,
    ...(job.title ? { title: job.title } : {}),
    executionStatus: job.executionStatus,
    ...(job.createdAt ? { createdAt: job.createdAt } : {}),
    ...(job.childSessionId ? { childSessionId: job.childSessionId } : {}),
    ...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
    ...(job.branchKind ? { branchKind: job.branchKind } : {}),
    ...(job.failureReason ? { failureReason: job.failureReason } : {}),
    ...(job.gate ? {
      gate: {
        status: job.gate.status,
        kinds: [...job.gate.kinds],
        ...(job.gate.reviewRounds !== undefined ? { reviewRounds: job.gate.reviewRounds } : {}),
        ...(job.gate.attempts !== undefined ? { attempts: job.gate.attempts } : {}),
      },
    } : {}),
  });
  // Jobs are attached in creation order so a turn's dispatch list reads chronologically.
  const orderedJobs = [...jobs].sort((a, b) => {
    const left = jobCreatedMs(a), right = jobCreatedMs(b);
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
    if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1;
    return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
  });
  const forkTurnOf = new Map<string, number>();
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
    if (owner) {
      owner.dispatchedJobs.push(entry);
      forkTurnOf.set(job.jobId, owner.turn);
    }
    else unmatchedJobs.push(entry);
  }
  // ---- PR-T9: anchor each sub-task's RETURN to a trunk turn (may be the same as its forest turn). ----
  for (const job of orderedJobs) {
    if (job.completedAt === undefined) continue;
    const completed = Date.parse(job.completedAt);
    if (!Number.isFinite(completed)) continue;
    // Resolve the entry that was anchored (or unanchored) above; only jobs that dispatched matter.
    const forkTurn = forkTurnOf.get(job.jobId);
    if (forkTurn === undefined) continue;
    let returnTurn = anchorReturnTurn(completed, anchored);
    // A receipt may not land before its own dispatch.
    if (returnTurn === undefined || returnTurn < forkTurn) returnTurn = forkTurn;
    // PR-T11: an async A2A completion notice delivered while `forkTurn` is still running is queued
    // in the host inbox and cannot be consumed mid-turn. When `completedAt` came from delivery/
    // terminal time rather than an explicit ack (`deferSameTurnReturn`), advance to `N+1` if a
    // following turn exists; otherwise stay on `forkTurn` (never invent a non-existent turn).
    if (job.deferSameTurnReturn && returnTurn === forkTurn) {
      const nextTurn = ordered.find(turn => turn.turn > forkTurn);
      if (nextTurn) returnTurn = nextTurn.turn;
    }
    // Find the entry to stamp it onto.
    const stamped = ordered.flatMap(turn => turn.dispatchedJobs).find(item => item.jobId === job.jobId)
      ?? unmatchedJobs.find(item => item.jobId === job.jobId);
    if (!stamped) continue;
    stamped.returnTurn = returnTurn;
    const owner = ordered.find(turn => turn.turn === returnTurn);
    if (owner) owner.returnedJobs.push(stamped);
  }
  // ---- PR-T9: anchor cross-session messages to the turn that was running when they were sent. ----
  for (const input of messages ?? []) {
    if (!input.messageId) continue;
    const message: SessionTimelineMessage = {
      messageId: input.messageId, direction: input.direction, peerSessionId: input.peerSessionId,
      ...(input.peerSessionTitle ? { peerSessionTitle: input.peerSessionTitle } : {}),
      ...(input.sentAt ? { sentAt: input.sentAt } : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    };
    let ownerTurn: number | undefined = input.turn;
    const sent = input.sentAt === undefined ? Number.NaN : Date.parse(input.sentAt);
    if (ownerTurn === undefined && Number.isFinite(sent) && anchored.length > 0) {
      ownerTurn = anchorReturnTurn(sent, anchored);
    }
    if (ownerTurn === undefined) {
      // No anchorable turn — keep the message attached to the message itself only if a turn hint exists;
      // otherwise drop it silently (mirrors unmatched dispatch handling but does not fail the request).
      continue;
    }
    const owner = ordered.find(turn => turn.turn === ownerTurn);
    if (!owner) continue;
    message.turn = ownerTurn;
    owner.crossSessionMessages.push(message);
  }
  // Summarise from the MERGED turns, so "A2A turns" counts real anchors, not optimistic guesses.
  let a2aTurns = 0, localOnlyTurns = 0, totalSteps = 0, totalToolCalls = 0, totalTodoUpdates = 0;
  let totalTodoCreated = 0, totalTodoUpdated = 0, totalTodoClosed = 0;
  let durationSum = 0, durationMeasured = false, totalTokens = 0;
  for (const turn of ordered) {
    if (turn.dispatchedJobs.length > 0) a2aTurns += 1; else localOnlyTurns += 1;
    totalSteps += turn.steps;
    totalToolCalls += turn.toolCalls;
    totalTodoUpdates += turn.todoUpdates;
    totalTodoCreated += turn.todoCreated ?? 0;
    totalTodoUpdated += turn.todoUpdated ?? 0;
    totalTodoClosed += turn.todoClosed ?? 0;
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
      totalTodoCreated,
      totalTodoUpdated,
      totalTodoClosed,
      ...(durationMeasured ? { totalDurationMs: durationSum } : {}),
      totalTokens,
    },
  };
}


// -------------------------------------------------------------------------------------------------
// The entry points the gateway calls — thin async delegates onto `@1agents/session-reader`
// -------------------------------------------------------------------------------------------------

/** The zero-content facts a session's own log carries about itself. `cwd` is the ledger's join key. */
export interface DshSessionMetadata {
  /** The coordinator's working directory (the first record that carries one), canonicalized. */
  cwd?: string;
  /** The latest explicit session title, scrubbed and truncated by the reader. */
  title?: string;
}

/** A metadata answer plus the pure-fs workspace facts the reader resolved from `cwd`. */
export type SessionTimelineMetadata = DshSessionMetadata & Pick<SessionMetadataResult,
  'workspacePath' | 'workspaceLabel' | 'isWorktree'> & { provider?: string };

/**
 * Read the ONLY two structured facts worth reading from a session log: `cwd` and the latest explicit
 * title — plus the pure-fs workspace the reader folds `cwd` onto (PR-T10).
 *
 * Delegates to `@1agents/session-reader`, which owns log location, symlink rejection, bounded multi-frame
 * zstd handling and its own true-LRU metadata cache. `sessionsDirectory` is forwarded ONLY when the caller
 * explicitly supplied one, so the default path keeps the reader's all-host search.
 *
 * A missing/invalid session or any read failure returns `{}` (fail-open), never an exception.
 */
export async function readSessionMetadata(
  sessionId: string,
  options: { sessionsDirectory?: string; provider?: string; maxBytes?: number } = {},
): Promise<SessionTimelineMetadata> {
  if (!isValidSessionId(sessionId)) return {};
  try {
    const result = await readerReadSessionMetadata(sessionId, {
      ...(options.sessionsDirectory ? { sessionsDirectory: options.sessionsDirectory } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
    return {
      ...(result.cwd ? { cwd: result.cwd } : {}),
      ...(result.title ? { title: result.title } : {}),
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.workspacePath ? { workspacePath: result.workspacePath } : {}),
      ...(result.workspaceLabel ? { workspaceLabel: result.workspaceLabel } : {}),
      ...(result.isWorktree !== undefined ? { isWorktree: result.isWorktree } : {}),
    };
  } catch { return {}; }
}

/**
 * Backwards-compatible alias of {@link readSessionMetadata} (PR-T5..T9 callers, and the gateway's
 * enrichment path, name it this way).
 */
export const readDshSessionMetadata = readSessionMetadata;

/**
 * Whether the metadata for `sessionId` is ALREADY in the reader's bounded cache — an O(1) in-memory probe
 * that never touches disk or spawns a subprocess.
 *
 * Used by the gateway's cold-read budget: a hot list/spectrum request wants to skip fresh decompression
 * once a per-request budget of cold reads is spent, while still serving sessions that are already warm.
 */
export function sessionMetadataIsCached(sessionId: string, sessionsDirectory?: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  return readerIsSessionMetadataCached(sessionId, sessionsDirectory ? { sessionsDirectory } : undefined);
}

/**
 * Drop every cached turn parse and metadata entry (the reader's single cache reset), plus 1ACP's own
 * canonical-workspace fold cache. Used by tests and long-lived admin flows.
 */
export function resetSessionTimelineCache(): void {
  readerResetTelemetryCache();
  resetCanonicalWorkspaceCache();
}

/** Alias of {@link resetSessionTimelineCache}: metadata and turns share one reader cache now. */
export function resetSessionMetadataCache(): void {
  readerResetTelemetryCache();
}

/**
 * Build the timeline of one coordinator session: read the per-turn structural metrics, then anchor the
 * ledger's A2A jobs and cross-session messages. NEVER throws — every failure is `available: false`.
 *
 * The reader resolves WHICH host's log this session lives in. `sessionsDirectory` is forwarded only when
 * the caller explicitly supplied one (gateway config or a test fixture); omitting it lets the reader
 * search DSH's hot store and cold archive, then Claude Code, Codex, Antigravity and Grok. `provider`
 * pins one of those hosts instead.
 */
export async function buildSessionTimeline(input: {
  sessionId: string;
  jobs?: readonly TimelineJobInput[];
  sessionsDirectory?: string;
  /** PR-T10: pin the host (`dsh`, `claude`, `codex`, `antigravity`, `grok`) instead of searching all. */
  provider?: string;
  maxBytes?: number;
  maxTurns?: number;
  /** PR-T9: cross-session messages to anchor onto the timeline turns. */
  messages?: readonly TimelineMessageInput[];
}): Promise<SessionTimeline> {
  const { sessionId } = input;
  // The id is a path segment: validate it before anything is handed to the reader (which would refuse it
  // anyway, but 1ACP's boundary must not depend on another package's validation staying strict).
  if (!isValidSessionId(sessionId)) return emptySessionTimeline(sessionId, 'invalid_session_id');
  let result;
  try {
    result = await readerReadSessionTurns(sessionId, {
      ...(input.sessionsDirectory ? { sessionsDirectory: input.sessionsDirectory } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.maxTurns !== undefined ? { maxTurns: input.maxTurns } : {}),
      metadataOnly: true,
    });
  } catch {
    // A reader that throws is a reader bug, not a request failure: answer "unavailable" and move on.
    return emptySessionTimeline(sessionId, 'session_unreadable');
  }
  if (!result.available) {
    const empty = emptySessionTimeline(sessionId, result.reason ?? 'session_not_found');
    // The host that WAS identified (if any) is useful diagnostics even on the failure path.
    return result.provider === undefined ? empty : { ...empty, provider: result.provider };
  }
  // Map the reader's per-turn metrics onto 1ACP's turn model. The reader is structurally incapable of
  // returning prompt/assistant text, tool arguments or results, so this projection cannot carry any.
  const turns: SessionTimelineTurn[] = result.turns.map((turn: SessionTurnMetrics) => ({
    turn: turn.turn,
    ...(turn.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
    ...(turn.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
    ...(turn.durationMs === undefined ? {} : { durationMs: turn.durationMs }),
    ...(turn.reason === undefined ? {} : { reason: turn.reason }),
    steps: turn.steps,
    toolCalls: turn.toolCalls,
    todoUpdates: turn.todoUpdates ?? 0,
    todoCreated: turn.todoCreated,
    todoUpdated: turn.todoUpdated,
    todoClosed: turn.todoClosed,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    cachedTokens: turn.cachedTokens,
    // Ledger facts are 1ACP's: they are attached by the merge below, never by the reader.
    dispatchedJobs: [],
    returnedJobs: [],
    crossSessionMessages: [],
  }));
  const merged = mergeSessionTimelineWithJobs(turns, input.jobs ?? [], input.messages);
  return {
    sessionId,
    available: true,
    ...(result.provider ? { provider: result.provider } : {}),
    reason: result.provider ? `session-reader: ${result.provider}` : 'session-reader',
    ...(result.sessionTitle ? { sessionTitle: result.sessionTitle } : {}),
    ...merged,
  };
}
