/** DSH session execution behind the shared A2A service's transport-independent backend. */
import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ContentBlock, MessageId, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session';
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-api-settings-controller';
import { A2ADispatchRejectedError, A2APreflightError, bindA2AExecution, clearHostUsage, detectStandaloneProviderErrorText, recordHostUsage, runA2APreflight, unbindA2AExecution, type A2AAcpOptions, type A2ABackend, type A2AExecutionRef, type A2AHostUsage, type A2AOptionCatalog, type A2AOptionCatalogInput, type A2APreflightInput, type A2APreflightReport, type A2APrepareInput, type A2ARunResult, type A2ATarget } from '@1agents/acp-service/a2a';
import { revokeDreamMateJobToken } from './mcp-registry.js';
import { toSafeError } from '@1agents/acp-service/runtime';
import { nativeTurnSafeError } from './native-failure.js';
import { modelSelectionOf } from './preset-route.js';

import type { DiagnosticLog } from './diagnostics.js';
import { consumeProcessReady, readProcessCapacity, readSessionRestore } from './process-admission.js';

export interface SessionControl {
  release(sessionId: string): Promise<{ processReleased: true | 'pending'; acp?: boolean }>;
  delete?(sessionId: string): Promise<{ processReleased: true | 'pending'; acp?: boolean }>;
  status(sessionId: string): Promise<{ attached: boolean; activeTurn: boolean; lastUsedAt?: string }>;
  probeOptions?(input: { agentPreset: string; cwd: string; signal?: AbortSignal }): Promise<A2AOptionCatalog>;
  setTaskOptions?(sessionId: string, options: A2AAcpOptions | undefined): void;
  /** Optional list of ACP preset ids enabled on this host (e.g. `oneagents-acp-antigravity`). */
  enabledPresets?: () => readonly string[];
}

function sessionError(code: 'SESSION_NOT_FOUND' | 'SESSION_DELETED' | 'SESSION_CONFLICT' | 'MODEL_UNAVAILABLE' | 'MODEL_SELECTION_UNSUPPORTED' | 'UNKNOWN_MODEL_OR_GROUP' | 'SANDBOX_UNAVAILABLE' | 'PATH_FENCE_UNAVAILABLE', message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

/** The host service that owns OS-level permission presets. Reached structurally so no new hard dependency is added. */
interface PermissionPresetsHost { set?: (session: unknown, preset: string) => unknown }

/** One provider/model pair the host can record. Routing groups use the same shape as concrete models. */
interface ModelRoute { provider: string; model: string }

/** Catalog rows are advisory. A missing or oddly shaped catalog must not throw before the default route is considered. */
function modelGroups(catalog: unknown): { id: string; models: { id: string; name?: string }[] }[] {
  const record = catalog && typeof catalog === 'object' ? catalog as { groups?: unknown; value?: { groups?: unknown } } : undefined;
  const groups = Array.isArray(record?.groups) ? record.groups : Array.isArray(record?.value?.groups) ? record.value.groups : [];
  return groups.flatMap(group => {
    if (!group || typeof group !== 'object') return [];
    const row = group as { id?: unknown; models?: unknown };
    if (typeof row.id !== 'string' || !row.id) return [];
    const models = Array.isArray(row.models) ? row.models : [];
    return [{ id: row.id, models: models.flatMap(model => {
      if (!model || typeof model !== 'object') return [];
      const item = model as { id?: unknown; name?: unknown };
      return typeof item.id === 'string' && item.id ? [{ id: item.id, ...(typeof item.name === 'string' ? { name: item.name } : {}) }] : [];
    }) }];
  });
}

/** The reasoning effort ids a concrete catalog model declares, or undefined for a routing group or an undeclared model. */
function modelEfforts(catalog: unknown, provider: string, model: string): string[] | undefined {
  const record = catalog && typeof catalog === 'object' ? catalog as { groups?: unknown; value?: { groups?: unknown } } : undefined;
  const groups = Array.isArray(record?.groups) ? record.groups : Array.isArray(record?.value?.groups) ? record.value.groups : [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const row = group as { id?: unknown; models?: unknown };
    if (row.id !== provider || !Array.isArray(row.models)) continue;
    for (const item of row.models) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { id?: unknown; reasoning?: { efforts?: unknown } };
      if (entry.id !== model) continue;
      const efforts = Array.isArray(entry.reasoning?.efforts) ? entry.reasoning.efforts.flatMap(option => {
        if (!option || typeof option !== 'object') return [];
        const id = (option as { id?: unknown }).id;
        return typeof id === 'string' && id ? [id] : [];
      }) : [];
      return efforts.length ? efforts : undefined;
    }
  }
  return undefined;
}

/** The route a brand-new session would run when the caller omits provider and model. */
function hostDefault(ctx: Context, catalog: unknown): ModelRoute | undefined {
  const record = catalog && typeof catalog === 'object' ? catalog as { default?: ModelRoute; value?: { default?: ModelRoute } } : undefined;
  const listed = record?.default ?? record?.value?.default;
  if (typeof listed?.provider === 'string' && listed.provider && typeof listed?.model === 'string' && listed.model) return { provider: listed.provider, model: listed.model };
  const service = (ctx as { agentDefaultModel?: { currentSelection?: () => ModelRoute } }).agentDefaultModel
    ?? ctx.get?.('agentDefaultModel') as { currentSelection?: () => ModelRoute } | undefined;
  try {
    const current = service?.currentSelection?.();
    if (typeof current?.provider === 'string' && current.provider && typeof current?.model === 'string' && current.model) return { provider: current.provider, model: current.model };
  } catch { /* A default service that cannot be read is not itself a route. */ }
  return undefined;
}

function sameRoute(left: ModelRoute | undefined, right: ModelRoute): boolean {
  return left?.provider === right.provider && left?.model === right.model;
}

/** Host-authored catalog ids only. Provider error text never enters this sentence. */
function routingGroup(id: string, name: string): boolean {
  return id.startsWith('group/') || /routing group/i.test(name);
}

/** Caller-facing catalog. Provider failure text stays on the host. */
export function projectModelCatalog(catalog: unknown): { default: ModelRoute; groups: { id: string; name: string; models: { id: string; name: string; routingGroup?: true; reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } }[] }[]; failures: { id: string; name: string }[] } {
  const record = catalog && typeof catalog === 'object' ? catalog as { default?: ModelRoute; value?: { default?: ModelRoute; groups?: unknown; failures?: unknown }; groups?: unknown; failures?: unknown } : {};
  const source = record.value && typeof record.value === 'object' ? record.value : record;
  const fallback = source.default;
  if (typeof fallback?.provider !== 'string' || !fallback.provider || typeof fallback.model !== 'string' || !fallback.model) throw new Error('DSH model catalog has no default route');
  const groups = Array.isArray(source.groups) ? source.groups : [];
  const failures = Array.isArray(source.failures) ? source.failures : [];
  return {
    default: { provider: fallback.provider, model: fallback.model },
    groups: groups.flatMap(group => {
      if (!group || typeof group !== 'object') return [];
      const row = group as { id?: unknown; name?: unknown; models?: unknown };
      if (typeof row.id !== 'string' || !row.id) return [];
      const name = typeof row.name === 'string' && row.name ? row.name : row.id;
      const models = Array.isArray(row.models) ? row.models.flatMap(model => {
        if (!model || typeof model !== 'object') return [];
        const item = model as { id?: unknown; name?: unknown; reasoning?: { efforts?: unknown; defaultEffort?: unknown } };
        if (typeof item.id !== 'string' || !item.id) return [];
        const modelName = typeof item.name === 'string' && item.name ? item.name : item.id;
        const efforts = Array.isArray(item.reasoning?.efforts) ? item.reasoning.efforts.flatMap(effort => {
          if (!effort || typeof effort !== 'object') return [];
          const option = effort as { id?: unknown; name?: unknown };
          return typeof option.id === 'string' && option.id && typeof option.name === 'string' && option.name ? [{ id: option.id, name: option.name }] : [];
        }) : [];
        const defaultEffort = typeof item.reasoning?.defaultEffort === 'string' && efforts.some(effort => effort.id === item.reasoning?.defaultEffort) ? item.reasoning.defaultEffort : undefined;
        return [{ id: item.id, name: modelName, ...(routingGroup(item.id, modelName) ? { routingGroup: true as const } : {}), ...(efforts.length ? { reasoning: { efforts, ...(defaultEffort ? { defaultEffort } : {}) } } : {}) }];
      }) : [];
      return [{ id: row.id, name, models }];
    }),
    failures: failures.flatMap(failure => {
      if (!failure || typeof failure !== 'object') return [];
      const row = failure as { id?: unknown; name?: unknown };
      if (typeof row.id !== 'string' || !row.id) return [];
      return [{ id: row.id, name: typeof row.name === 'string' && row.name ? row.name : row.id }];
    }),
  };
}

const MODEL_ALIAS_CANONICAL: Readonly<Record<string, string>> = {
  gemini: 'gemini-helium',
  helium: 'gemini-helium',
};

/**
 * Resolve a requested model identifier against a provider's catalog models.
 * Exact id always wins; known short aliases (e.g. `gemini` / `helium` -> `gemini-helium`) and
 * unambiguous case-insensitive id / display-name matches fall back cleanly without bypassing catalog validation.
 */
