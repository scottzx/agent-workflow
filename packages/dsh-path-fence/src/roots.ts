/**
 * Path normalization, 1A boundary checks, the high-risk host-path blacklist, the
 * allow-root derivations, and Git worktree minimal authorization.
 *
 * @module @1agents/dsh-path-fence/roots
 */
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import { PathFenceError } from './types.js';
import type { AccessMode, FenceRoot, PathFencePolicy } from './types.js';

/** Maximum symbolic-link expansions while resolving one path (POSIX `SYMLOOP_MAX` class guard). */
const MAX_SYMLINK_HOPS = 40;

/** Reject any path carrying a NUL byte (all filesystem APIs truncate there). */
function assertNoNul(path: string, label = 'path'): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new PathFenceError('PATH_INVALID', `${label} must be a non-empty string`);
  }
  if (path.includes('\0')) {
    throw new PathFenceError('PATH_INVALID', `${label} must not contain NUL bytes`);
  }
}

/**
 * Every home directory that must stay protected.
 *
 * `os.homedir()` is authoritative, but a process can rewrite `$HOME` to dodge a
 * blacklist keyed only on the real home (or vice versa). We therefore protect
 * BOTH so neither spelling can be smuggled past {@link assertSafeExtraRoot}.
 */
function homeDirs(): string[] {
  const raw: string[] = [];
  // The passwd-database home is independent of $HOME, so a rewritten $HOME cannot
  // hide the real home from this blacklist.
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
  if (fromEnv !== undefined && fromEnv.length > 0) raw.push(fromEnv);
  return dedupePaths(raw.filter((path) => path.length > 0).map((path) => canonicalizeMaybe(path)));
}

/** Strip a trailing separator except for the filesystem root. */
function stripTrailingSep(path: string): string {
  if (path.length > 1 && path.endsWith(sep)) return path.slice(0, -1);
  return path;
}

/**
 * Resolve one path component-by-component with POSIX symlink semantics.
 *
 * `..` is applied to the ALREADY-EXPANDED real prefix rather than folded
 * lexically: for `<ws>/link/../secret` where `link -> /tmp`, the kernel resolves
 * `link` first (`/tmp`) and then `..` (`/`), so the access target is `/secret`,
 * NOT the lexically nearby `<ws>/secret`. Folding `..` before following the
 * link is exactly the traversal hole this function closes. Existing components
 * are walked with `lstatSync`/`readlinkSync`; once a component is missing the
 * remainder is a not-yet-created tail appended literally (still honoring `.`/`..`).
 */
function resolveSymlinks(absolute: string): string {
  let acc: string[] = [];
  const queue = absolute.split(sep);
  let hops = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const segment = queue[index] ?? '';
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      // Go to the parent of the resolved prefix (root stays root).
      if (acc.length > 0) acc.pop();
      continue;
    }
    const candidate = sep + [...acc, segment].join(sep);
    let linkTarget: string | undefined;
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink()) linkTarget = readlinkSync(candidate);
      else {
        acc.push(segment);
        continue;
      }
    } catch (error) {
      // A missing component (ENOENT/ENOTDIR) or an unreadable prefix is the
      // boundary of the not-yet-created tail: append the rest literally.
      if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw new PathFenceError('PATH_INVALID', `too many symbolic links while resolving ${JSON.stringify(absolute)}`);
      }
      acc.push(segment);
      for (const rest of queue.slice(index + 1)) {
        if (rest === '' || rest === '.') continue;
        if (rest === '..') {
          if (acc.length > 0) acc.pop();
        } else acc.push(rest);
      }
      return sep + acc.join(sep);
    }
    // Follow the symbolic link by re-queuing its target in front of the rest.
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) {
      throw new PathFenceError('PATH_INVALID', `too many symbolic links while resolving ${JSON.stringify(absolute)}`);
    }
    if (linkTarget === undefined) {
      acc.push(segment);
      continue;
    }
    const targetSegments = linkTarget.split(sep);
    if (isAbsolute(linkTarget)) acc = []; // absolute target restarts at the filesystem root
    // Drop the leading '' produced by an absolute target so the root is not re-added.
    const rest = queue.slice(index + 1);
    queue.splice(index + 1, queue.length - (index + 1), ...[...targetSegments.slice(isAbsolute(linkTarget) ? 1 : 0), ...rest]);
  }
  return sep + acc.join(sep);
}

