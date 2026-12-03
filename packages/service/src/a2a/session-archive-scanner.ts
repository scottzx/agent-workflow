/**
 * Physical DSH session-archive scanner (SQLite gateway mode).
 *
 * The SQLite gateway no longer auto-archives by wall-clock age (`coldRetentionDays`). Instead, once a
 * day it reads the real DSH on-disk layout —
 *   `<sessionsDir>/<encodedWorkspaceDir>/<sessionId>/`   (live sessions)
 *   `<sessionsArchiveDir>/<encodedWorkspaceDir>/<sessionId>/`   (physically cold-archived sessions)
 * — and hides the ledger/wrapper tasks whose own DSH session has been moved out of the live tree,
 * while restoring cold tasks whose DSH session is live again.
 *
 * Hard rule (stderr cleanliness): this module never imports `node:sqlite`. It only reads the
 * filesystem, so a plain `a2a invoke` / default-`json` gateway never reaches SQLite through it.
 *
 * Everything that decides "hide" vs "keep" is a pure function over plain inputs, so the precision
 * rules (protect non-DSH origins, protect remote nodes, keep live/pending work, reversible restores)
 * can be unit-tested without touching a database.
 */
import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';

const DSH_SESSION_ID = /^session-[A-Za-z0-9_-]+$/;

/** A DSH durable session directory name, e.g. `session-2f1a...`. Remote/CLI ids are never `session-*`. */
export function isDshSessionId(id: unknown): id is string {
  return typeof id === 'string' && DSH_SESSION_ID.test(id);
}

/** `127.0.0.1` / `localhost` / `::1` mean the same machine; anything else is a real remote node. */
export function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.trim().toLowerCase();
  return value === '127.0.0.1' || value === 'localhost' || value === '::1' || value === '[::1]';
}

/** Whether an endpoint URL points at this machine (loopback). Malformed values are not loopback. */
export function isLoopbackEndpointUrl(url: string | undefined): boolean {
  if (typeof url !== 'string' || !url) return false;
  try { return isLoopbackHostname(new URL(url).hostname); } catch { return false; }
}

/**
 * A "local DSH origin" is a `session-*` id that is not bound to a non-loopback remote session host.
 * Remote hosts (e.g. `wsl-dsh`) own their `session-*` ids on their own disk, so their absence from
 * the local sessions directory must never be read as "the origin went away".
 *
 * Fail-closed: when `boundHost` is non-empty but `sessionHosts[boundHost]` is missing or has no usable
 * `url` (e.g. a `kind: 'codex'` host, or a removed remote alias), the origin is treated as remote.
 */
export function isLocalDshOrigin(
  originSessionId: unknown,
  boundHost: string | undefined,
  sessionHosts: Record<string, unknown>,
): boolean {
  if (!isDshSessionId(originSessionId)) return false;
  // No explicit binding means the default local host.
  if (!boundHost) return true;
  const host = sessionHosts[boundHost] as { url?: unknown } | undefined;
  const url = host && typeof host.url === 'string' && host.url ? host.url : undefined;
  // Fail-closed: a non-empty binding we cannot resolve to a URL (`kind: 'codex'` has no `url`, or a
  // removed remote alias) must be treated as a real remote origin, never as "local and gone". Otherwise
  // a missing `url` would silently read as loopback and wrongly hide a remote task.
  if (!url) return false;
  return isLoopbackEndpointUrl(url);
}

// -------------------------------------------------------------------------------------------------
// Directory scanning.
// -------------------------------------------------------------------------------------------------

export interface SessionDirScanResult {
  ok: boolean;
  reason?: string;
  activeSessions: Set<string>;
  archivedSessions: Set<string>;
}

