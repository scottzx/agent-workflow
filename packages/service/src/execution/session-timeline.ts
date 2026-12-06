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
import { basename, dirname, join, normalize, sep } from 'node:path';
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
  /** How many `tool_use` / `tool-call` blocks the turn's assistant messages contained. */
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
  /** Why the timeline is unavailable, or which file was read. Never contains file CONTENT. */
  reason?: string;
  turns: SessionTimelineTurn[];
  /** Jobs whose time window matched no turn (e.g. dispatched before the journal starts). */
  unmatchedJobs: SessionTimelineJob[];
  summary: SessionTimelineSummary;
  /** PR-T9: a human display title for this session, so drill-down headers never show a bare id. */
  sessionTitle?: string;
  /** PR-T9: the display label of the canonical workspace this session ran in. */
  workspaceLabel?: string;
}

/** The empty answer every failure path returns: same shape, `available: false`, no throw. */
export function emptySessionTimeline(sessionId: string, reason: string): SessionTimeline {
  return { sessionId, available: false, reason, turns: [], unmatchedJobs: [],
    summary: { totalTurns: 0, a2aTurns: 0, localOnlyTurns: 0, totalSteps: 0, totalToolCalls: 0,
      totalTodoUpdates: 0, totalTodoCreated: 0, totalTodoUpdated: 0, totalTodoClosed: 0, totalTokens: 0 } };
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
/**
 * How long one sessions-root directory scan stays fresh. The Workbench list / spectrum route projects
 * MANY traces in a single request, and each trace's metadata lookup would otherwise re-run `readdirSync`
 * + `lstat` over the whole sessions root. A short TTL lets those cold reads share one scan.
 */
const SESSION_JOURNALS_INDEX_TTL_MS = 5_000;

interface JournalsIndexEntry {
  at: number;
  mtimeMs: number;
  size: number;
  /** Real workspace directories directly under `root` at scan time. */
  workspaceDirs: string[];
  /** `sessionId → journal file paths, newest version first`. */
  bySession: Map<string, string[]>;
}
/**
 * `resolved-sessions-root → { scanned directory index }`. Single-flight for one request: the first
 * metadata read of a root builds the index and later sessions reuse it until the TTL or the root's own
 * stat changes. A positive hit is O(1) with zero syscalls; a miss checks only the known workspace dirs
 * directly for `<ws>/<sessionId>` (no `readdirSync`), so a newly written journal inside an existing
 * workspace is still seen immediately without rescanning the tree.
 */
const journalsIndexCache = new Map<string, JournalsIndexEntry>();

/** Drop the cached sessions-root index. Used by tests and reset flows. */
export function resetJournalsIndexCache(): void {
  journalsIndexCache.clear();
}

/**
 * Enumerate every workspace/session under a sessions root and build `sessionId → newest-first journals`.
 *
 * DSH writes `<root>/<encoded-workspace>/<sessionId>/session.<v>.jsonl[.zstd]`, so the workspace
 * directory is not known in advance. Bounded by `limit` sessions to keep a pathological root from
 * making one request unbounded.
 */
function buildJournalsIndex(root: string, limit = 5_000): { workspaceDirs: string[]; bySession: Map<string, string[]> } {
  const workspaceDirs: string[] = [];
  const bySession = new Map<string, string[]>();
  let workspaces: string[];
  try { workspaces = requireDirectoryEntries(root); }
  catch { return { workspaceDirs, bySession }; }
  for (const workspace of workspaces) {
    const workspaceDirectory = join(root, workspace);
    if (!isRealDirectory(workspaceDirectory)) continue;
    workspaceDirs.push(workspaceDirectory);
    if (bySession.size >= limit) continue;
    // A workspace directory's subdirectories ARE the sessions (each `sessionId` is one directory).
    let sessionEntries: string[];
    try { sessionEntries = requireDirectoryEntries(workspaceDirectory); }
    catch { continue; }
    for (const sessionId of sessionEntries) {
      if (bySession.size >= limit) break;
      if (!isValidSessionId(sessionId)) continue;
      const journals = scanSessionJournals(root, workspaceDirectory, sessionId);
      if (journals.length === 0) continue;
      bySession.set(sessionId, journals);
    }
  }
  return { workspaceDirs, bySession };
}

/**
 * The newest-first journal list for one session under `workspaceDirectory`, or `[]` when none.
 * `workspaceDirectory` is `<root>/<encoded-workspace>`; the caller guarantees `root` is realpathed.
 */
function scanSessionJournals(root: string, workspaceDirectory: string, sessionId: string): string[] {
  const directory = join(workspaceDirectory, sessionId);
  if (!isRealDirectory(directory)) return [];
  // Resolve the session directory and refuse anything that escaped the root through a link.
  let resolved: string;
  try { resolved = realpathSync(directory); }
  catch { return []; }
  if (!staysUnder(root, resolved)) return [];
  let entries: string[];
  try { entries = requireFileEntries(resolved); }
  catch { return []; }
  const found: Array<{ file: string; version: number; compressed: boolean }> = [];
  for (const entry of entries) {
    const match = JOURNAL_FILE.exec(entry);
    if (!match) continue;
    const file = join(resolved, entry);
    // A journal is a regular FILE, never a symlink to somewhere else.
    if (!isRealFile(file)) continue;
    found.push({ file, version: match[1] === undefined ? 0 : Number(match[1]),
      compressed: match[2] !== undefined });
  }
  // Newest schema version first; within one version an uncompressed journal wins over the compressed
  // one, and the name breaks any remaining tie deterministically.
  found.sort((a, b) => b.version - a.version || Number(a.compressed) - Number(b.compressed) || a.file.localeCompare(b.file));
  return found.map(item => item.file);
}

/**
 * Every journal file for one session, newest schema version first.
 *
 * The scan is cached per sessions-root for a short TTL (see {@link SESSION_JOURNALS_INDEX_TTL_MS}), so a
 * list/spectrum request that resolves metadata for many sessions does not re-read the whole directory
 * tree on every call. The cache is keyed by the root's resolved path AND its stat, so an append or
 * rewrite on the root invalidates itself; a per-session metadata cache on top handles file-content
 * changes. Fail-open, exactly as before.
 */
export function locateSessionJournals(sessionsDirectory: string, sessionId: string): string[] {
  if (!isValidSessionId(sessionId)) return [];
  let root: string;
  let rootStat;
  try { root = realpathSync(sessionsDirectory); }
  catch { return []; }
  try { rootStat = statSync(root); }
  catch { return []; }
  const now = Date.now();
  const memo = journalsIndexCache.get(root);
  if (memo && now - memo.at < SESSION_JOURNALS_INDEX_TTL_MS
    && memo.mtimeMs === rootStat.mtimeMs && memo.size === rootStat.size) {
    const hit = memo.bySession.get(sessionId);
    if (hit && hit.length > 0) return hit;
    for (const workspaceDirectory of memo.workspaceDirs) {
      const found = scanSessionJournals(root, workspaceDirectory, sessionId);
      if (found.length > 0) {
        memo.bySession.set(sessionId, found);
        return found;
      }
    }
    return [];
  }
  // Cold build: cache the whole index so the remaining sessions in this request are served from memory.
  const built = buildJournalsIndex(root);
  journalsIndexCache.set(root, {
    at: now, mtimeMs: rootStat.mtimeMs, size: rootStat.size,
    workspaceDirs: built.workspaceDirs, bySession: built.bySession,
  });
  return built.bySession.get(sessionId) ?? [];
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

/**
 * Deep-enough clone for the timeline model: every turn and every anchored job/message is a fresh object.
 *
 * The turn cache hands out copies so a caller can never mutate the cached entry through a nested array.
 * PR-T9 added two more per-turn arrays (`returnedJobs`, `crossSessionMessages`), so they are cloned too —
 * `returnedJobs` holds the SAME job objects the merge stamped `returnTurn` onto, and a shared reference
 * would let one request's mutation leak into the next cache read.
 */
function cloneTurns(turns: readonly SessionTimelineTurn[]): SessionTimelineTurn[] {
  return turns.map(turn => ({
    ...turn,
    dispatchedJobs: turn.dispatchedJobs.map(job => ({ ...job })),
    returnedJobs: (turn.returnedJobs ?? []).map(job => ({ ...job })),
    crossSessionMessages: (turn.crossSessionMessages ?? []).map(message => ({ ...message })),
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
  journalsIndexCache.clear();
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
const CLOSED_TODO_STATUSES = new Set(['completed', 'done', 'cancelled', 'canceled']);

function isClosedTodoStatus(status: string): boolean {
  return CLOSED_TODO_STATUSES.has(status);
}

/**
 * Diff one `todo/write` full-list snapshot against the previous in-memory snapshot for this parse pass.
 *
 * Privacy contract: `content` is used ONLY as an ephemeral in-memory map key within `parseSessionJournal`
 * to identify unchanged items when DSH omits an `id` field; no todo prose is ever stored, logged, or
 * returned — only the three integer deltas (`created`, `updated`, `closed`).
 */
function diffTodoSnapshot(
  prev: Map<string, string>,
  todos: readonly unknown[],
): { created: number; updated: number; closed: number; next: Map<string, string> } {
  const next = new Map<string, string>();
  const seenBaseKeys = new Map<string, number>();
  let created = 0, updated = 0, closed = 0;

  for (let i = 0; i < todos.length; i += 1) {
    const item = todos[i];
    if (!isRecord(item)) continue;
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const rawContent = typeof item.content === 'string' ? item.content.trim() : '';
    const baseKey = rawId ? `id:${rawId}` : rawContent ? `c:${rawContent}` : `idx:${i}`;
    const occ = seenBaseKeys.get(baseKey) ?? 0;
    seenBaseKeys.set(baseKey, occ + 1);
    const key = occ === 0 ? baseKey : `${baseKey}#${occ}`;
    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : 'pending';
    const status = rawStatus || 'pending';
    next.set(key, status);

    if (!prev.has(key)) {
      created += 1;
      if (isClosedTodoStatus(status)) closed += 1;
    } else {
      const oldStatus = prev.get(key)!;
      if (oldStatus !== status) {
        if (isClosedTodoStatus(status) && !isClosedTodoStatus(oldStatus)) closed += 1;
        else updated += 1;
      }
    }
  }

  for (const [key, oldStatus] of prev) {
    if (!next.has(key) && !isClosedTodoStatus(oldStatus)) {
      closed += 1;
    }
  }

  return { created, updated, closed, next };
}

export function parseSessionJournal(text: string): SessionTimelineTurn[] {
  const byTurn = new Map<number, SessionTimelineTurn>();
  /** The turn currently open, for records that carry no explicit turn number (`todo/write`). */
  let openTurn: number | undefined;
  /** Ephemeral in-memory todo snapshot (`key → status`) discarded before returning. */
  let todoState = new Map<string, string>();
  const turnOf = (turn: number): SessionTimelineTurn => {
    let entry = byTurn.get(turn);
    if (!entry) {
      entry = { turn, steps: 0, toolCalls: 0, todoUpdates: 0, todoCreated: 0, todoUpdated: 0, todoClosed: 0,
        inputTokens: 0, outputTokens: 0, cachedTokens: 0, dispatchedJobs: [], returnedJobs: [], crossSessionMessages: [] };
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
        const todos = Array.isArray(data.todos) ? data.todos : [];
        const entry = turnOf(turn);
        // Legacy cumulative item count preserved alongside exact lifecycle diffs; no prose leaves this loop.
        entry.todoUpdates += todos.length;
        const diff = diffTodoSnapshot(todoState, todos);
        todoState = diff.next;
        entry.todoCreated += diff.created;
        entry.todoUpdated += diff.updated;
        entry.todoClosed += diff.closed;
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
  /** The sub-task session the job ran in (for branch drill-down). */
  childSessionId?: string;
  /** When the sub-task's receipt reached the trunk (or its terminal time). Used to anchor `returnTurn`. */
  completedAt?: string;
  /** Measured sub-task runtime in ms. */
  durationMs?: number;
  /** Branch semantic class, used for coloring. */
  branchKind?: TimelineBranchKind;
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
 * The trunk turn a sub-task receipt (at `completedMs`) anchors to — mirrors the DISPATCH anchoring rules
 * above so both directions of one branch read the same way:
 *
 *   1. inside a turn's own `[startedAt, endedAt]` window → that turn; an OVERLAP is attributed to the
 *      LAST matching turn, exactly like {@link mergeSessionTimelineWithJobs} does for dispatches;
 *   2. in a gap between turns → the immediately FOLLOWING turn (a receipt that arrives after a turn
 *      ended is handled by the next turn, so it is anchored forward, not back);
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
 *      of the earlier one, so it is anchored forward, not dropped.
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
  /** PR-T9: cross-session messages to anchor onto the timeline turns. */
  messages?: readonly TimelineMessageInput[];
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
    const merged = mergeSessionTimelineWithJobs(turns, input.jobs ?? [], input.messages);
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

// -------------------------------------------------------------------------------------------------
// DSH read-only session metadata (PR-T7)
//
// The trace list and the workspace filter need two facts the ledger does not carry: the working
// directory the coordinator ran in (to group worktrees under their main workspace) and a human title
// (so the list is not a wall of bare `session-<uuid>` ids). Both live in the DSH session journal.
//
// This function reads ONLY those two structured facts and NOTHING else, with the same hard privacy
// contract as {@link parseSessionJournal}: the journal is a full transcript, so this parser matches
// `type === 'session'` (for `cwd`) and `type === 'session/title'` (for `data.title`), and blindly skips
// every other record — `user/message`, `assistant/message`, tool arguments and tool results never leave
// the recognizer. The title is the value of the LAST `session/title` record, and it is scrubbed of
// control characters, trimmed and truncated before it is returned.
//
// Fail-open: a missing, unreadable, oversized or corrupt journal yields `{}`, never a throw, exactly
// like the timeline builder.
// -------------------------------------------------------------------------------------------------

/** How long the scrubbed session title may be, in code points. */
export const DSH_SESSION_METADATA_MAX_TITLE = 160;
/** How many parsed-metadata answers one process remembers. Independent of the turn cache. */
export const DSH_SESSION_METADATA_CACHE_LIMIT = 256;
/**
 * Independent, SMALLER single-file byte cap for a metadata read. Reading `cwd`/`title` only needs the
 * head of a huge journal, and the metadata path runs inside a hot list/spectrum request — so it must
 * never decompress a 64 MiB journal just to learn a session's title. Metadata journals over this are
 * treated as missing (fail-open).
 */
export const SESSION_METADATA_MAX_BYTES = 16 * 1024 * 1024;

/** The only journal facts this module ever extracts. Beyond these two nothing is read. */
export interface DshSessionMetadata {
  /** The coordinator's working directory (first `type: 'session'` record that carries one). */
  cwd?: string;
  /** The latest `session/title` value, scrubbed and truncated. */
  title?: string;
}

interface MetadataCacheEntry {
  mtimeMs: number;
  size: number;
  metadata: DshSessionMetadata;
}
const sessionMetadataCache = new Map<string, MetadataCacheEntry>();
let metadataCacheHits = 0;
let metadataCacheMisses = 0;

/** Read-only cache diagnostics; never contains a path or journal content. */
export interface SessionMetadataCacheStats {
  size: number;
  limit: number;
  hits: number;
  misses: number;
}

export function sessionMetadataCacheStats(): SessionMetadataCacheStats {
  return { size: sessionMetadataCache.size, limit: DSH_SESSION_METADATA_CACHE_LIMIT, hits: metadataCacheHits, misses: metadataCacheMisses };
}

/** Drop every cached metadata result and reset the counters. Used by tests and long-lived admin flows. */
export function resetSessionMetadataCache(): void {
  sessionMetadataCache.clear();
  journalsIndexCache.clear();
  metadataCacheHits = 0;
  metadataCacheMisses = 0;
}

/**
 * Whether the metadata for `sessionId` is ALREADY in the bounded cache, WITHOUT touching disk content.
 *
 * Used by the gateway's cold-read budget: a hot list/spectrum request wants to skip fresh decompression
 * once a per-request budget of cold reads is spent, while still serving sessions that are already warm.
 * This only does the (cheap, TTL-cached) journal-index lookups and a `statSync`, then a cache-key probe —
 * it never reads or decompresses a journal.
 */
export function sessionMetadataIsCached(sessionId: string, sessionsDirectory?: string): boolean {
  if (!isValidSessionId(sessionId)) return false;
  const directory = sessionsDirectory ?? defaultSessionsDirectory();
  let journals: string[];
  try { journals = locateSessionJournals(directory, sessionId); }
  catch { return false; }
  for (const journal of journals) {
    let stat;
    try { stat = statSync(journal); }
    catch { continue; }
    const key = `${journal}\u0000${SESSION_METADATA_MAX_BYTES}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    if (sessionMetadataCache.has(key)) return true;
  }
  return false;
}

/** Strip control characters, trim, and truncate to {@link DSH_SESSION_METADATA_MAX_TITLE} code points. */
function sanitizeSessionTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = Array.from(value).filter(character => !/[\u0000-\u001f\u007f]/.test(character)).join('').trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, DSH_SESSION_METADATA_MAX_TITLE).join('');
}

/** Extract `cwd` and the latest `title` from one journal, straight from the metadata registry. */
function parseSessionMetadata(text: string): DshSessionMetadata {
  let cwd: string | undefined;
  let title: string | undefined;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try { record = JSON.parse(trimmed); } catch { continue; }
    if (!isRecord(record) || typeof record.type !== 'string') continue;
    if (record.type === 'session' && cwd === undefined) {
      const value = record.cwd;
      if (typeof value === 'string' && value.trim().length > 0) {
        cwd = Array.from(value).filter(character => !/[\u0000-\u001f\u007f]/.test(character)).join('').trim();
      }
    } else if (record.type === 'session/title') {
      const data = isRecord(record.data) ? record.data : undefined;
      const candidate = sanitizeSessionTitle(data?.title);
      if (candidate !== undefined) title = candidate; // LAST matching title wins.
    }
  }
  const metadata: DshSessionMetadata = {};
  if (cwd !== undefined) metadata.cwd = cwd;
  if (title !== undefined) metadata.title = title;
  return metadata;
}

/**
 * Read the ONLY two structured facts worth reading from a DSH session journal: `cwd` and the latest
 * `session/title`. Everything else in the transcript is ignored by construction.
 *
 * Reuses the timeline's journal location, symlink rejection and bounded zstd/bomb handling via
 * {@link locateSessionJournals} / {@link readSessionJournal}. Results are cached in an independent LRU
 * keyed by `(resolvedPath, mtimeMs, size)`, so repeated list renders do not re-decompress long journals.
 *
 * A missing/invalid session or any read failure returns `{}` (fail-open), never an exception.
 */
export function readDshSessionMetadata(
  sessionId: string,
  options: { sessionsDirectory?: string; maxBytes?: number } = {},
): DshSessionMetadata {
  if (!isValidSessionId(sessionId)) return {};
  const directory = options.sessionsDirectory ?? defaultSessionsDirectory();
  let journals: string[];
  try { journals = locateSessionJournals(directory, sessionId); }
  catch { return {}; }
  const maxBytes = options.maxBytes ?? SESSION_METADATA_MAX_BYTES;
  for (const journal of journals) {
    let stat;
    try { stat = statSync(journal); }
    catch { continue; }
    // A metadata read never needs a huge journal; skip it rather than decompressing it.
    if (stat.size > maxBytes) continue;
    // (path, mtime, size) is the cache identity; an append or rewrite invalidates it without a watcher.
    const cacheKey = `${journal}\u0000${maxBytes}\u0000${stat.mtimeMs}\u0000${stat.size}`;
    const cached = sessionMetadataCache.get(cacheKey);
    if (cached) {
      // True LRU: refresh insertion order so a frequently-read session cannot be evicted by a burst.
      sessionMetadataCache.delete(cacheKey);
      sessionMetadataCache.set(cacheKey, cached);
      metadataCacheHits += 1;
      return { ...cached.metadata };
    }
    metadataCacheMisses += 1;
    let text: string;
    try { text = readSessionJournal(journal, maxBytes); }
    catch { continue; }
    const metadata = parseSessionMetadata(text);
    // Cache only a real (non-empty) parse; a half-written journal is retried on the next call.
    if (metadata.cwd !== undefined || metadata.title !== undefined) {
      sessionMetadataCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, metadata });
      while (sessionMetadataCache.size > DSH_SESSION_METADATA_CACHE_LIMIT) {
        const oldest = sessionMetadataCache.keys().next();
        if (oldest.done) break;
        sessionMetadataCache.delete(oldest.value);
      }
    }
    return metadata;
  }
  return {};
}
