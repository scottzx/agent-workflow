/**
 * Path normalization, 1A boundary checks, the high-risk host-path blacklist, the
 * allow-root derivations, and Git worktree minimal authorization.
 *
 * @module @1agents/dsh-path-fence/roots
 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { PathFenceError } from './types.js';
import type { AccessMode, FenceRoot, PathFencePolicy } from './types.js';

/** Reject any path carrying a NUL byte (all filesystem APIs truncate there). */
function assertNoNul(path: string, label = 'path'): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new PathFenceError('PATH_INVALID', `${label} must be a non-empty string`);
  }
  if (path.includes('\0')) {
    throw new PathFenceError('PATH_INVALID', `${label} must not contain NUL bytes`);
  }
}

/** The effective home directory, honoring an explicit HOME override. */
function homeDir(): string {
  const fromEnv = process.env.HOME;
  const raw = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : homedir();
  return canonicalizePath(raw);
}

/** Strip a trailing separator except for the filesystem root. */
function stripTrailingSep(path: string): string {
  if (path.length > 1 && path.endsWith(sep)) return path.slice(0, -1);
  return path;
}

/**
 * Canonicalize `targetPath` to a fully resolved absolute path.
 *
 * Relative paths resolve against `baseDir` (default `process.cwd()`). The
 * existing part of the path is passed through `realpathSync.native`; a path that
 * does not exist yet is resolved by locating its deepest existing ancestor,
 * resolving that ancestor, then re-joining the not-yet-created tail. This closes
 * `../..` traversal and symlink escape for both existing and to-be-created paths.
 *
 * @throws {PathFenceError} `PATH_INVALID` for an empty path or one with NUL bytes.
 */
export function canonicalizePath(targetPath: string, baseDir?: string): string {
  assertNoNul(targetPath);
  const base = baseDir !== undefined ? resolve(baseDir) : process.cwd();
  const absolute = isAbsolute(targetPath) ? resolve(targetPath) : resolve(base, targetPath);
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      // Move one component up and remember the not-yet-existing tail component.
    }
    const parent = dirname(current);
    if (parent === current) {
      // Reached the root and still cannot resolve: fall back to the lexical path.
      return absolute;
    }
    tail.unshift(basename(current));
    current = parent;
  }
}

/** Whether `child` equals `parent` or lives underneath it (lexical, canonical inputs). */
function withinOrEqual(child: string, parent: string): boolean {
  const c = stripTrailingSep(child);
  const p = stripTrailingSep(parent);
  if (c === p) return true;
  if (p === sep || p === '') return c.startsWith(sep);
  return c.startsWith(`${p}${sep}`);
}

/**
 * Strict boundary prefix match: is `canonicalTarget` under `canonicalRoot`?
 *
 * Uses a separator-aware prefix check (so `/tmp/foo2` never matches `/tmp/foo`)
 * and falls back to a dev+inode ancestor walk so an equivalent directory reached
 * through a bind/hard-link aliasing cannot slip past the prefix test.
 */