interface CollectResult {
  ok: boolean;
  reason?: string;
  /** True only when the ROOT itself was missing. A missing root is ignored for the archive tree. */
  enoentRoot: boolean;
  sessionIds: Set<string>;
}

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Collect `session-*` directory names from one two-level DSH session tree. */
async function collectSessionIds(root: string): Promise<CollectResult> {
  const empty = (reason: string, enoentRoot: boolean): CollectResult => ({ ok: false, reason, enoentRoot, sessionIds: new Set() });
  let workspaces: Dirent[];
  try {
    workspaces = await readdir(root, { withFileTypes: true });
  } catch (error) {
    // A missing/unreadable/not-a-directory ROOT is a hard signal (fail-safe for the live tree).
    return empty(`cannot read sessions directory ${root}: ${messageOf(error)}`, isEnoent(error));
  }
  const sessionIds = new Set<string>();
  for (const workspace of workspaces) {
    if (!workspace.isDirectory() || workspace.name.startsWith('.')) continue;
    const workspaceDir = join(root, workspace.name);
    let sessions: Dirent[];
    try {
      sessions = await readdir(workspaceDir, { withFileTypes: true });
    } catch (error) {
      // A workspace that vanishes mid-scan (concurrent ENOENT) simply does not contribute. Any other
      // failure could silently make live sessions look absent, so it fails safe instead of guessing.
      if (isEnoent(error)) continue;
      return empty(`cannot read workspace directory ${workspaceDir}: ${messageOf(error)}`, false);
    }
    for (const session of sessions) {
      if (!session.isDirectory() || session.name.startsWith('.')) continue;
      if (isDshSessionId(session.name)) sessionIds.add(session.name);
    }
  }
  return { ok: true, enoentRoot: false, sessionIds };
}

/**
 * Scan the live and physically-archived DSH session trees.
 *
 * Fail-safe contract: a missing/non-directory/unreadable `sessionsDir` returns `{ ok: false }` and the
 * caller MUST skip the round without hiding anything (an unmounted disk must never look like "every
 * session was deleted"). `sessionsArchiveDir` may legitimately not exist yet; only a real read error
 * (non-ENOENT) there also skips the round.
 */
export async function scanDshSessionDirs(sessionsDir: string, sessionsArchiveDir?: string): Promise<SessionDirScanResult> {
  const active = await collectSessionIds(sessionsDir);
  if (!active.ok) return { ok: false, reason: active.reason, activeSessions: new Set(), archivedSessions: new Set() };
  let archivedSessions = new Set<string>();
  if (sessionsArchiveDir) {
    const archived = await collectSessionIds(sessionsArchiveDir);
    if (!archived.ok && !archived.enoentRoot) {
      return { ok: false, reason: archived.reason, activeSessions: new Set(), archivedSessions: new Set() };
    }
    if (archived.ok) archivedSessions = archived.sessionIds;
  }
  // Empty-tree / layout-change fail-safe: two readable roots that between them contain zero `session-*`
  // directories almost certainly mean the layout moved (a migration, a renamed/mounted root), not that
  // every session was simultaneously archived or deleted. Skip the round rather than hide every terminal
  // task in one shot. Note: `archivedSessions.size > 0` with an empty live tree is a legitimate state
  // (the only session was just archived) and must still proceed.
  if (active.sessionIds.size === 0 && archivedSessions.size === 0) {
    return {
      ok: false,
      reason: 'no DSH session directories found in sessions or archive roots',
      activeSessions: new Set(),
      archivedSessions: new Set(),
    };
  }
  return { ok: true, activeSessions: active.sessionIds, archivedSessions };
}

// -------------------------------------------------------------------------------------------------
// Pure hide / restore judgement.
// -------------------------------------------------------------------------------------------------

/** One ledger job reduced to the envelope facts the hide/restore decision needs. */
export interface SessionArchiveJob {
  jobId: string;
  originSessionId: string;
  /** The current attempt's backend session id (a remote node's session for remote jobs). */
  backendSessionId?: string;
  /** The backend remote alias (used to decide whether the backend session is local). */
  remote?: string;
  /** The job has reached a terminal execution status. */
  terminal: boolean;
  /** The job carries unfinished work (cancellation/notice/ticket/handoff/process request) and must stay hot. */
  protectedByActivity: boolean;
  /** The parent ledger job id within the same source, for the transitive "parent of a hot job stays hot" rule. */
  parentJobId?: string;
}

export interface SessionArchiveContext {
  activeSessions: ReadonlySet<string>;
  archivedSessions: ReadonlySet<string>;
  /** True when the job's remote is a configured loopback endpoint (this machine). */
  isLocalRemote: (remote: string | undefined) => boolean;
  /** True for a `session-*` origin that is not bound to a non-loopback remote session host. */
  isLocalOrigin: (originSessionId: string) => boolean;
}