export function resolveCatalogModelMatch(
  models: readonly { id: string; name?: string }[],
  requestedModel: string,
): { id: string; name?: string } | undefined {
  const trimmed = requestedModel.trim();
  if (!trimmed) return undefined;
  const exact = models.find(model => model.id === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const aliasTarget = MODEL_ALIAS_CANONICAL[lower];
  if (aliasTarget) {
    const aliasMatch = models.find(model =>
      model.id.toLowerCase() === aliasTarget
      || model.id.toLowerCase() === `group/${aliasTarget}`);
    if (aliasMatch) return aliasMatch;
  }
  const byFoldedId = models.filter(model =>
    model.id.toLowerCase() === lower || model.id.toLowerCase() === `group/${lower}`);
  if (byFoldedId.length === 1) return byFoldedId[0];
  const byName = models.filter(model => typeof model.name === 'string' && model.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  return undefined;
}

function unknownRoute(provider: string, model: string, candidates: readonly string[]): Error {
  const shown = candidates.filter(id => /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(id)).slice(0, 12);
  const available = shown.length ? `. Available: ${shown.join(', ')}` : '';
  return sessionError('UNKNOWN_MODEL_OR_GROUP', `Unknown model or routing group: ${provider}/${model}${available}`);
}

/** Host inspect either returns null or throws its own not-found error. Other failures stay unchanged. */
function isMissingSession(error: unknown, sessionId: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { name?: unknown; message?: unknown };
  return value.name === 'ApiSessionNotFound'
    || value.message === `Session ${sessionId} not found`
    || value.message === `session "${sessionId}" not found`;
}

type SessionInspection = { meta: { id: string; cwd?: string; agentPreset?: string } } | null;

/**
 * Read a Session's identity without resuming it; null when it does not exist.
 * Current DSH dropped sessionController.inspect, so this observes the stored header through sessionQuery instead.
 */
export async function inspectSession(ctx: Context, sessionId: SessionId): Promise<SessionInspection> {
  const legacyInspect = (ctx.sessionController as unknown as { inspect?: (id: SessionId) => Promise<SessionInspection> }).inspect;
  if (typeof legacyInspect === 'function') return legacyInspect.call(ctx.sessionController, sessionId);
  const live = ctx.sessions?.get?.(sessionId);
  if (live?.header) return { meta: { id: live.header.id, cwd: live.header.cwd, agentPreset: live.header.agentPreset } };
  const query = ctx.get('sessionQuery');
  if (!query) throw new Error('This DSH host offers neither sessionController.inspect nor sessionQuery');
  let observation;
  try { observation = await query.observeSession(sessionId, { projectionMode: 'none' }); }
  catch (error) { if (isMissingSession(error, sessionId)) return null; throw error; }
  try {
    const { id, cwd, agentPreset } = observation.header;
    return { meta: { id, ...(cwd === undefined ? {} : { cwd }), ...(agentPreset === undefined ? {} : { agentPreset }) } };
  } finally { observation[Symbol.dispose](); }
}

/**
 * Host-side path-fence policy for A2A tasks.
 *
 * The A2A backend is compiled into `@1agents/acp-service`, whose embedded
 * `vendor/dsh` copy only carries `packages/dsh-plugin/dist`. `@1agents/dsh-path-fence`
 * is therefore never imported at runtime; the backend reaches the host's service
 * through `ctx.get('pathFence')` and calls it structurally.
 */
export interface DshA2APathFenceOptions {
  /**
   * Fail closed with `PATH_FENCE_UNAVAILABLE` when the host has not mounted a
   * `pathFence` service. Off by default so a host without
   * `@1agents/dsh-path-fence` keeps running A2A tasks unchanged.
   */
  requirePathFence?: boolean;
  /** Extra project roots an A2A worker must not read, merged with detected main worktree roots. */
  protectedProjectRoots?: string[];
  /** Extra directories pre-approved for non-escalating read-only 3A requests. */
  allowedExtraRoots?: string[];
}

/** Minimal folded-fence snapshot the host can return for an existing session. */
interface SessionFenceSnapshot {
  extraRoots?: Array<{ path: string; access: 'ro' | 'rw'; source?: 'delegation' | 'worktree' | 'approval' | 'user' }>;
  allowedExtraRoots?: string[];
  protectedProjectRoots?: string[];
  /** Per-session isolated temp dir previously recorded for a `read-only` session. */
  isolatedTempDir?: string;
}

/** Structural subset of `@1agents/dsh-path-fence`'s `PathFenceService` the A2A backend needs. */
interface PathFenceHost {
  setPathBoundary?(session: unknown, config: {
    boundary: 'strict';
    allowedExtraRoots?: string[];
    protectedProjectRoots?: string[];
    source?: 'delegation' | 'user';
    isolatedTempDir?: string;
  }): unknown;
  grantRoot?(session: unknown, root: {
    path: string;
    access: 'ro' | 'rw';
    source?: 'delegation' | 'worktree' | 'approval' | 'user';
    reason?: string;
  }): unknown;
  getSessionFence?(session: unknown): SessionFenceSnapshot | null | undefined;
}

/** Whether `child` equals `root` or lives underneath it (separator-aware, canonical inputs). */
function underOrEqual(child: string, root: string): boolean {
  if (child === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(prefix);
}

/** Canonicalize an existing path, falling back to the absolute spelling when it vanished. */
function canonicalMaybe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Directory-name prefix of a per-session `read-only` temp dir. */
const READONLY_TEMP_PREFIX = 'oneagents-ro-tmp-';

/**
 * Delete one per-session `read-only` temp dir.
 *
 * Fail-safe by construction: the target must canonicalize to a STRICT child of
 * `realpath(os.tmpdir())` whose basename starts with `oneagents-ro-tmp-`. A
 * corrupted, forged or parent-level value therefore can never delete the shared
 * temp root, its ancestors, the workspace or anything else. Every error is
 * swallowed — best-effort cleanup must never fail an otherwise fine task.
 */
function removeReadonlyTempDir(dir: string): void {
  try {
    const parent = realpathSync(tmpdir());
    const resolved = canonicalMaybe(dir);
    if (resolved === parent) return;
    if (!resolved.startsWith(`${parent}${sep}`)) return;
    if (!basename(resolved).startsWith(READONLY_TEMP_PREFIX)) return;
    rmSync(resolved, { recursive: true, force: true });
  } catch {
    // Best effort: a vanished dir, a permission glitch or a concurrent race is not an error.
  }
}

/** De-duplicate entries by canonical path spelling, keeping the first (most privileged) grant. */
function uniquePathEntries<T extends { path: string }>(entries: Iterable<T>): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of entries) {
    const key = entry.path.length > 1 && entry.path.endsWith(sep) ? entry.path.slice(0, -1) : entry.path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Absolute host locations a task directory must never become a grant for.
 *
 * Defense in depth for grants this backend issues itself; the complete blacklist
 * (`assertSafeExtraRoot`) lives in `@1agents/dsh-path-fence`, which the embedded
 * package cannot import, and is now also enforced inside `grantRoot` itself. Task
 * directories additionally come from the A2A preflight, which already confines
 * them to cwd / platform temp / admitted roots.
 */
/** Ancestor rules: granting the path itself OR any ancestor is refused (`/`, `/Users`, `/root`). */
const UNGRANTABLE_ANCESTOR_ROOTS = ['/', '/Users', '/root'];

/** Subtree rules: granting the path itself OR any descendant is refused (system dirs / sockets). */
const UNGRANTABLE_SUBTREE_ROOTS = [
  '/etc',
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/var/run/docker.sock',
  '/run/docker.sock',
];

/** Home-relative locations that hold host credentials. */
const UNGRANTABLE_HOME_SUFFIXES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.docker',
  '.kube',
  '.git-credentials',
  '.dsh',
  join('.dsh', '.credentials.yaml'),
  join('.config', '1agents'),
  // `~/.1agents/acp-profiles` and `~/.1agents/certs` and every descendant are
  // refused. `~/.1agents` AS A WHOLE is also refused, because it is an ancestor of
  // these credential leaves (granting it would re-expose `.secrets/keychain.pass`,
  // the private `key.pem` and `~/.ssh` links). The `~/.1agents/artifacts` and
  // `~/.1agents/runtime` subtrees stay grantable — they are the shared spaces the
  // A2A backend legitimately needs.
  join('.1agents', 'acp-profiles'),
  join('.1agents', 'certs'),
  join('.config', 'gh'),
  join('.config', 'gcloud'),
  join('Library', 'Keychains'),
];

/**
 * Every home spelling that must stay protected: the passwd-database home, the
 * `os.homedir()` result and a rewritten `$HOME`. A process can rewrite `$HOME` to
 * dodge a blacklist keyed only on the real home, so all are checked (mirrors
 * `homeDirs()` in `@1agents/dsh-path-fence/src/roots.ts`).
 */
function homeDirectories(): string[] {
  const raw: string[] = [];
  try {
    const passwdHome = userInfo().homedir;
    if (typeof passwdHome === 'string' && passwdHome.length > 0) raw.push(passwdHome);
  } catch {
    // `os.userInfo()` can throw when there is no passwd entry.
  }
  try {
    raw.push(homedir());
  } catch {
    // `os.homedir()` can throw when neither $HOME nor the passwd entry exists.
  }
  const fromEnv = process.env.HOME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) raw.push(fromEnv);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of raw) {
    if (dir.length === 0) continue;
    const canonical = canonicalMaybe(dir);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/** Whether `ancestor` is an ancestor directory of `target` (or the same directory). */
function isAncestorOf(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  if (ancestor === '/') return true;
  return underOrEqual(target, ancestor);
}

/** Whether a resolved task directory is safe to grant (never `$HOME`, its ancestors, or a credential store). */
export function isGrantableExtraRoot(path: string): boolean {
  if (!isAbsolute(path)) return false;
  const canonical = canonicalMaybe(path);
  const homes = homeDirectories();
  // Ancestor rules: `$HOME` itself and every ancestor of it (`/`, `/Users`, ...) stay ungrantable.
  for (const home of homes) if (isAncestorOf(canonical, home)) return false;
  for (const root of UNGRANTABLE_ANCESTOR_ROOTS) if (isAncestorOf(canonical, root)) return false;
  // Subtree rules: refuse anything at or under a sensitive system root. Canonicalize
  // each rule too, so a macOS `/etc` -> `/private/etc` symlink does not let
  // `/private/etc/passwd` slip past the local depth check (the packaged
  // `assertSafeExtraRoot` already resolves both sides; this keeps the two layers aligned).
  for (const root of UNGRANTABLE_SUBTREE_ROOTS) if (underOrEqual(canonical, canonicalMaybe(root))) return false;
  // Home-relative credentials: refuse anything at or under a sensitive leaf, AND
  // refuse a directory that is an ancestor of a leaf. The second clause is what
  // makes `~/.1agents` itself ungrantable here, matching `assertSafeExtraRoot`
  // exactly (granting the ancestor would re-expose the credential leaf inside it),
  // while `~/.1agents/artifacts` and `~/.1agents/runtime` remain grantable (S-A2).
  for (const home of homes) {
    for (const suffix of UNGRANTABLE_HOME_SUFFIXES) {
      const leaf = join(home, suffix);
      if (underOrEqual(canonical, leaf)) return false;
      if (isAncestorOf(canonical, leaf)) return false;
    }
  }
  return true;
}

/** Access ordering for "is the existing grant already at least this strong?" checks. */
function accessRank(access: 'ro' | 'rw'): number {
  return access === 'rw' ? 2 : 1;
}

/** Canonical dedupe key for a granted root path (matches {@link uniquePathEntries}). */
function grantKey(path: string): string {
  const canonical = canonicalMaybe(path);
  return canonical.length > 1 && canonical.endsWith(sep) ? canonical.slice(0, -1) : canonical;
}

/** Index an existing session's roots by canonical key, so reuse can skip duplicates. */
function indexRoots(roots: SessionFenceSnapshot['extraRoots']): Map<string, { access: 'ro' | 'rw'; source?: string }> {
  const map = new Map<string, { access: 'ro' | 'rw'; source?: string }>();
  for (const root of roots ?? []) {
    if (root === null || typeof root !== 'object' || typeof root.path !== 'string') continue;
    if (root.access !== 'ro' && root.access !== 'rw') continue;
    map.set(grantKey(root.path), { access: root.access, source: root.source });
  }
  return map;
}

/** Whether an error is the path-fence blacklist refusal (`PATH_UNSAFE`). */
function isPathUnsafeError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'PATH_UNSAFE';
}

/** Linked-worktree facts derived from `<cwd>/.git`. */
interface GitWorktreeFacts {
  /** The main repository working tree root that must stay out of an A2A worker's reach. */
  mainWorktreeRoot?: string;
  /** Minimal `.git` grants: this worktree's git directory (rw) plus the shared object store (ro). */
  grants: Array<{ path: string; access: 'ro' | 'rw'; source: 'worktree'; reason: string }>;
}

/**
 * Detect a linked Git worktree and derive its minimal `.git` grants.
 *
 * This mirrors `detectWorktreeGitGrants` in `@1agents/dsh-path-fence/src/roots.ts`
 * with Node built-ins only, because the embedded `vendor/dsh` build does not
 * carry that workspace package. `<cwd>/.git` is a file for a linked worktree; the
 * shared common dir's `objects`/`refs`/`info`/`packed-refs`/`HEAD`/`config` are
 * read-only, and the main working tree root is NEVER granted.
 *
 * The `gitdir:` target is only trusted when it proves the genuine linked-worktree
 * layout; otherwise a forged `.git` file (`gitdir: /Users/<user>/Documents`) would
 * turn an arbitrary host directory into an `rw`-granted worktree root. The proof
 * matches {@link detectWorktreeGitGrants}: the git dir is a directory, its
 * `commondir` resolves to a directory named `.git` containing a `HEAD` file, and
 * the git dir is exactly `<commonDir>/worktrees/<single-segment>` with its own
 * `HEAD`. A forged file yields NO grants and NO protected-root guess.
 */
async function detectGitWorktree(cwd: string): Promise<GitWorktreeFacts> {
  const isDirectory = async (path: string): Promise<boolean> => {
    try { return (await stat(path)).isDirectory(); } catch { return false; }
  };
  const isFile = async (path: string): Promise<boolean> => {
    try { return (await stat(path)).isFile(); } catch { return false; }
  };
  try {
    if (!(await isFile(join(cwd, '.git')))) return { grants: [] };
    const contents = await readFile(join(cwd, '.git'), 'utf8');
    const firstLine = contents.split(/\r?\n/, 1)[0] ?? '';
    const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
    if (match === null || match[1] === undefined) return { grants: [] };
    const rawGitDir = match[1];
    const gitDir = await realpath(isAbsolute(rawGitDir) ? rawGitDir : resolve(cwd, rawGitDir));
    // (1) The git dir must resolve to an existing directory.
    if (!(await isDirectory(gitDir))) return { grants: [] };
    // (2) A linked worktree's `commondir` must resolve to a real `<repo>/.git` with a HEAD file.
    let commonDirRaw: string;
    try {
      commonDirRaw = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
    } catch {
      return { grants: [] };
    }
    if (commonDirRaw.length === 0) return { grants: [] };
    const commonDirCandidate = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(gitDir, commonDirRaw);
    const commonDir = await realpath(commonDirCandidate).catch(() => commonDirCandidate);
    if (!(await isDirectory(commonDir))) return { grants: [] };
    if (basename(commonDir) !== '.git') return { grants: [] };
    if (!(await isFile(join(commonDir, 'HEAD')))) return { grants: [] };
    // (3) The git dir must be exactly `<commonDir>/worktrees/<single-segment>` with its own HEAD.
    if (dirname(gitDir) !== join(commonDir, 'worktrees')) return { grants: [] };
    const worktreeName = basename(gitDir);
    if (worktreeName === '' || worktreeName === '.' || worktreeName === '..' || worktreeName.includes(sep)) return { grants: [] };
    if (!(await isFile(join(gitDir, 'HEAD')))) return { grants: [] };

    const grants: GitWorktreeFacts['grants'] = [
      { path: gitDir, access: 'rw', source: 'worktree', reason: 'linked worktree git directory' },
    ];
    for (const directory of ['objects', 'refs', 'info']) {
      grants.push({ path: join(commonDir, directory), access: 'ro', source: 'worktree', reason: 'shared git object store' });
    }
    for (const file of ['packed-refs', 'HEAD', 'config']) {
      grants.push({ path: join(commonDir, file), access: 'ro', source: 'worktree', reason: 'shared git metadata' });
    }
    // `<main>/.git` names `<main>`; a bare/separate git dir names no working tree to protect.
    const mainWorktreeRoot = basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
    return mainWorktreeRoot === undefined ? { grants } : { mainWorktreeRoot, grants };
  } catch {
    return { grants: [] };
  }
}

/**
 * The outcome of one DSH turn. A native failure is projected through the
 * runtime's public error model; an ACP session keeps its durable diagnostic.
 * @param reason The turn's own ending.
 * @param text The assistant text collected for this turn.
 * @param finalAnswerExpected Whether this turn owed a final answer.
 * @param operationId The caller's request identity, bound to the projected error.
 * @param diagnostic The durable ACP diagnostic of this turn, when one exists.
 * @param turnFailure The failure facts of a same-turn error event, when the host published one.
 */
export function resultOf(reason: TurnEndReason, text: string, finalAnswerExpected: boolean, operationId: string, diagnostic?: ReturnType<typeof toSafeError>, turnFailure?: unknown, hadToolActivity = true): A2ARunResult {
  switch (reason.kind) {
    case 'completed': {
      if (finalAnswerExpected && !text.trim()) {
        return { outcome: 'failed', text, failureReason: 'missing-final-answer', detail: 'DSH completed the task without a final answer; ACP final-answer metadata contained no final output' };
      }
      if (!text.trim() && !hadToolActivity) {
        return {
          outcome: 'failed',
          text,
          failureReason: 'empty-turn',
          detail: 'DSH completed the task with empty output and no tool activity',
          error: toSafeError({ category: 'unknown', code: 'ACP_TURN_FAILED', retryable: true, outcomeUnknown: true, origin: 'dsh' }, { trustedProjection: true, operationId }),
        };
      }
      const banner = detectStandaloneProviderErrorText(text);
      if (banner) {
        const signal = banner.category === 'quota'
          ? { providerCode: 'quota_exhausted' }
          : banner.category === 'rate_limit'
            ? { providerCode: 'rateLimitExceeded' }
            : banner.category === 'auth'
              ? { providerCode: 'unauthorized' }
              : { code: 'TIMEOUT' };
        return {
          outcome: 'failed',
          text,
          failureReason: 'provider-error-banner',
          detail: banner.message,
          error: toSafeError({ category: banner.category, ...signal, retryable: banner.retryable, outcomeUnknown: false, origin: 'dsh' }, { trustedProjection: true, operationId }),
        };
      }
      return { outcome: 'completed', text };
    }
    case 'blocked': return { outcome: 'input-required', text, detail: 'DSH blocked the task before its next model step' };
    case 'error': {
      // A native DSH turn has no ACP diagnostic. Its own failure record names
      // the cause; without one the failure stays unknown rather than guessed.
      const error = diagnostic ?? nativeTurnSafeError(reason, operationId, turnFailure);
      return { outcome: 'failed', text, detail: error.message, error };
    }
    case 'max-tokens': return { outcome: 'failed', text, failureReason: 'max-tokens', detail: 'DSH reached the model output token limit' };
    case 'aborted': return { outcome: 'failed', text, failureReason: 'aborted', detail: 'DSH task execution was canceled',
      error: diagnostic ?? toSafeError(new DOMException('ACP execution cancelled.', 'AbortError'), { origin: 'dsh', operationId, outcomeUnknown: true }) };
    case 'interrupted': return { outcome: 'failed', text, failureReason: 'interrupted', detail: 'DSH task execution was interrupted',
      error: toSafeError(undefined, { origin: 'dsh', operationId, outcomeUnknown: true }) };
    case 'forked': return { outcome: 'failed', text, failureReason: 'forked', detail: 'DSH task turn was closed by a session fork' };
    // DSH's turn reasons are merge-extensible; an unknown ending cannot report success.
    default: return { outcome: 'failed', text, failureReason: 'unsupported-ending', detail: 'DSH returned an unsupported turn ending' };
  }
}

/**
 * Sum the provider usage DSH itself recorded for one turn (PR-T2).
 *
 * DSH stamps `usage` on the committed `assistant/message` of a completed attempt, and only there: the
 * live `assistant/attempt` frames carry no usage, and a retried step commits another billed attempt.
 * So this folds every `assistant/message` of the turn, which is exactly the set of model calls the
 * provider billed for it — no heuristic, no estimate, no second tokenizer.
 *
 * `tokens` is the prompt side (uncached input + cache read + cache write) and `cachedTokens` its cache
 * read subset; `outputTokens` is the response side. A bucket is only summed when every contributing
 * attempt reported it, so a partial sample never masquerades as a complete one. An unusable sample
 * contributes nothing at all rather than a zero.
 *
 * Concurrency is deliberately NOT sampled here. A DSH turn runs its steps one after another — a step
 * starts only after the previous one closed — so "peak open steps" can only ever be 1 and would be a
 * constant dressed up as a measurement. `A2AHostUsage.maxConcurrency` / `AttemptMetrics.maxConcurrency`
 * stay as optional reserved fields for a host that genuinely runs overlapping calls; the trace-level
 * concurrency the workbench shows comes from PR-T1's attempt-interval projection, which is unaffected.
 *
 * @param events The session's committed events, read at the turn's own end.
 * @param turn The turn this A2A request owns.
 * @returns The authoritative usage, or `undefined` when the host recorded none.
 */
export function hostUsageOf(events: readonly unknown[], turn: number | undefined): A2AHostUsage | undefined {
  if (turn === undefined) return undefined;
  interface Sample { tokens: number; cachedTokens?: number; outputTokens: number }
  const samples: Sample[] = [];
  const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  for (const raw of events) {
    const event = raw as { type?: unknown; data?: Record<string, unknown> } | undefined;
    const data = event?.data;
    if (!data || data.turn !== turn) continue;
    if (event?.type !== 'assistant/message') continue;
    const usage = data.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== 'object') continue;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage as {
      inputTokens?: unknown; outputTokens?: unknown; cacheReadTokens?: unknown; cacheWriteTokens?: unknown;
    };
    // DSH's own rule: an attempt whose input or output count is unusable cannot be summed exactly.
    if (!isCount(inputTokens) || !isCount(outputTokens)) continue;
    if (cacheReadTokens !== undefined && !isCount(cacheReadTokens)) continue;
    if (cacheWriteTokens !== undefined && !isCount(cacheWriteTokens)) continue;
    const cacheRead = cacheReadTokens as number | undefined, cacheWrite = cacheWriteTokens as number | undefined;
    const prompt = inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0);
    if (!Number.isSafeInteger(prompt)) continue;
    samples.push({ tokens: prompt, outputTokens, ...(cacheRead === undefined ? {} : { cachedTokens: cacheRead }) });
  }
  if (samples.length === 0) return undefined;
  let tokens = 0, outputTokens = 0, cachedTokens = 0, allCached = true;
  for (const sample of samples) {
    tokens += sample.tokens; outputTokens += sample.outputTokens;
    if (sample.cachedTokens === undefined) allCached = false; else cachedTokens += sample.cachedTokens;
    if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(outputTokens)) return undefined;
  }
  return {
    tokens, outputTokens,
    ...(allCached && Number.isSafeInteger(cachedTokens) ? { cachedTokens } : {}),
    sampledAt: new Date().toISOString(),
  };
}