/**
 * Replace a leading `~` home prefix in a caller-supplied path, matching the host
 * implementation (`dsh-fs-local/src/fsio.ts:150-154`, called before any path is
 * parsed at `dsh-fs-local/src/index.ts:147-149`).
 *
 * `~` alone and `~/` are recognized on every platform; `~\` only on Windows.
 * `~user` and later `~` segments stay literal, exactly like the host. The rest
 * of the spelling is preserved so parent traversal still resolves physically.
 * Applying this at the {@link canonicalizePath} entrance closes the home-prefix
 * bypass for the 1A read/write/list/grep tools, the working-directory surface,
 * and the 3A `assertSafeExtraRoot` blacklist at one point.
 */
export function expandHomePrefix(path: string): string {
  if (path === '~' || path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    // The `~\` branch is isomorphic to the host's `dsh-fs-local/src/fsio.ts`
    // construction; POSIX CI cannot exercise it, so change it only together with
    // the host rule.
    return `${homedir()}${path.slice(1)}`;
  }
  return path;
}

/**
 * Canonicalize `targetPath` to a fully resolved absolute path.
 *
 * Relative paths are joined to `baseDir` (default `process.cwd()`) by STRING
 * concatenation so `..` is never lexically folded before symlink resolution.
 * A leading `~` home prefix is expanded first (matching the host) so `~/.ssh`
 * cannot be treated as a harmless relative path inside the workspace. The
 * existing path is resolved with {@link resolveSymlinks}, then confirmed with
 * `realpathSync.native`; a to-be-created tail keeps its resolved ancestor plus
 * the literal remainder. This closes `../..` traversal and symlink escape for
 * both existing and to-be-created paths.
 *
 * @throws {PathFenceError} `PATH_INVALID` for an empty path, one with NUL bytes, or symlink loops.
 */