export function isPathUnder(canonicalTarget: string, canonicalRoot: string): boolean {
  if (withinOrEqual(canonicalTarget, canonicalRoot)) return true;
  try {
    const rootStat = statSync(canonicalRoot);
    if (!rootStat.isDirectory()) return false;
    let current = stripTrailingSep(canonicalTarget);
    for (;;) {
      try {
        const st = statSync(current);
        if (st.dev === rootStat.dev && st.ino === rootStat.ino) return true;
      } catch {
        // A missing component cannot be the root; keep walking up.
      }
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  } catch {
    return false;
  }
}

/** The canonical spellings that must never be granted, nor have any parent granted. */
function sensitiveAncestorPaths(): string[] {
  const home = homeDir();
  return dedupePaths(
    [
      '/',
      '/etc',
      '/System',
      '/Library',
      '/usr',
      '/bin',
      '/sbin',
      '/var/run/docker.sock',
      '/run/docker.sock',
      '/Users',
      home,
      join(home, '.ssh'),
      join(home, '.aws'),
      join(home, '.gnupg'),
      join(home, '.dsh'),
      join(home, '.dsh', '.credentials.yaml'),
      join(home, '.config', '1agents'),
    ].map((path) => canonicalizeMaybe(path)),
  );
}

/** Directories whose descendants are also forbidden (granting a child is still unsafe). */
function sensitiveSubtreePaths(): string[] {
  const home = homeDir();
  return dedupePaths(
    [
      '/etc',
      '/System',
      '/Library',
      '/usr',
      '/bin',
      '/sbin',
      '/var/run/docker.sock',
      '/run/docker.sock',
      join(home, '.ssh'),
      join(home, '.aws'),
      join(home, '.gnupg'),
      join(home, '.dsh'),
      join(home, '.config', '1agents'),
    ].map((path) => canonicalizeMaybe(path)),
  );
}

function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const key = stripTrailingSep(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** Canonicalize a blacklist entry lazily, tolerating paths that do not exist. */
function canonicalizeMaybe(path: string): string {
  try {
    return canonicalizePath(path);
  } catch {
    return stripTrailingSep(path);
  }
}

/**
 * Fail closed when a directory is too sensitive to expose through `add-dir` /
 * `grantRoot`.
 *
 * Rejects:
 * - granting a protected path itself or ANY of its parents (`/`, `/Users`,
 *   `$HOME`, `/etc`, ...), and
 * - granting a descendant of a leaf sensitive directory (`~/.ssh/**`,
 *   `~/.dsh/**`, `/etc/**`, a docker socket, ...).
 *
 * @throws {PathFenceError} `PATH_UNSAFE` describing why the grant is refused.
 */
export function assertSafeExtraRoot(targetPath: string, baseDir?: string): string {
  const canonical = canonicalizePath(targetPath, baseDir);
  const candidates = [canonical, canonicalizeMaybe(canonical)];
  for (const target of candidates) {
    for (const sensitive of sensitiveAncestorPaths()) {
      // Granting `sensitive` or one of its ancestors is refused.
      if (withinOrEqual(sensitive, target)) {
        throw new PathFenceError(
          'PATH_UNSAFE',
          `refusing to grant ${JSON.stringify(canonical)}: it is (or contains) the protected host path ${JSON.stringify(sensitive)}`,
        );
      }
    }
    for (const sensitive of sensitiveSubtreePaths()) {
      // A path inside a leaf sensitive directory is refused as well.
      if (withinOrEqual(target, sensitive)) {
        throw new PathFenceError(
          'PATH_UNSAFE',
          `refusing to grant ${JSON.stringify(canonical)}: it lives inside the protected host path ${JSON.stringify(sensitive)}`,
        );
      }
    }
  }
  return canonical;
}

/** Whether a path is an existing directory (used by the 3A directory tool). */
export function isExistingDirectory(canonicalPath: string): boolean {
  try {
    const st = statSync(canonicalPath);
    if (!st.isDirectory()) return false;
    accessSync(canonicalPath, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The platform temp roots this plugin always grants (canonical, deduped). */
function tempRoots(policy: PathFencePolicy): string[] {
  const extra = policy.tempRoots ?? ['/tmp', tmpdir()];
  return dedupePaths(extra.map((root) => canonicalizeMaybe(root)));
}

/**
 * Every root a confined execution may WRITE under.
 *
 * `read-only` allows nothing; `workspace-write` allows the workspace root, the
 * read-write extra roots, `/tmp` and the per-user platform temp directory.
 * `danger-full-access` is not confined, so this returns an empty list (callers
 * treat full access as unrestricted before deriving roots).
 */
export function deriveWritableRoots(policy: PathFencePolicy): string[] {
  if (policy.mode !== 'workspace-write') return [];
  const roots: string[] = [canonicalizeMaybe(policy.workspaceRoot)];
  for (const root of policy.extraRoots ?? []) {
    if (root.access === 'rw') roots.push(canonicalizeMaybe(root.path));
  }
  roots.push(...tempRoots(policy));
  return dedupePaths(roots);
}

/**
 * Every root a confined execution may READ under.
 *
 * `read-only` and `workspace-write` both allow the workspace root, read-only and
 * read-write extra roots, `/tmp` and the platform temp directory.
 */
export function deriveReadableRoots(policy: PathFencePolicy): string[] {
  const roots: string[] = [canonicalizeMaybe(policy.workspaceRoot)];
  for (const root of policy.extraRoots ?? []) {
    roots.push(canonicalizeMaybe(root.path));
  }
  roots.push(...tempRoots(policy));
  return dedupePaths(roots);
}

/** The writable roots including read-write Git worktree grants (used by 2A). */
export function sandboxWritableRoots(policy: PathFencePolicy): string[] {
  const roots = deriveWritableRoots(policy);
  for (const grant of policy.worktreeGrants ?? []) {
    if (grant.access === 'rw') roots.push(canonicalizeMaybe(grant.path));
  }
  return dedupePaths(roots);
}

/** The readable roots including all Git worktree grants (used by 2A read isolation). */
export function sandboxReadableRoots(policy: PathFencePolicy): string[] {
  const roots = deriveReadableRoots(policy);
  for (const grant of policy.worktreeGrants ?? []) {
    roots.push(canonicalizeMaybe(grant.path));
  }
  return dedupePaths(roots);
}

/** Structured result of a 1A path check. */
export type ToolPathAccessResult =
  | { allowed: true; canonicalPath: string }
  | {
      allowed: false;
      code: 'PATH_OUT_OF_BOUNDARY' | 'PATH_INVALID';
      reason: string;
      hint: string;
      canonicalPath?: string;
    };

/** Input for {@link checkToolPathAccess}. */
export interface ToolPathAccessInput {
  requestedPath: string;
  cwd: string;
  kind: 'read' | 'write';
  policy: PathFencePolicy;
}

/** The actionable guidance appended to every boundary denial. */
export const PATH_BOUNDARY_HINT =
  'Only the current workspace (prefer a relative path), an authorized add-dir directory, or /tmp is allowed. To work across directories, call request_directory_access to request access.';

function boundaryReason(kind: 'read' | 'write'): string {
  return `The requested path is outside the ${kind} boundary.`;
}

/**
 * 1A check: may a tool read/write `requestedPath` under the given policy?
 *
 * Relative and absolute paths whose canonical form lands in an allowed root are
 * permitted. Out-of-boundary absolute paths, `../..` traversal and symlink
 * escapes are rejected with a structured, actionable reason. `danger-full-access`
 * is not confined and always passes.
 */
export function checkToolPathAccess(input: ToolPathAccessInput): ToolPathAccessResult {
  const { requestedPath, cwd, kind, policy } = input;
  if (policy.mode === 'danger-full-access') {
    try {
      return { allowed: true, canonicalPath: canonicalizePath(requestedPath, cwd) };
    } catch {
      return { allowed: true, canonicalPath: resolve(cwd, requestedPath) };
    }
  }
  let canonical: string;
  try {
    canonical = canonicalizePath(requestedPath, cwd);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { allowed: false, code: 'PATH_INVALID', reason, hint: PATH_BOUNDARY_HINT };
  }
  const roots = kind === 'write' ? deriveWritableRoots(policy) : deriveReadableRoots(policy);
  for (const root of roots) {
    if (isPathUnder(canonical, root)) return { allowed: true, canonicalPath: canonical };
  }
  return {
    allowed: false,
    code: 'PATH_OUT_OF_BOUNDARY',
    reason: boundaryReason(kind),
    hint: PATH_BOUNDARY_HINT,
    canonicalPath: canonical,
  };
}

/**
 * Derive the minimal Git worktree grants for `cwd`.
 *
 * When `<cwd>/.git` is a regular file starting with `gitdir: <dir>`, the resolved
 * git directory gets read-write access and the shared common directory's
 * `objects`, `refs`, `info`, `packed-refs`, `HEAD` and `config` get read-only
 * access. The main repository's working tree root is NEVER granted.
 *
 * @returns the grants, or `[]` when `cwd` is not a linked worktree.
 */
export function detectWorktreeGitGrants(cwd: string): FenceRoot[] {
  const canonicalCwd = canonicalizePath(cwd);
  const gitFile = join(canonicalCwd, '.git');
  let contents: string;
  try {
    const st = statSync(gitFile);
    if (!st.isFile()) return [];
    contents = readFileSync(gitFile, 'utf8');
  } catch {
    return [];
  }
  const firstLine = contents.split(/\r?\n/, 1)[0] ?? '';
  const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
  if (match === null || match[1] === undefined) return [];
  const rawGitDir = match[1];
  const gitDirAbs = isAbsolute(rawGitDir) ? rawGitDir : resolve(canonicalCwd, rawGitDir);
  let realGitDir: string;
  try {
    realGitDir = realpathSync.native(gitDirAbs);
  } catch {
    return [];
  }
  const grants: FenceRoot[] = [{ path: realGitDir, access: 'rw', source: 'worktree' }];

  // The shared common dir: `<gitdir>/commondir` (relative to the gitdir) or `../..`.
  let commonDir: string;
  try {
    const raw = readFileSync(join(realGitDir, 'commondir'), 'utf8').trim();
    commonDir = raw.length > 0 ? (isAbsolute(raw) ? raw : resolve(realGitDir, raw)) : resolve(realGitDir, '..', '..');
  } catch {
    commonDir = resolve(realGitDir, '..', '..');
  }
  const realCommonDir = canonicalizeMaybe(commonDir);
  for (const directory of ['objects', 'refs', 'info']) {
    grants.push({ path: join(realCommonDir, directory), access: 'ro', source: 'worktree' });
  }
  for (const file of ['packed-refs', 'HEAD', 'config']) {
    grants.push({ path: join(realCommonDir, file), access: 'ro', source: 'worktree' });
  }
  // De-duplicate by path, keeping the first (rw) grant for the gitdir.
  const seen = new Set<string>();
  return grants.filter((grant) => {
    const key = stripTrailingSep(grant.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Read-write `FenceRoot`s extracted from a policy's extra roots. */
export function readWriteExtraRoots(policy: PathFencePolicy): FenceRoot[] {
  return (policy.extraRoots ?? []).filter((root) => root.access === 'rw');
}

/** Convert an access mode to a boolean writable flag (handy for tests). */
export function isWritable(access: AccessMode): boolean {
  return access === 'rw';
}