function updatePendingAcpTools(content: readonly ContentBlock[], turn: number, pending: Map<string, string>): void {
  for (const raw of content) {
    const part = raw as { type?: unknown; acpTool?: { turn?: unknown; tool?: { toolCallId?: unknown; id?: unknown; title?: unknown; status?: unknown } } };
    const acp = part.acpTool;
    if (!acp || (acp.turn !== undefined && acp.turn !== turn)) continue;
    const tool = acp.tool;
    if (!tool || typeof tool.status !== 'string') continue;
    const status = tool.status.trim().toLowerCase();
    const key = typeof tool.toolCallId === 'string' && tool.toolCallId
      ? tool.toolCallId
      : typeof tool.id === 'string' && tool.id
        ? tool.id
        : typeof tool.title === 'string' && tool.title
          ? tool.title
          : 'acp-tool';
    if (status === 'running' || status === 'in_progress') pending.set(key, status);
    else pending.delete(key);
  }
}

/** Read durable ACP metadata, leaving ordinary DSH messages compatible. */
function hasToolActivity(content: readonly ContentBlock[], turn: number): boolean {
  for (const raw of content) {
    const part = raw as { type?: unknown; acpTool?: { turn?: unknown } };
    if (part.type === 'tool-call' || part.type === 'tool_use' || part.type === 'tool-result' || part.type === 'tool_result') {
      return true;
    }
    if (part.acpTool && (part.acpTool.turn === undefined || part.acpTool.turn === turn)) {
      return true;
    }
  }
  return false;
}