export function canonicalizePath(targetPath: string, baseDir?: string): string {
  assertNoNul(targetPath);
  const expandedPath = expandHomePrefix(targetPath);
  const base = baseDir !== undefined ? resolve(baseDir) : process.cwd();
  // Do NOT call path.resolve(base, targetPath): it would lexically collapse `..`
  // ahead of symlink expansion and reintroduce the traversal hole. Instead build
  // the absolute string without normalizing `..`.
  const absolute = isAbsolute(expandedPath) ? expandedPath : `${base}${sep}${expandedPath}`;
  const resolved = resolveSymlinks(absolute);
  try {
    // `realpathSync.native` finalizes mount aliases and any residual links the
    // segment walk could not see (e.g. a component materialized concurrently).
    return realpathSync.native(resolved);
  } catch {
    return resolved;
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

/** Human labels for the fixed system blacklist entries. */
function systemSensitiveRules(): Array<{ path: string; label: string }> {
  return [
    { path: '/', label: 'filesystem root' },
    { path: '/etc', label: 'system configuration (/etc)' },
    { path: '/System', label: 'macOS system (/System)' },
    { path: '/Library', label: 'system library (/Library)' },
    { path: '/usr', label: 'system directory (/usr)' },
    { path: '/bin', label: 'system directory (/bin)' },
    { path: '/sbin', label: 'system directory (/sbin)' },
    { path: '/var/run/docker.sock', label: 'Docker daemon socket' },
    { path: '/run/docker.sock', label: 'Docker daemon socket' },
    { path: '/Users', label: 'system user root (/Users)' },
  ];
}

/** Per-home sensitive leaf paths with human labels (the `.ssh`, `.dsh`, ... set). */
function homeSensitiveRules(): Array<{ suffix: string; label: string }> {
  return [
    { suffix: '.ssh', label: 'SSH keys' },
    { suffix: '.aws', label: 'AWS credentials' },
    { suffix: '.gnupg', label: 'GnuPG keys' },
    { suffix: '.docker', label: 'Docker client config' },
    { suffix: '.kube', label: 'Kubernetes config' },
    { suffix: '.git-credentials', label: 'Git credentials' },
    { suffix: '.dsh', label: 'DeepSeek Harness config' },
    { suffix: join('.dsh', '.credentials.yaml'), label: 'DeepSeek Harness credentials' },
    { suffix: join('.config', '1agents'), label: '1agents config' },
    // `~/.1agents/acp-profiles` and `~/.1agents/certs` and every descendant are
    // refused. `~/.1agents` AS A WHOLE is also refused, because it is an ancestor of
    // these credential leaves (granting it would re-expose `.secrets/keychain.pass`,
    // the private `key.pem` and `~/.ssh` links). The `~/.1agents/artifacts` and
    // `~/.1agents/runtime` subtrees stay grantable — only the ancestor and the two
    // credential leaves are blacklisted, never the whole `.1agents` subtree.
    { suffix: join('.1agents', 'acp-profiles'), label: '1agents ACP profiles' },
    { suffix: join('.1agents', 'certs'), label: '1agents certificates' },
    { suffix: join('.config', 'gh'), label: 'GitHub CLI config' },
    { suffix: join('Library', 'Keychains'), label: 'macOS keychains' },
  ];
}

/** One blacklist rule: the original spelling (for the message), its canonical form (matching), and a label. */
interface SensitiveEntry {
  /** The rule's original spelling, shown in the refusal so operators see the real rule name. */
  rule: string;
  /** Canonical spelling used for matching (symlinks resolved). */
  resolved: string;
  /** Human-readable category. */
  label: string;
}

function toSensitiveEntries(rules: ReadonlyArray<{ path: string; label: string }>): SensitiveEntry[] {
  return rules.map(({ path, label }) => ({ rule: path, resolved: canonicalizeMaybe(path), label }));
}

/** Rules where granting the target itself OR any ancestor is refused. */
function sensitiveAncestorEntries(): SensitiveEntry[] {
  const rules = systemSensitiveRules();
  for (const home of homeDirs()) {
    rules.push({ path: home, label: 'home directory' });
    for (const { suffix, label } of homeSensitiveRules()) rules.push({ path: join(home, suffix), label });
  }
  return toSensitiveEntries(rules);
}

/** Leaf rules where granting the target itself OR any descendant is refused. */
function sensitiveSubtreeEntries(): SensitiveEntry[] {
  // `$HOME` itself is ancestor-only: normal project dirs under the home directory
  // remain grantable, so it is not a subtree rule. `/` and `/Users` likewise.
  const rules = systemSensitiveRules().filter((entry) => entry.path !== '/' && entry.path !== '/Users');
  for (const home of homeDirs()) {
    for (const { suffix, label } of homeSensitiveRules()) rules.push({ path: join(home, suffix), label });
  }
  return toSensitiveEntries(rules);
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

/** How a target sits relative to a matched rule; drives the refusal wording. */
type SensitiveMatchDirection = 'equal' | 'contains' | 'inside';

interface SensitiveMatch {
  entry: SensitiveEntry;
  direction: SensitiveMatchDirection;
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
 * The refusal names BOTH the target and the exact rule that matched, with a
 * category label, and prefers an exact match so granting `$HOME` reports the home
 * directory itself rather than a confusingly-resolved descendant (a docker
 * socket symlink, for example).
 *
 * @throws {PathFenceError} `PATH_UNSAFE` describing why the grant is refused.
 */
export function assertSafeExtraRoot(targetPath: string, baseDir?: string): string {
  const canonical = canonicalizePath(targetPath, baseDir);
  const candidates = dedupePaths([canonical, canonicalizeMaybe(canonical)]);
  const ancestorEntries = sensitiveAncestorEntries();
  const subtreeEntries = sensitiveSubtreeEntries();

  const matches: SensitiveMatch[] = [];
  for (const target of candidates) {
    for (const entry of ancestorEntries) {
      // Granting `entry` or one of its ancestors is refused.
      if (withinOrEqual(entry.resolved, target)) {
        const direction: SensitiveMatchDirection =
          stripTrailingSep(entry.resolved) === stripTrailingSep(target) ? 'equal' : 'contains';
        matches.push({ entry, direction });
      }
    }
    for (const entry of subtreeEntries) {
      // A path inside a leaf sensitive directory is refused as well.
      if (withinOrEqual(target, entry.resolved)) {
        const direction: SensitiveMatchDirection =
          stripTrailingSep(entry.resolved) === stripTrailingSep(target) ? 'equal' : 'inside';
        matches.push({ entry, direction });
      }
    }
  }

  if (matches.length > 0) {
    // Prefer an exact match so the message names the granted path itself.
    const chosen = matches.find((match) => match.direction === 'equal') ?? (matches[0] as SensitiveMatch);
    const { entry, direction } = chosen;
    const verb = direction === 'equal' ? 'is itself' : direction === 'contains' ? 'contains' : 'lives inside';
    const resolvedNote =
      stripTrailingSep(entry.resolved) === stripTrailingSep(entry.rule)
        ? ''
        : ` (resolves to ${JSON.stringify(entry.resolved)})`;
    throw new PathFenceError(
      'PATH_UNSAFE',
      `refusing to grant ${JSON.stringify(canonical)}: it ${verb} the protected host path ${JSON.stringify(entry.rule)}${resolvedNote} [${entry.label}]`,
    );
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
  // DSH `SandboxPolicy.additionalWritableRoots` are extra physical writable roots.
  for (const root of policy.additionalWritableRoots ?? []) roots.push(canonicalizeMaybe(root));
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
  for (const root of policy.additionalWritableRoots ?? []) roots.push(canonicalizeMaybe(root));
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
 * The `gitdir:` target is only trusted when it proves a genuine linked-worktree
 * layout; otherwise a forged `.git` file (`gitdir: /Users/<user>/Documents`) would
 * smuggle an arbitrary host directory into `rw`-granted `extraRoots`. The proof is:
 * 1. the resolved git dir exists and is a directory;
 * 2. it carries a `commondir` file whose resolved target is a real directory named
 *    `.git` and contains a `HEAD` file;
 * 3. the git dir sits exactly at `<commonDir>/worktrees/<single-segment>` and has
 *    its own `HEAD` file.
 *
 * @returns the grants, or `[]` when `cwd` is not a genuine linked worktree.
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
  // (1) The git dir must resolve to an existing directory.
  let realGitDir: string;
  try {
    realGitDir = realpathSync.native(gitDirAbs);
    if (!statSync(realGitDir).isDirectory()) return [];
  } catch {
    return [];
  }
  // (2) A linked worktree's git dir carries a `commondir` file that resolves to a
  //     real `<repo>/.git` directory (basename `.git`, with a HEAD file). A forged
  //     `gitdir: <ordinary dir>` fails here and yields no grant at all.
  let commonDirRaw: string;
  try {
    commonDirRaw = readFileSync(join(realGitDir, 'commondir'), 'utf8').trim();
  } catch {
    return [];
  }
  if (commonDirRaw.length === 0) return [];
  let realCommonDir: string;
  try {
    const commonDirAbs = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(realGitDir, commonDirRaw);
    realCommonDir = realpathSync.native(commonDirAbs);
    if (!statSync(realCommonDir).isDirectory()) return [];
  } catch {
    return [];
  }
  if (basename(realCommonDir) !== '.git') return [];
  try {
    if (!statSync(join(realCommonDir, 'HEAD')).isFile()) return [];
  } catch {
    return [];
  }
  // (3) The git dir must be exactly `<commonDir>/worktrees/<single-segment>` and
  //     carry its own HEAD. Anything else is not a linked worktree.
  if (dirname(realGitDir) !== join(realCommonDir, 'worktrees')) return [];
  const worktreeName = basename(realGitDir);
  if (worktreeName === '' || worktreeName === '.' || worktreeName === '..' || worktreeName.includes(sep)) return [];
  try {
    if (!statSync(join(realGitDir, 'HEAD')).isFile()) return [];
  } catch {
    return [];
  }

  const grants: FenceRoot[] = [{ path: realGitDir, access: 'rw', source: 'worktree' }];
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