/**
 * Whether a terminal job should be hidden because its own DSH session left the live tree.
 *
 * Two independent triggers, each guarded against the two false-positive classes:
 *   1. the backend session id is a DSH id that is physically archived, or that is a LOCAL session now
 *      missing from `activeSessions` (a remote backend session is never treated as "missing locally");
 *   2. the origin session id is a DSH id that is physically archived, or a LOCAL origin now missing
 *      from `activeSessions`.
 * Non-`session-*` origins (`rsi-cli`, `superagent-*`, Codex UUIDs) match neither branch, so they are
 * never hidden just for being absent from the DSH sessions tree.
 */
export function shouldHideSessionJob(job: SessionArchiveJob, ctx: SessionArchiveContext): boolean {
  if (!job.terminal || job.protectedByActivity) return false;
  if (isDshSessionId(job.backendSessionId)) {
    if (ctx.archivedSessions.has(job.backendSessionId)) return true;
    if (ctx.isLocalRemote(job.remote) && !ctx.activeSessions.has(job.backendSessionId)) return true;
  }
  if (isDshSessionId(job.originSessionId)) {
    if (ctx.archivedSessions.has(job.originSessionId)) return true;
    if (ctx.isLocalOrigin(job.originSessionId) && !ctx.activeSessions.has(job.originSessionId)) return true;
  }
  return false;
}

/**
 * Whether a currently-cold (hidden) job should be restored to hot because its DSH session is live
 * again. Requires the associated DSH session to be explicitly present in `activeSessions` AND the job
 * to be one we would not hide now. A cold job with no live DSH session (old `rsi-cli` / `web-demo`
 * fixtures) is never resurrected.
 */
export function shouldRestoreSessionJob(job: SessionArchiveJob, ctx: SessionArchiveContext): boolean {
  if (job.protectedByActivity) return false;
  if (shouldHideSessionJob(job, ctx)) return false;
  if (ctx.activeSessions.has(job.originSessionId)) return true;
  if (isDshSessionId(job.backendSessionId) && ctx.activeSessions.has(job.backendSessionId)) return true;
  return false;
}

/**
 * The set of hot job ids to hide, applying the transitive parent rule from `planColdArchive`: a job
 * that a still-hot job points at as its parent is kept hot, so a hidden parent never orphans a live
 * child. Fixed-point iteration makes the result independent of insertion order.
 */
export function computeHideSessionJobIds(jobs: readonly SessionArchiveJob[], ctx: SessionArchiveContext): Set<string> {
  const hide = new Set<string>();
  for (const job of jobs) if (shouldHideSessionJob(job, ctx)) hide.add(job.jobId);
  let changed = true;
  while (changed) {
    changed = false;
    for (const job of jobs) {
      if (hide.has(job.jobId)) continue;
      if (job.parentJobId && hide.has(job.parentJobId)) { hide.delete(job.parentJobId); changed = true; }
    }
  }
  return hide;
}

/**
 * The set of cold job ids to restore, incl. the transitive parent closure.
 *
 * A restored (now hot) child must not point at a still-cold parent. Mirroring `computeHideSessionJobIds`
 * (a hot child keeps its parent hot), any restored job whose `parentJobId` is itself a cold job drags
 * that parent — and, recursively, the parent's parent when it is also cold — back into the restore set.
 */
export function computeRestoreSessionJobIds(jobs: readonly SessionArchiveJob[], ctx: SessionArchiveContext): Set<string> {
  const parentOf = new Map<string, string | undefined>();
  const coldJobIds = new Set<string>();
  for (const job of jobs) {
    coldJobIds.add(job.jobId);
    parentOf.set(job.jobId, job.parentJobId);
  }
  const restore = new Set<string>();
  for (const job of jobs) {
    if (!shouldRestoreSessionJob(job, ctx)) continue;
    let current: string | undefined = job.jobId;
    while (current !== undefined && coldJobIds.has(current) && !restore.has(current)) {
      restore.add(current);
      current = parentOf.get(current);
    }
  }
  return restore;
}

/** The structured result of one `RemoteAgentGateway.scanArchivedSessions()` round. */
export interface SessionArchiveScanStats {
  scanned: boolean;
  skippedReason?: string;
  hiddenLedgerJobs: number;
  restoredLedgerJobs: number;
  hiddenWrapperJobs: number;
  restoredWrapperJobs: number;
  activeSessions: number;
  archivedSessions: number;
}