function answerOf(content: readonly ContentBlock[], turn: number): { text: string; authoritative: boolean; phased: boolean } {
  const blocks = content.filter(part => part.type === 'text') as (ContentBlock & {
    text: string;
    acpResult?: { turn?: number; finalAnswer?: unknown };
    acpStream?: { turn?: number; messagePhase?: unknown };
  })[];
  const terminal = blocks.findLast(part => part.acpResult?.turn === turn && typeof part.acpResult.finalAnswer === 'string');
  if (terminal) return { text: terminal.acpResult!.finalAnswer as string, authoritative: true, phased: true };
  const phased = blocks.some(part => part.acpStream?.turn === turn
    && (part.acpStream.messagePhase === 'commentary' || part.acpStream.messagePhase === 'final_answer'));
  return {
    text: blocks.filter(part => !phased || (part.acpStream?.turn === turn && part.acpStream.messagePhase === 'final_answer')).map(part => part.text).join(''),
    authoritative: false, phased,
  };
}

async function waitForIdle(agent: Agent, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { await Promise.race([agent.whenIdle(), canceled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/** Uses public session-controller and inbox events to account for one A2A prompt's exact DSH turn. */
export class DshA2ABackend implements A2ABackend {
  private readonly executions = new Map<string, Promise<void>>();
  /** Per-session `read-only` isolated temp dirs; removed when the session closes. */
  private readonly readonlyTempDirs = new Map<string, string>();
  /** @param ctx DSH plugin context that owns session-controller and execution event registrations. */
  constructor(
    private readonly ctx: Context,
    private readonly diagnostics?: DiagnosticLog,
    private readonly sessions?: SessionControl,
    private readonly pathFenceOptions: DshA2APathFenceOptions = {},
  ) {}

  async close(target: A2ATarget): Promise<{ processReleased: true | 'pending'; acp?: boolean }> {
    // Clean up before any early return: a read-only session's private temp dir must
    // never outlive the session, whatever preset its target carries.
    this.disposeReadonlyTempDir(target.sessionId);
    if (!target.agentPreset?.startsWith('oneagents-acp-')) return { processReleased: true, acp: false };
    if (!this.sessions) {
      const error = new Error('Host close is not supported') as Error & { code: string };
      error.code = 'UNSUPPORTED';
      throw error;
    }
    return this.sessions.release(target.sessionId);
  }

  /** Non-ACP presets only drop the A2A binding; DSH session history is never deleted. */
  async delete(target: A2ATarget): Promise<{ processReleased: true | 'pending'; acp?: boolean }> {
    this.disposeReadonlyTempDir(target.sessionId);
    if (!target.agentPreset?.startsWith('oneagents-acp-')) return { processReleased: true, acp: false };
    if (!this.sessions?.delete) {
      const error = new Error('Host delete is not supported') as Error & { code: string };
      error.code = 'UNSUPPORTED';
      throw error;
    }
    return this.sessions.delete(target.sessionId);
  }

  async status(target: A2ATarget): Promise<{ attached: boolean; activeTurn: boolean; lastUsedAt?: string }> {
    if (target.agentPreset?.startsWith('oneagents-acp-') && this.sessions) return this.sessions.status(target.sessionId);
    const found = await inspectSession(this.ctx, target.sessionId as SessionId).catch(() => null);
    return { attached: found != null, activeTurn: false };
  }

  /** Restart reconciliation reads the plugin domain and never dispatches another prompt. */
  async recover(target: A2ATarget, options: { requestId: string }) {
    return this.diagnostics?.find(target.sessionId, options.requestId);
  }

  async preflight(input: A2APreflightInput) {
    return runA2APreflight(input);
  }

  /** Standard routes currently advertised by this host. Does not create a session. */
  async modelCatalog() {
    return projectModelCatalog(await this.ctx.modelController.catalog());
  }

  /**
   * Read-only option catalog for a standard or ACP preset (used by gateway preflight validation).
   * Never creates a session, starts an agent turn, or swallows unknown-preset errors into transport failures.
   */
  async optionCatalog(input?: A2AOptionCatalogInput): Promise<A2AOptionCatalog> {
    const rawPreset = typeof input?.agentPreset === 'string' ? input.agentPreset.trim() : '';
    const preset = rawPreset || 'standard';
    const availablePresets = this.availableHostPresets();

    if (preset === 'standard') {
      const catalog = await this.modelCatalog();
      return {
        kind: 'standard',
        preset: 'standard',
        default: catalog.default,
        groups: catalog.groups,
        failures: catalog.failures,
      };
    }

    if (preset.startsWith('oneagents-acp-')) {
      const enabled = this.sessions?.enabledPresets?.();
      if (enabled && !enabled.includes(preset)) {
        throw Object.assign(
          new Error(`Agent preset "${preset}" is not enabled on this host`),
          { code: 'UNKNOWN_AGENT_PRESET', availablePresets },
        );
      }
      const requestedCwd = typeof input?.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : process.cwd();
      const cwd = await realpath(requestedCwd).catch(() => requestedCwd);
      try {
        return await this.probeOptionCatalog(preset, cwd);
      } catch (error) {
        const record = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown; availablePresets?: unknown } : undefined;
        const code = typeof record?.code === 'string' ? record.code : '';
        const message = typeof record?.message === 'string' ? record.message : '';
        const isUnknownPreset = code === 'UNKNOWN_AGENT_PRESET'
          || code === 'PRESET_UNSUPPORTED'
          || /preset.*(?:not\s+found|not\s+enabled|unknown|unsupported)|(?:unknown|unsupported|not\s+found|not\s+enabled).*preset/i.test(message);
        if (isUnknownPreset) {
          const reportedPresets = Array.isArray(record?.availablePresets)
            ? record!.availablePresets.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : availablePresets;
          throw Object.assign(
            new Error(message || `Unknown agent preset "${preset}" on this host`),
            {
              code: 'UNKNOWN_AGENT_PRESET',
              ...(reportedPresets.length ? { availablePresets: reportedPresets } : {}),
            },
          );
        }
        throw error;
      }
    }

    // Non-standard, non-ACP preset: verify registration via host agentPresets service before returning standard catalog.
    if (await this.hasRegisteredHostPreset(preset)) {
      const catalog = await this.modelCatalog();
      return {
        kind: 'standard',
        preset,
        default: catalog.default,
        groups: catalog.groups,
        failures: catalog.failures,
      };
    }

    throw Object.assign(
      new Error(`Unknown agent preset "${preset}" on this host`),
      { code: 'UNKNOWN_AGENT_PRESET', availablePresets },
    );
  }

  /** Collect known preset ids on this host for actionable UNKNOWN_AGENT_PRESET diagnostics. */
  private availableHostPresets(): string[] {
    const presets = new Set<string>(['standard']);
    try {
      for (const preset of this.sessions?.enabledPresets?.() ?? []) {
        if (typeof preset === 'string' && preset.trim()) presets.add(preset.trim());
      }
    } catch { /* advisory list only */ }
    const registry = this.agentPresetsHost();
    if (registry) {
      try {
        const listed = typeof registry.list === 'function' ? registry.list() : undefined;
        if (Array.isArray(listed)) {
          for (const item of listed) {
            const id = typeof item === 'string' ? item : (item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined);
            if (typeof id === 'string' && id.trim()) presets.add(id.trim());
          }
        }
      } catch { /* advisory list only */ }
    }
    return [...presets];
  }

  private agentPresetsHost(): {
    resolve?: (preset: string) => unknown;
    has?: (preset: string) => boolean;
    list?: () => unknown;
  } | undefined {
    const record = this.ctx as unknown as { agentPresets?: unknown; get?: (name: string) => unknown };
    try {
      const service = record.get?.('agentPresets') ?? record.agentPresets;
      return service && typeof service === 'object'
        ? service as { resolve?: (preset: string) => unknown; has?: (preset: string) => boolean; list?: () => unknown }
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async hasRegisteredHostPreset(preset: string): Promise<boolean> {
    const registry = this.agentPresetsHost();
    if (!registry) return false;
    if (typeof registry.resolve === 'function') {
      try {
        const resolved = await registry.resolve(preset);
        return Boolean(resolved);
      } catch {
        return false;
      }
    }
    if (typeof registry.has === 'function') {
      try {
        return Boolean(registry.has(preset));
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Dispatch-boundary route availability check backed by DSH's live model catalog.
   * Rejects failing/rate-limited/quota-exhausted providers with sanitized HTTP 429/503 before allocating a Task.
   */
  async checkRouteAvailability(input: { provider?: string; model?: string; agentPreset?: string; signal?: AbortSignal }): Promise<void> {
    if (input.signal?.aborted) return;
    if (!input.provider || !input.model || input.agentPreset?.startsWith('oneagents-acp-')) return;
    if (typeof this.ctx.modelController?.catalog !== 'function') return;
    let raw: unknown;
    try { raw = await this.ctx.modelController.catalog(); } catch { return; }
    if (input.signal?.aborted) return;
    if (!raw || typeof raw !== 'object') return;
    const record = raw as { failures?: unknown; value?: { failures?: unknown } };
    const rawFailures = Array.isArray(record.failures)
      ? record.failures
      : (Array.isArray(record.value?.failures) ? record.value.failures : []);
    const matched = rawFailures.find((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && (item as { id?: unknown }).id === input.provider));
    if (!matched) return;
    const status = typeof matched.status === 'number'
      ? matched.status
      : (typeof matched.statusCode === 'number' ? matched.statusCode : undefined);
    const code = typeof matched.code === 'string' ? matched.code.toUpperCase() : '';
    const rawMessage = typeof matched.message === 'string' ? matched.message : '';
    if (status === 429 || code === 'HTTP_429' || code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || code === 'RATE_LIMIT'
      || /\b(?:429|quota|rate[_\s-]?limit)\b/i.test(rawMessage)) {
      const isQuota = code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || /\bquota\b/i.test(rawMessage);
      throw new A2ADispatchRejectedError(
        429,
        isQuota ? 'ACCOUNT_QUOTA' : 'HTTP_429',
        isQuota ? 'quota' : 'http_429',
        `Provider "${input.provider}" is rate-limited or out of quota in host model catalog`,
      );
    }
    throw new A2ADispatchRejectedError(503, 'HTTP_503', 'http_5xx', `Provider "${input.provider}" is unavailable in host model catalog`);
  }

  /** Create a new session or restore an explicitly addressed session without changing its workspace or preset.
   * @param input Remote host directory, preset, and optional existing DSH session identity.
   * @returns The resolved DSH session and its durable workspace and preset.
   */
  async prepare(input: A2APrepareInput, options?: { signal: AbortSignal }): Promise<A2ATarget> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    let previous: SessionInspection | undefined;
    if (input.sessionId !== undefined) {
      try {
        previous = await inspectSession(this.ctx, input.sessionId as SessionId);
      } catch (error) {
        if (isMissingSession(error, input.sessionId)) throw sessionError('SESSION_NOT_FOUND', `Session ${input.sessionId} not found`);
        throw error;
      }
      signal?.throwIfAborted();
      if (previous == null) throw sessionError('SESSION_NOT_FOUND', `Session ${input.sessionId} not found`);
    }
    if (previous != null && previous.meta.id !== input.sessionId) throw sessionError('SESSION_CONFLICT', 'Existing session identity conflicts');
    const requestedCwd = input.cwd ?? previous?.meta.cwd ?? process.cwd();
    if (!isAbsolute(requestedCwd)) throw new Error('A2A cwd must be an absolute directory on the DSH host');
    const cwd = await realpath(requestedCwd);
    signal?.throwIfAborted();
    if (!(await stat(cwd)).isDirectory()) throw new Error('A2A cwd must point to a directory on the DSH host');
    signal?.throwIfAborted();
    const preflight = await this.preflight({ ...input.preflight, cwd });
    signal?.throwIfAborted();
    if (!preflight.ok) throw new A2APreflightError(preflight);
    const agentPreset = input.agentPreset ?? previous?.meta.agentPreset;
    if (input.sessionId !== undefined && previous != null) {
      if (previous.meta.cwd === undefined || await realpath(previous.meta.cwd) !== cwd) throw sessionError('SESSION_CONFLICT', 'Existing session cwd conflicts');
      if (input.agentPreset !== undefined && input.agentPreset !== previous.meta.agentPreset) throw sessionError('SESSION_CONFLICT', 'Existing session preset conflicts');
      // create() only reuses blank Sessions on current DSH; resolve the saved
      // identity directly so an active or completed context keeps its queue.
      const agent = await this.agent(input.sessionId as SessionId);
      signal?.throwIfAborted();
      if (agent.id !== input.sessionId || agent.session.id !== input.sessionId) throw sessionError('SESSION_CONFLICT', 'Existing session identity conflicts');
      if (agent.session.header.cwd === undefined || await realpath(agent.session.header.cwd) !== cwd) throw sessionError('SESSION_CONFLICT', 'Existing session cwd conflicts');
      signal?.throwIfAborted();
      if (agent.session.header.agentPreset !== previous.meta.agentPreset) throw sessionError('SESSION_CONFLICT', 'Existing session preset conflicts');
      await this.enforceSandbox(input, agent);
      signal?.throwIfAborted();
      await this.applyPathFence(input, agent, cwd, preflight);
      signal?.throwIfAborted();
      if (input.awaitOptions) {
        const optionCatalog = await this.probeOptionCatalog(agentPreset, cwd, signal);
        return { sessionId: input.sessionId, cwd, ...(agentPreset === undefined ? {} : { agentPreset }), preflight, optionCatalog };
      }
      if (agentPreset?.startsWith('oneagents-acp-') && input.acpOptions !== undefined) {
        this.sessions?.setTaskOptions?.(input.sessionId, input.acpOptions);
        return { sessionId: input.sessionId, cwd, agentPreset, preflight, acpOptions: input.acpOptions };
      }
      const modelCheck = input.provider === undefined ? undefined : await this.requireModel(input, agentPreset, signal);
      const selected = await this.selectModel(
        modelCheck ? { ...input, model: modelCheck.resolvedModel } : input,
        input.sessionId as SessionId,
        signal,
        modelCheck?.allowUnresolved ?? false,
      );
      return { sessionId: input.sessionId, cwd, ...(agentPreset === undefined ? {} : { agentPreset }), preflight, ...selected };
    }
    // A required fence must be provably mountable before any session is created,
    // so a missing service never leaves a half-initialised orphan Session behind.
    this.assertPathFenceMountedForCreate();
    // Reject an unknown model before a blank session is created for it.
    const modelCheck = input.awaitOptions || input.provider === undefined ? undefined : await this.requireModel(input, agentPreset, signal);
    const created = await this.ctx.sessionController.create({
      cwd,
      ...(agentPreset === undefined ? {} : { agentPreset }),
    });
    // Native create owns a durable blank session, not an ACP launch or prompt.
    // If its non-abortable host operation finishes late, do not restore or run it.
    signal?.throwIfAborted();
    const agent = await this.agent(created.sessionId);
    signal?.throwIfAborted();
    await this.enforceSandbox(input, agent);
    signal?.throwIfAborted();
    await this.applyPathFence(input, agent, cwd, preflight);
    signal?.throwIfAborted();
    if (input.awaitOptions) {
      const optionCatalog = await this.probeOptionCatalog(created.agentPreset ?? agentPreset, cwd, signal);
      return {
        sessionId: created.sessionId,
        cwd: agent.session.header.cwd ?? cwd,
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
        preflight,
        optionCatalog,
      };
    }
    if ((created.agentPreset ?? agentPreset)?.startsWith('oneagents-acp-') && input.acpOptions !== undefined) {
      this.sessions?.setTaskOptions?.(created.sessionId, input.acpOptions);
      return {
        sessionId: created.sessionId,
        cwd: agent.session.header.cwd ?? cwd,
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
        preflight,
        acpOptions: input.acpOptions,
      };
    }
    const selected = await this.selectModel(
      modelCheck ? { ...input, model: modelCheck.resolvedModel } : input,
      created.sessionId,
      signal,
      modelCheck?.allowUnresolved ?? false,
    );
    return {
      sessionId: created.sessionId,
      cwd: agent.session.header.cwd ?? cwd,
      ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
      preflight,
      ...selected,
    };
  }

  /** Probe the live option catalog (standard model catalog or ACP configOptions) without starting a prompt or minting a DreamMate token. */
  private async probeOptionCatalog(agentPreset: string | undefined, cwd: string, signal?: AbortSignal): Promise<A2AOptionCatalog> {
    if (agentPreset?.startsWith('oneagents-acp-')) {
      if (!this.sessions?.probeOptions) {
        throw Object.assign(new Error(`Host cannot probe ACP options for "${agentPreset}"`), { code: 'OPTION_UNAVAILABLE' });
      }
      return this.sessions.probeOptions({ agentPreset, cwd, signal });
    }
    const catalog = await this.modelCatalog();
    return {
      kind: 'standard',
      preset: agentPreset ?? 'standard',
      default: catalog.default,
      groups: catalog.groups,
    };
  }

  /**
   * Enforce `sandboxMode: 'read-only'` through the host's OS-level permission presets.
   *
   * Fail-closed by design: this backend never silently keeps a writable session. If the host does not
   * expose `permissionPresets.set`, or the preset call throws, the task is refused outright rather
   * than run with `workspace-write` while the caller believes it is read-only.
   * @param input Remote host requirements for this task.
   * @param agent The DSH agent whose session the preset applies to.
   */
  private async enforceSandbox(input: A2APrepareInput, agent: Agent): Promise<void> {
    if (input.sandboxMode !== 'read-only') return;
    // Structural access: a host without permission presets stays loadable, but cannot run read-only work.
    // `ctx.get()` is the service lookup and comes first: on a real Cordis proxy the plain property read
    // of an unregistered service can throw, which would escape this method's error contract.
    const record = this.ctx as unknown as {
      permissionPresets?: PermissionPresetsHost;
      get?: (name: string) => unknown;
    };
    let host: PermissionPresetsHost | undefined;
    let set: PermissionPresetsHost['set'] | undefined;
    try {
      host = (record.get?.('permissionPresets') ?? record.permissionPresets) as PermissionPresetsHost | undefined;
      set = host?.set;
    } catch {
      // A throwing lookup or property trap (including on `host.set`) means the host cannot prove the sandbox either.
      host = undefined;
      set = undefined;
    }
    if (typeof set !== 'function') {
      throw sessionError('SANDBOX_UNAVAILABLE', 'The DSH host cannot enforce a read-only sandbox; refusing to start a read-only task');
    }
    try {
      await set.call(host, agent.session, 'read-only');
    } catch (error) {
      throw Object.assign(sessionError('SANDBOX_UNAVAILABLE', 'The DSH host refused the read-only permission preset; refusing to start a read-only task'), { cause: error });
    }
  }

  /**
   * The host `pathFence` service, reached structurally.
   *
   * `ctx.get()` comes first for the same reason as {@link enforceSandbox}: on a
   * real Cordis proxy the plain property read of an unregistered service can
   * throw. A throwing lookup or property trap means "not mounted".
   */
  private pathFenceHost(): PathFenceHost | undefined {
    const record = this.ctx as unknown as { pathFence?: PathFenceHost; get?: (name: string) => unknown };
    try {
      return ((record.get?.('pathFence') ?? record.pathFence) as PathFenceHost | undefined) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Fail closed BEFORE a session is created when `requirePathFence` is set but the
   * host has not mounted a usable `pathFence` service. Reading `setPathBoundary` is
   * wrapped exactly like {@link enforceSandbox}: a throwing proxy read means the
   * service cannot be proven, which is `PATH_FENCE_UNAVAILABLE`. This runs before
   * `sessionController.create()`, so a missing service never leaves a
   * half-initialised orphan Session behind.
   */
  private assertPathFenceMountedForCreate(): void {
    if (this.pathFenceOptions.requirePathFence !== true) return;
    const host = this.pathFenceHost();
    let setBoundary: PathFenceHost['setPathBoundary'];
    try {
      setBoundary = host?.setPathBoundary;
    } catch (error) {
      throw Object.assign(
        sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH path-fence service cannot be read; refusing to start a task that requires the strict path boundary'),
        { cause: error },
      );
    }
    if (typeof setBoundary !== 'function') {
      throw sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH host mounts no path-fence service; refusing to start a task that requires the strict path boundary');
    }
  }

  /**
   * Read the already-folded fence of a reused session, best-effort.
   *
   * `host.getSessionFence` is optional. A missing method, a `null` state (a
   * brand-new session) or a throwing read is treated as "no existing state"; the
   * merge only ever widens the whitelists, so a failed read falls back to the
   * previous behaviour instead of aborting the task.
   */
  private readSessionFence(host: PathFenceHost | undefined, session: unknown): SessionFenceSnapshot {
    if (host === undefined) return {};
    let get: PathFenceHost['getSessionFence'];
    try {
      get = host.getSessionFence;
    } catch {
      // A throwing property read means the method is unreadable, which is the
      // same practical situation as a missing method: version skew (S-C).
      this.warnPathFenceVersionSkew();
      return {};
    }
    if (typeof get !== 'function') {
      // The host mounts `pathFence` but it predates `getSessionFence`: reused-session
      // fence state cannot be read, so a continuation may silently lose carry-forward
      // (S-C). Warn once so operators can spot the version skew.
      this.warnPathFenceVersionSkew();
      return {};
    }
    try {
      const snapshot = get.call(host, session);
      if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return {};
      return snapshot;
    } catch {
      return {};
    }
  }

  /** Record a declared directory the blacklist refuses, so the skip is never silent (S6). */
  private warnPathFenceSkip(path: string, reason: string): void {
    try {
      console.warn(`[oneagents-acp] path-fence: ${reason}: ${JSON.stringify(path)}`);
    } catch {
      // Diagnostics must never break the fence.
    }
  }

  /** Warn when the mounted `pathFence` service lacks `getSessionFence` (version skew, S-C). */
  private warnPathFenceVersionSkew(): void {
    try {
      console.warn('[oneagents-acp] path-fence: host pathFence service has no getSessionFence; reused-session fence state will not be read (possible version skew between @1agents/dsh-path-fence and this A2A backend)');
    } catch {
      // Diagnostics must never break the fence.
    }
  }

  /**
   * The per-session isolated temp dir of a `read-only` session, creating it on demand.
   *
   * A `read-only` A2A worker cannot write the workspace, `.git` or the shared temp
   * root, so it gets one private `os.tmpdir()/oneagents-ro-tmp-*` directory instead.
   * Reuse is preferred (this map, then the fence state the host reported) as long as
   * the directory still exists, so a follow-up turn of the same session keeps its
   * temp files and never creates a second dir.
   *
   * @param sessionId The DSH session the temp dir belongs to.
   * @param existing Folded fence state of a reused session (may carry a recorded dir).
   * @returns The canonical temp dir (mode `0700`, inside `realpath(os.tmpdir())`).
   */
  private isolatedTempDirFor(sessionId: string, existing: SessionFenceSnapshot): string {
    const recorded = this.readonlyTempDirs.get(sessionId)
      ?? (typeof existing.isolatedTempDir === 'string' ? existing.isolatedTempDir : undefined);
    if (recorded !== undefined && recorded.length > 0) {
      try {
        if (statSync(recorded).isDirectory()) {
          this.readonlyTempDirs.set(sessionId, recorded);
          return recorded;
        }
      } catch {
        // Gone (or unreadable): fall through and create a fresh dir.
      }
    }
    const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), READONLY_TEMP_PREFIX)));
    chmodSync(dir, 0o700);
    this.readonlyTempDirs.set(sessionId, dir);
    return dir;
  }

  /** Remove one session's isolated temp dir (safe no-op when it never had one). */
  private disposeReadonlyTempDir(sessionId: string): void {
    const dir = this.readonlyTempDirs.get(sessionId);
    if (dir === undefined) return;
    this.readonlyTempDirs.delete(sessionId);
    removeReadonlyTempDir(dir);
  }

  /**
   * Apply the strict 1A + 2A path fence to one A2A session (new or reused).
   *
   * Writes `boundary: 'strict'` for exactly this session, protects the main
   * repository working tree when `cwd` is a linked Git worktree, pre-approves the
   * task's declared directories for 3A, and grants the minimal `.git` / task
   * directories the worker actually needs. The boundary's workspace root is the
   * session's own `header.cwd`, which `prepare()` has already proven equals `cwd`.
   *
   * A host without the service keeps its previous behaviour (the fence is
   * optional); `requirePathFence` turns that into a fail-closed refusal. A host
   * that mounts it but cannot apply the boundary is refused — the backend never
   * silently keeps a writable A2A session while the caller believes it is fenced.
   *
   * Personal interactive sessions never reach this backend, so they stay
   * `standard` and untouched.
   *
   * @param input Remote host requirements for this task.
   * @param agent The DSH agent whose session receives the boundary.
   * @param cwd The canonical A2A workspace (`realpath` of the requested directory).
   * @param preflight The admitted preflight report (canonical task directories).
   */
  private async applyPathFence(input: A2APrepareInput, agent: Agent, cwd: string, preflight: A2APreflightReport): Promise<void> {
    const host = this.pathFenceHost();
    // The property read itself can throw on a real Cordis proxy; treat that exactly
    // like `enforceSandbox`, wrapping it as PATH_FENCE_UNAVAILABLE rather than
    // letting a bare proxy error escape.
    let setBoundary: PathFenceHost['setPathBoundary'];
    try {
      setBoundary = host?.setPathBoundary;
    } catch (error) {
      throw Object.assign(
        sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH path-fence service cannot be read; refusing to start a task that requires the strict path boundary'),
        { cause: error },
      );
    }
    if (typeof setBoundary !== 'function') {
      if (this.pathFenceOptions.requirePathFence === true) {
        throw sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH host mounts no path-fence service; refusing to start a task that requires the strict path boundary');
      }
      return;
    }
    const facts = await detectGitWorktree(cwd);
    // A reused session keeps whatever an earlier turn already fenced: read the
    // folded state so this round's whitelists are UNIONED with it. A continuation
    // that does not restate its preflight directories must never silently narrow
    // what the previous turn was allowed to reach.
    const existing = this.readSessionFence(host, agent.session);
    // A `read-only` task gets one private temp dir: it is the ONLY writable root of
    // its OS sandbox (`TMPDIR`), so it must exist before the boundary is written.
    // `workspace-write` (and every other mode) keeps the previous behaviour.
    const isolatedTempDir = input.sandboxMode === 'read-only'
      ? this.isolatedTempDirFor(agent.session.id, existing)
      : undefined;
    // The workspace itself (or a subtree of it) is never "protected": that would
    // deny the task its own files. A configured ancestor stays protected — 2A
    // re-allows the readable roots after the deny, so the workspace survives.
    const protectedRoots = uniquePathEntries([
      ...(facts.mainWorktreeRoot === undefined ? [] : [{ path: facts.mainWorktreeRoot }]),
      ...(this.pathFenceOptions.protectedProjectRoots ?? []).map((path) => ({ path: canonicalMaybe(path) })),
      ...(existing.protectedProjectRoots ?? []).map((path) => ({ path: canonicalMaybe(path) })),
    ])
      .map((entry) => entry.path)
      .filter((path) => !underOrEqual(path, cwd));
    // Declared task directories are pre-approved for non-escalating read-only 3A
    // requests; an admission allowlist should not require a human for plain reads.
    // The previous turn's pre-approvals are carried forward too.
    // P1: `input.preflight.readOnlyPaths` are owner-declared READ-ONLY host paths. Each is canonicalised
    // and kept AS DECLARED — a regular file is NOT widened to its containing directory, because
    // `grantRoot`/`assertSafeExtraRoot` already accepts a single file path and widening would expose its
    // siblings (e.g. `.env`). A read-only root may join the pre-approved allowlist ONLY after it clears
    // the host-path blacklist and every protected root; this list can never grant a write.
    const readOnlyPathRoots = new Set<string>();
    for (const declared of input.preflight?.readOnlyPaths ?? []) {
      if (typeof declared !== 'string' || declared.length === 0) continue;
      readOnlyPathRoots.add(canonicalMaybe(declared));
    }
    const grantableReadOnlyRoots = [...readOnlyPathRoots]
      .filter((path) => isGrantableExtraRoot(path) && !protectedRoots.some((root) => underOrEqual(path, root)));
    const allowedExtraRoots = [...new Set([
      ...(existing.allowedExtraRoots ?? []).map((path) => canonicalMaybe(path)),
      ...[preflight.jobDirectory, preflight.artifactSpace, preflight.rolePublication]
        .filter((path): path is string => typeof path === 'string'),
      ...(input.preflight?.allowedDirectories ?? []).map((path) => canonicalMaybe(path)),
      ...(this.pathFenceOptions.allowedExtraRoots ?? []).map((path) => canonicalMaybe(path)),
      ...grantableReadOnlyRoots,
    ])];
    try {
      setBoundary.call(host, agent.session, {
        boundary: 'strict',
        ...(allowedExtraRoots.length === 0 ? {} : { allowedExtraRoots }),
        ...(protectedRoots.length === 0 ? {} : { protectedProjectRoots: protectedRoots }),
        // Marks the boundary as inherited from the A2A dispatch, not a user choice.
        source: 'delegation',
        ...(isolatedTempDir === undefined ? {} : { isolatedTempDir }),
      });
    } catch (error) {
      throw Object.assign(sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH path-fence service refused the A2A strict boundary'), { cause: error });
    }
    let grantRoot: PathFenceHost['grantRoot'];
    try {
      grantRoot = host?.grantRoot;
    } catch (error) {
      throw Object.assign(
        sessionError('PATH_FENCE_UNAVAILABLE', 'The DSH path-fence service cannot be read; refusing to start a task that requires the strict path boundary'),
        { cause: error },
      );
    }
    if (typeof grantRoot !== 'function') return;
    const candidates = uniquePathEntries([
      ...facts.grants,
      ...[preflight.jobDirectory, preflight.artifactSpace, preflight.rolePublication]
        .filter((path): path is string => typeof path === 'string')
        .map((path) => ({ path, access: 'rw' as const, source: 'delegation' as const, reason: 'A2A task directory' })),
      // P1: owner-declared `readOnlyPaths` are ALWAYS `ro` and always a delegation grant; only the
      // already-filtered grantable set is used, so a blacklisted/protected path never even becomes a
      // grant candidate and can never be widened to `rw`.
      ...grantableReadOnlyRoots.map((path) => ({ path, access: 'ro' as const, source: 'delegation' as const, reason: 'A2A read-only path' })),
    ])
      // A `read-only` session must NEVER hold a writable grant: every candidate,
      // including the worktree `.git` and the declared task directories, is
      // downgraded to `ro` so 2A can never write them either.
      .map((entry) => (input.sandboxMode === 'read-only' ? { ...entry, access: 'ro' as const } : entry))
      // Roots already inside the workspace are writable by the boundary itself.
      .filter((entry) => !underOrEqual(entry.path, cwd))
      // A worktree `.git` grant legitimately lives under the protected main root;
      // every other grant must stay clear of it.
      .filter((entry) => entry.source === 'worktree' || !protectedRoots.some((root) => underOrEqual(entry.path, root)));
    // Every grant also has to clear the host-path blacklist. A declared directory the
    // blacklist refuses is logged, never silently dropped (S6).
    const grants = candidates.filter((entry) => {
      if (isGrantableExtraRoot(entry.path)) return true;
      this.warnPathFenceSkip(entry.path, 'refused by the host-path blacklist before grant');
      return false;
    });
    const existingRoots = indexRoots(existing.extraRoots);
    for (const entry of grants) {
      const key = grantKey(entry.path);
      const prior = existingRoots.get(key);
      if (prior !== undefined) {
        // A human 3A approval is authoritative: never overwrite its source or
        // upgrade/downgrade its access from a delegation/worktree grant.
        if (prior.source === 'approval') continue;
        // Skip a grant the session already holds at sufficient access so re-running
        // prepare() never piles duplicate `oneagents/sandbox-roots` events.
        if (accessRank(prior.access) >= accessRank(entry.access)) continue;
      }
      try {
        grantRoot.call(host, agent.session, {
          path: entry.path,
          access: entry.access,
          source: entry.source,
          ...('reason' in entry && entry.reason !== undefined ? { reason: entry.reason } : {}),
        });
        // Track it so a later duplicate candidate in this same round is skipped.
        existingRoots.set(key, { access: entry.access, source: entry.source });
      } catch (error) {
        // The service enforces the full blacklist (`assertSafeExtraRoot`). A
        // PATH_UNSAFE refusal of a declared directory is recorded and skipped so
        // the rest of the fence still applies; any other refusal is fail-closed.
        if (isPathUnsafeError(error)) {
          this.warnPathFenceSkip(entry.path, 'refused by the path-fence blacklist (PATH_UNSAFE)');
          continue;
        }
        throw Object.assign(
          sessionError('PATH_FENCE_UNAVAILABLE', `The DSH path-fence service refused the A2A grant for ${JSON.stringify(entry.path)}`),
          { cause: error },
        );
      }
    }
  }

  /**
   * Standard presets only. A catalog hit or the host's current default route is accepted.
   * Routing groups and slash model ids may fail exact-model resolution and are still recorded,
   * which is how a new session keeps magpie/group/daily-choice when the caller omits both fields.
   * @returns Whether exact resolveCallConfig may fail without rejecting the route.
   */
  private async requireModel(input: A2APrepareInput, agentPreset: string | undefined, signal?: AbortSignal): Promise<{ allowUnresolved: boolean; resolvedModel: string }> {
    if (agentPreset?.startsWith('oneagents-acp-')) throw sessionError('MODEL_SELECTION_UNSUPPORTED', 'provider and model apply only to standard presets');
    const requested: ModelRoute = { provider: input.provider!, model: input.model! };
    let catalog: unknown;
    try { catalog = await this.ctx.modelController.catalog(); }
    catch { catalog = undefined; }
    signal?.throwIfAborted();
    const groups = modelGroups(catalog);
    const providerGroup = groups.find(group => group.id === requested.provider);
    const match = providerGroup ? resolveCatalogModelMatch(providerGroup.models, requested.model) : undefined;
    const fallback = hostDefault(this.ctx, catalog);
    if (!match && !sameRoute(fallback, requested)) {
      throw unknownRoute(requested.provider, requested.model, groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`)));
    }
    const resolvedModel = match ? match.id : requested.model;
    const namedGroup = typeof match?.name === 'string' && /routing group/i.test(match.name);
    // A concrete catalog model that declares efforts must accept the caller's effort. A routing group or a
    // model without declared efforts must never block a request just because it names one.
    if (input.reasoning !== undefined && match && !namedGroup) {
      const efforts = modelEfforts(catalog, requested.provider, resolvedModel);
      if (efforts && !efforts.includes(input.reasoning)) {
        throw sessionError('MODEL_UNAVAILABLE', `Unknown reasoning effort "${input.reasoning}" for ${requested.provider}/${resolvedModel}. Available: ${efforts.join(', ')}`);
      }
    }
    // Slash ids are opaque routes. Exact adapter lookup treats some of them as missing models
    // even though the session default runs them unchanged.
    const allowUnresolved = namedGroup || resolvedModel.startsWith('group/') || resolvedModel.includes('/') || (!match && sameRoute(fallback, requested));
    return { allowUnresolved, resolvedModel };
  }

  /** Install the requested model before the first prompt and return what DSH resolved. Omitted fields leave the session unchanged. */
  private async selectModel(input: A2APrepareInput, sessionId: SessionId, signal?: AbortSignal, allowUnresolved = false): Promise<{ provider?: string; model?: string; reasoning?: string }> {
    if (input.provider === undefined || input.model === undefined) return {};
    let selected: { provider: string; model: string; reasoningEffort?: string } = {
      provider: input.provider, model: input.model,
      ...(input.reasoning ? { reasoningEffort: input.reasoning } : {}),
    };
    try {
      const agent = await this.agent(sessionId);
      // sessionController.selectModel also saves the choice as the host's default model.
      // A task only chooses for its own session, so current DSH selects on the agent directly.
      const model = modelSelectionOf(agent);
      if (model) {
        if (this.ctx.llm.resolveCallConfig) {
          try { await this.ctx.llm.resolveCallConfig({ provider: selected.provider, model: selected.model }); }
          catch (error) { if (!allowUnresolved) throw error; }
        }
        model.select(selected);
      } else ({ selected } = await this.ctx.sessionController.selectModel({ sessionId, ...selected }));
    }
    catch (error) { throw Object.assign(sessionError('MODEL_UNAVAILABLE', `DSH did not select ${input.provider}/${input.model}`), { cause: error }); }
    signal?.throwIfAborted();
    return { provider: selected.provider, model: selected.model,
      ...(input.reasoning ? { reasoning: selected.reasoningEffort ?? input.reasoning } : {}) };
  }

  /** Admit one identified queued prompt and wait only for its own turn, independent of the HTTP connection.
   * @param target Previously prepared DSH session.
   * @param prompt Plain-text A2A message content.
   * @param options Task-owned request identity and cancellation signal.
   * @returns The exact turn's ending and its final assistant text.
   */
  async run(target: A2ATarget, prompt: string, options: { requestId: string; signal: AbortSignal; beforeStart?: (signal?: AbortSignal) => Promise<void>; onCapacity?: (pending: { code: 'CAPACITY_PENDING'; position: number; waitedMs: number } | undefined) => void; execution?: A2AExecutionRef }): Promise<A2ARunResult> {
    options.signal.throwIfAborted();
    // S2: a request identity may be retried after a canceled or failed turn that had already recorded
    // a sample. Drop any leftover first, so this turn can never be credited with another turn's usage.
    clearHostUsage(options.requestId);
    const queuedAbort = Promise.withResolvers<A2ARunResult>();
    const abort = (): void => { queuedAbort.reject(options.signal.reason); };
    options.signal.addEventListener('abort', abort, { once: true });
    const operation = (this.executions.get(target.sessionId) ?? Promise.resolve()).then(() => {
      options.signal.removeEventListener('abort', abort);
      options.signal.throwIfAborted();
      return this.execute(target, prompt, options);
    });
    const tail = operation.then(() => undefined, () => undefined);
    this.executions.set(target.sessionId, tail);
    void tail.then(() => { if (this.executions.get(target.sessionId) === tail) this.executions.delete(target.sessionId); });
    try { return await Promise.race([operation, queuedAbort.promise]); }
    finally { options.signal.removeEventListener('abort', abort); }
  }

  private async execute(target: A2ATarget, prompt: string, options: { requestId: string; signal: AbortSignal; beforeStart?: (signal?: AbortSignal) => Promise<void>; onCapacity?: (pending: { code: 'CAPACITY_PENDING'; position: number; waitedMs: number } | undefined) => void; execution?: A2AExecutionRef }): Promise<A2ARunResult> {
    const agent = await this.agent(target.sessionId as SessionId);
    options.signal.throwIfAborted();
    const completion = Promise.withResolvers<A2ARunResult>();
    const startupAbort = new AbortController();
    const startupSignal = AbortSignal.any([options.signal, startupAbort.signal]);
    const listeners: (() => void)[] = [];
    let messageId: MessageId | undefined;
    let turn: number | undefined;
    let text = '';
    let finalAnswerExpected = false;
    let authoritativeAnswer = false;
    let hadToolActivity = false;
    const pendingTools = new Map<string, string>();
    let settled = false;
    /** The failure facts of this turn's own error event, when the host published one. */
    let turnFailure: unknown;
    const owns = (message: UserMessage): boolean => {
      // `source` is host-owned and untyped from the plugin's perspective.
      const source = message.source as { kind?: unknown; rpcId?: unknown } | undefined;
      return source?.kind === 'user' && source.rpcId === options.requestId;
    };
    const settle = (result: A2ARunResult): void => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener('abort', cancel);
      completion.resolve(result);
    };
    const finishTurn = (reason: TurnEndReason): void => {
      const restoreMethod = readSessionRestore(agent.id);
      if (restoreMethod) Object.assign(target, { resumed: true, restoreMethod });
      const start = agent.session.snapshotEvents().findLast(event => event.type === 'turn/start' && event.data.turn === turn);
      let diagnostic;
      try { diagnostic = this.diagnostics?.find(agent.id, options.requestId, turn, start?.seq); }
      catch { /* A stopping storage provider cannot supply durable diagnostics. */ }
      // PR-T2/PR-T4: the host's own usage for this turn reaches the result-metadata builder by TWO
      // independent paths.
      //
      //   a) DIRECT — attached to the returned `A2ARunResult.usage`. This is the primary channel: it
      //      cannot be split by module identity, so it still works when a hot-reloaded DSH process
      //      holds two instances of the plugin while `executor.js` reads a third.
      //   b) SIDE CHANNEL — `recordHostUsage`, kept for older executors that only know the slot. The
      //      slot now lives on `globalThis[Symbol.for(...)]`, so even that path is shared process-wide.
      //
      // Sampling stays fail-open: a host without the events, a throwing snapshot or an unusable sample
      // records nothing and the task still settles with `usage` absent — never a fabricated zero.
      let usage: A2AHostUsage | undefined;
      try { usage = hostUsageOf(agent.session.snapshotEvents(), turn); }
      catch { usage = undefined; }
      try { recordHostUsage(options.requestId, usage); }
      catch { /* telemetry must never block the business result */ }
      const outcome = resultOf(reason, text, finalAnswerExpected, options.requestId, diagnostic, turnFailure, hadToolActivity);
      const backgroundTasksPending = outcome.outcome === 'completed' && pendingTools.size > 0;
      settle({
        ...outcome,
        ...(backgroundTasksPending ? { backgroundTasksPending: true } : {}),
        ...(usage ? { usage } : {}),
      });
    };
    const cancel = (): void => {
      if (settled) return;
      if (turn !== undefined) {
        agent.cancel({ kind: 'user' }, { keepInbox: true });
        // Root shutdown can remove event subscriptions before the final turn is
        // published. The public idle barrier still drains that exact activity.
        void agent.whenIdle().then(() => {
          if (settled) return;
          const ended = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end' && event.data.turn === turn);
          if (ended?.type === 'turn/end') finishTurn(ended.data.reason);
          else settle({ outcome: 'failed', text, failureReason: 'disposed',
            error: toSafeError(undefined, { origin: 'dsh', operationId: options.requestId, outcomeUnknown: true }) });
        }, () => {
          settle({ outcome: 'failed', text, failureReason: 'disposed',
            error: toSafeError(undefined, { origin: 'dsh', operationId: options.requestId, outcomeUnknown: true }) });
        });
      } else if (messageId !== undefined && agent.inbox.remove(messageId)) {
        settle({ outcome: 'failed', text, failureReason: 'discarded',
          error: toSafeError(new DOMException('ACP execution cancelled.', 'AbortError'),
            { origin: 'dsh', operationId: options.requestId, outcomeUnknown: false }) });
      }
    };
    // The session owns these temporary listeners until its turn settles. Plugin
    // unloading removes plugin effects concurrently with the server's cancel/drain.
    listeners.push(agent.ctx.on('agent/inbox/inserted', event => {
      if (event.agent !== agent || !owns(event.message)) return;
      messageId = event.message.id;
      if (options.signal.aborted) cancel();
    }));
    listeners.push(agent.ctx.on('agent/inbox/claimed', event => {
      if (event.agent !== agent || !owns(event.message)) return;
      messageId = undefined;
      turn = event.turn;
      turnFailure = undefined;
      hadToolActivity = false;
      pendingTools.clear();
      if (options.signal.aborted) cancel();
    }));
    listeners.push(agent.ctx.on('agent/inbox/discarded', event => {
      if (event.agent === agent && owns(event.message)) {
        settle({ outcome: 'failed', text, failureReason: 'discarded', detail: 'DSH discarded the queued task before execution',
          ...(options.signal.aborted ? { error: toSafeError(new DOMException('ACP execution cancelled.', 'AbortError'),
            { origin: 'dsh', operationId: options.requestId, outcomeUnknown: false }) } : {}) });
      }
    }));
    listeners.push(agent.ctx.on('agent/disposed', event => {
      if (event.agent === agent) {
        settle({ outcome: 'failed', text, failureReason: 'disposed', detail: 'DSH session was disposed before the task finished',
          error: toSafeError(undefined, { origin: 'dsh', operationId: options.requestId, outcomeUnknown: turn !== undefined }) });
        startupAbort.abort(new Error('DSH session was disposed before startup'));
      }
    }));
    listeners.push(agent.ctx.on('agent/error', event => {
      // DSH reports the live failure of a turn here. The turn reason stays
      // authoritative; this only names a cause when the reason carries none.
      if (event.agent !== agent || event.turn !== turn) return;
      turnFailure = event.error;
    }));
    listeners.push(agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session || turn === undefined) return;
      if (event.type === 'assistant/message' && event.data.turn === turn) {
        if (hasToolActivity(event.data.message.content, turn)) hadToolActivity = true;
        updatePendingAcpTools(event.data.message.content, turn, pendingTools);
        const next = answerOf(event.data.message.content, turn);
        if (next.authoritative) { text = next.text; authoritativeAnswer = true; finalAnswerExpected = true; }
        else if (!authoritativeAnswer && next.phased) { text = next.text; finalAnswerExpected = true; }
        else if (!finalAnswerExpected && next.text.length > 0) text = next.text;
      } else if (event.type === 'turn/end' && event.data.turn === turn) {
        finishTurn(event.data.reason);
      }
    }));
    options.signal.addEventListener('abort', cancel, { once: true });
    let capacityTimer: ReturnType<typeof setTimeout> | undefined;
    if (options.onCapacity && target.agentPreset?.startsWith('oneagents-acp-')) {
      const tick = (): void => {
        const pending = readProcessCapacity(target.sessionId);
        if (pending) options.onCapacity?.({ code: 'CAPACITY_PENDING', position: pending.position, waitedMs: pending.waitedMs });
        else if (consumeProcessReady(target.sessionId)) options.onCapacity?.(undefined);
        capacityTimer = setTimeout(tick, 50);
        capacityTimer.unref?.();
      };
      tick();
    }
    const classifyOutcome = (res: A2ARunResult): 'completed' | 'failed' | 'canceled' | 'input-required' =>
      res.failureReason === 'aborted' || res.failureReason === 'discarded' ? 'canceled' : res.outcome;
    let runOutcome: 'completed' | 'failed' | 'canceled' | 'input-required' = 'failed';
    let runFailureReason: string | undefined;
    try {
      if (options.execution) {
        bindA2AExecution(target.sessionId, {
          ...options.execution,
          traceId: options.execution.traceId ?? options.execution.jobId,
          ...(target.roleId && !options.execution.roleId ? { roleId: target.roleId } : {}),
          ...(target.cwd && !options.execution.projectRoot ? { projectRoot: target.cwd } : {}),
        });
      }
      // Recheck after event registration; cancellation can arrive during Agent restoration.
      options.signal.throwIfAborted();
      // Native user turns do not share this backend's execution map.
      try {
        if (options.beforeStart) await waitForIdle(agent, startupSignal);
        await options.beforeStart?.(startupSignal);
      } catch (error) {
        if (settled) {
          const res = await completion.promise;
          runOutcome = classifyOutcome(res);
          runFailureReason = res.failureReason;
          return res;
        }
        if (options.signal.aborted) { runOutcome = 'canceled'; runFailureReason = 'aborted'; }
        throw error;
      }
      if (settled) {
        const res = await completion.promise;
        runOutcome = classifyOutcome(res);
        runFailureReason = res.failureReason;
        return res;
      }
      options.signal.throwIfAborted();
      await this.ctx.sessionController.prompt({
        requestId: options.requestId as SessionRequestId,
        sessionId: agent.id,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, options.signal);
      if (options.signal.aborted) cancel();
      const res = await completion.promise;
      runOutcome = classifyOutcome(res);
      runFailureReason = res.failureReason;
      return res;
    } catch (error) {
      if (options.signal.aborted) { runOutcome = 'canceled'; runFailureReason = 'aborted'; }
      throw error;
    } finally {
      if (capacityTimer) clearTimeout(capacityTimer);
      if (options.execution) {
        unbindA2AExecution(target.sessionId, options.execution);
        await this.onJobTerminal(options.execution.jobId, runOutcome, runFailureReason ? `a2a_${runFailureReason}` : undefined);
      }
      options.signal.removeEventListener('abort', cancel);
      for (const dispose of listeners.reverse()) dispose();
    }
  }

  async onJobTerminal(jobId: string, outcome: 'completed' | 'failed' | 'canceled' | 'input-required', reason?: string): Promise<void> {
    if (outcome === 'input-required') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        revokeDreamMateJobToken(this.ctx, jobId, outcome, reason),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, 2000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async agent(sessionId: SessionId): Promise<Agent> {
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved) throw resolved.error;
    return resolved.agent;
  }
}

/**
 * Extract the final assistant answer for a completed human-authored turn in an A2A-managed DSH session.
 * Returns undefined when the turn was dispatched by A2A (`rpcId` starting with `a2a-`), was not initiated
 * by a human user (`source.kind === 'user'`), or produced no non-empty assistant text.
 */
export function extractManualRecoverySummary(events: readonly SessionEvent[], turn: number): string | undefined {
  let startIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'turn/start' && ev.data.turn === turn) { startIndex = i; break; }
  }
  let humanInitiated = false;
  let a2aInitiated = false;
  let text = '';
  let authoritativeAnswer = false;
  let finalAnswerExpected = false;
  for (let i = Math.max(0, startIndex); i < events.length; i++) {
    const ev = events[i];
    if (!ev) continue;
    if (startIndex >= 0 && i > startIndex && ev.type === 'turn/start') break;
    if (ev.type === 'user/message') {
      const source = (ev.data as { source?: { kind?: unknown; rpcId?: unknown } }).source;
      if (source?.kind === 'user') {
        if (typeof source.rpcId === 'string' && source.rpcId.startsWith('a2a-')) a2aInitiated = true;
        else humanInitiated = true;
      }
    } else if (ev.type === 'assistant/message' && ev.data.turn === turn) {
      const next = answerOf(ev.data.message.content, turn);
      if (next.authoritative) { text = next.text; authoritativeAnswer = true; finalAnswerExpected = true; }
      else if (!authoritativeAnswer && next.phased) { text = next.text; finalAnswerExpected = true; }
      else if (!finalAnswerExpected && next.text.length > 0) text = next.text;
    } else if (ev.type === 'turn/end' && ev.data.turn === turn) {
      break;
    }
  }
  if (!humanInitiated || a2aInitiated) return undefined;
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 60_000) : undefined;
}

export interface ManualRecoveryObserverDeps {
  getHost: () => { sessionTask: (sessionId: string) => { state: string; running: boolean } | undefined } | undefined;
  recoverFailed: (sessionId: string, summary: string) => Promise<unknown>;
  hasActiveA2AExecution?: (sessionId: string) => boolean;
}

/**
 * Observe `session/event` on the DSH host: when a human manually retries a failed A2A child session and
 * the turn completes with a non-empty answer, automatically sync the result back to the A2A task and
 * trigger gateway refresh / parent notification.
 */
export function installA2AManualRecoveryObserver(ctx: Context, deps: ManualRecoveryObserverDeps): () => void {
  const handled = new Set<string>();
  const inFlight = new Set<string>();
  return ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    if (event.data.reason?.kind !== 'completed') return;
    const host = deps.getHost();
    if (!host) return;
    const sessionId = session.id;
    if (deps.hasActiveA2AExecution?.(sessionId)) return;
    const turn = event.data.turn;
    const key = `${sessionId}:${turn}`;
    if (handled.has(key) || inFlight.has(key)) return;
    let info: { state: string; running: boolean } | undefined;
    try { info = host.sessionTask(sessionId); } catch { return; }
    if (!info || info.running || info.state !== 'TASK_STATE_FAILED') return;
    let events: readonly SessionEvent[];
    try { events = session.snapshotEvents(); } catch { return; }
    const summary = extractManualRecoverySummary(events, turn);
    if (!summary) return;
    inFlight.add(key);
    void deps.recoverFailed(sessionId, summary)
      .then(() => {
        handled.add(key);
        if (handled.size > 512) {
          const oldest = handled.values().next().value;
          if (oldest !== undefined) handled.delete(oldest);
        }
      })
      .catch(error => {
        console.warn(`oneagents-acp: auto-sync failed for manually retried A2A session ${sessionId} (turn ${turn}):`, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        inFlight.delete(key);
      });
  });
}
