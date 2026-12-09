/** Host-side admission checks; never starts an agent or invokes a shell. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { access, lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { isDefaultJobDirectory } from './job-directory.js';
import { roleIdFromPublication } from '../execution/spaces.js';
import type { A2APreflightInput, A2APreflightReport } from './types.js';

const absolutePath = z.string().min(1).max(4096).refine(value => isAbsolute(value) && !value.includes('\0'), 'Expected an absolute host path');
const pythonModule = z.string().regex(/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/).max(200);
const nodeModule = z.string().regex(/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/).max(200);

/**
 * The sandbox profile of an execution target. It is configuration, not a workbench shape: only a target that runs
 * commands (ffmpeg, downloads) needs one. The profile names what the environment may reach; it never names host
 * credentials or the container socket.
 */
export const sandboxProfileSchema = z.object({
  name: z.string().trim().min(1).max(200),
  image: z.string().trim().min(1).max(500).optional(),
  network: z.enum(['none', 'bridge']).default('none'),
  /** Paths inside the sandbox the task may write. They must live inside the admitted roots. */
  writableRoots: z.array(absolutePath).max(20).optional(),
  /** Environment variable names the sandbox may pass through. A credential-shaped name is refused. */
  env: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
}).strict();
export type SandboxProfile = z.infer<typeof sandboxProfileSchema>;

/** Host paths a sandbox must never see: the container socket, private keys and the host credential stores. */
const FORBIDDEN_SANDBOX_PATHS = ['/var/run/docker.sock', '/run/docker.sock', '/var/run/containerd', '/etc/ssh', '/root/.ssh', '/Users'];
const FORBIDDEN_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|APIKEY|API_KEY|SESSION)/i;

/** True when this profile would hand the sandbox something it must not have. */
export function sandboxViolation(profile: SandboxProfile): string | undefined {
  if (profile.network !== 'none' && profile.network !== 'bridge') return 'sandbox network must be none or bridge';
  for (const root of profile.writableRoots ?? []) {
    if (FORBIDDEN_SANDBOX_PATHS.some(forbidden => root === forbidden || root.startsWith(`${forbidden}/`))) {
      return `sandbox may not write to ${root}`;
    }
  }
  for (const name of profile.env ?? []) if (FORBIDDEN_ENV.test(name)) return `sandbox may not receive ${name}`;
  return undefined;
}

// --------------------------------------------------------------------------------------------
// Controlled `readOnlyPaths`: every path is canonicalised, must really exist, and must clear the
// same sensitive-path blacklist the DSH host path-fence applies to `grantRoot`. Nothing here can
// widen a task to a write: the only access ever granted from this list is `ro` on the host.
// --------------------------------------------------------------------------------------------

/** Absolute system roots that may never be handed to a task, even read-only.
 *
 * Aligned with `@1agents/dsh-path-fence` `systemSensitiveRules()`, which is the authority the host
 * enforces at `grantRoot`. Bare `/var` is deliberately NOT listed: macOS keeps user temp dirs under
 * `/var/folders/...`, and blocking the whole tree would make a legitimate read-only temp grant
 * impossible. The sensitive *subpaths* (`/var/run/docker.sock`, containerd) stay refused.
 */
const READ_ONLY_UNGRANTABLE_SUBTREE_ROOTS = [
  '/etc', '/private/etc', '/System', '/Library', '/usr', '/bin', '/sbin',
  '/var/run/docker.sock', '/run/docker.sock', '/var/run/containerd',
];
/** Ancestor roots (and `$HOME` itself): ungrantable when they are an ancestor of the home directory. */
const READ_ONLY_UNGRANTABLE_ANCESTOR_ROOTS = ['/', '/Users', '/home', '/root'];
/** Home-relative credential stores: refused at or under the leaf, AND when the candidate is an ancestor
 * of the leaf (so `~/.1agents` itself is refused while `~/.1agents/artifacts` stays grantable). */
const READ_ONLY_UNGRANTABLE_HOME_SUFFIXES = [
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.git-credentials', '.dsh', '.dsh/.credentials.yaml',
  '.config/1agents', '.1agents/acp-profiles', '.1agents/certs', '.1agents/config', '.1agents/state',
  '.config/gh', '.config/gcloud', 'Library/Keychains',
];

function withinPath(root: string, candidate: string): boolean {
  const tail = relative(root, candidate);
  return tail === '' || (!tail.startsWith(`..${sep}`) && tail !== '..' && !isAbsolute(tail));
}

/** True when `candidate` (already canonical) is a home root, an ancestor of one, or a sensitive leaf. */
function readOnlyPathRefused(candidate: string): boolean {
  // Protect EVERY home spelling, exactly like `@1agents/dsh-path-fence` `homeDirs()`: the passwd
  // database home (`os.userInfo().homedir`) is independent of `$HOME`, so an ACP profile that rewrites
  // `HOME` (e.g. `~/.1agents/acp-profiles/agy2`) must not hide the real home from this blacklist.
  const homes: string[] = [];
  try {
    const passwdHome = userInfo().homedir;
    if (typeof passwdHome === 'string' && passwdHome.length > 0) homes.push(passwdHome);
  } catch { /* no passwd entry; fall through to the other spellings */ }
  try { homes.push(homedir()); } catch { /* ignore */ }
  const envHome = process.env.HOME;
  if (typeof envHome === 'string' && envHome && !homes.includes(envHome)) homes.push(envHome);
  const canonicalHomes = homes.map(home => (home ? realpathSyncSafe(home) : home)).filter((home): home is string => Boolean(home));
  for (const home of canonicalHomes) {
    if (candidate === home) return true;
    if (withinPath(candidate, home)) return true; // an ancestor of the home directory
  }
  for (const root of READ_ONLY_UNGRANTABLE_ANCESTOR_ROOTS) {
    if (candidate === root || withinPath(candidate, root)) return true;
  }
  for (const root of READ_ONLY_UNGRANTABLE_SUBTREE_ROOTS) {
    const canonicalRoot = realpathSyncSafe(root) ?? root;
    if (withinPath(canonicalRoot, candidate)) return true;
  }
  for (const home of canonicalHomes) {
    for (const suffix of READ_ONLY_UNGRANTABLE_HOME_SUFFIXES) {
      const leaf = join(home, suffix);
      // The leaf may itself be a symlink (e.g. a profile-local `~/.ssh` -> the real home's `.ssh`),
      // so check BOTH the lexical leaf AND its canonical target.
      const leafTarget = realpathSyncSafe(leaf);
      const leafTargets = leafTarget !== undefined && leafTarget !== leaf ? [leaf, leafTarget] : [leaf];
      for (const target of leafTargets) {
        if (withinPath(target, candidate)) return true; // at or under the sensitive leaf
        if (withinPath(candidate, target)) return true; // an ancestor of the sensitive leaf
      }
    }
  }
  return false;
}

/** `realpath` that returns `undefined` instead of throwing. */
function realpathSyncSafe(candidate: string): string | undefined {
  try { return statSync(candidate, { throwIfNoEntry: false }) ? realpathSync(candidate) : undefined; }
  catch { return undefined; }
}

/**
 * Validate the caller-declared `readOnlyPaths`: a non-empty absolute path array (≤32), free of NUL and
 * `..` segments, where every target really exists (a directory or a regular file) and clears the
 * sensitive-path blacklist. Returns the canonical `realpath` list. Throws a single clear error on the
 * first offending entry so a bad request fails closed before any dispatch.
 */
export async function validateReadOnlyPaths(paths: unknown): Promise<string[]> {
  const parsed = z.array(absolutePath).min(1).max(32).safeParse(paths);
  if (!parsed.success) {
    throw new Error(`input.readOnlyPaths must be a non-empty array of up to 32 absolute paths: ${parsed.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')}`);
  }
  const out: string[] = [];
  for (const declared of parsed.data) {
    if (declared.split(/[\\/]/).includes('..')) {
      throw new Error(`input.readOnlyPaths entry may not contain a ".." segment: ${declared}`);
    }
    let canonical: string;
    try { canonical = await realpath(declared); }
    catch { throw new Error(`input.readOnlyPaths entry does not exist: ${declared}`); }
    const info = await stat(canonical);
    if (!info.isDirectory() && !info.isFile()) {
      throw new Error(`input.readOnlyPaths entry must be a directory or a regular file: ${declared}`);
    }
    if (readOnlyPathRefused(canonical)) {
      throw new Error(`input.readOnlyPaths entry is on the sensitive-path blacklist: ${declared}`);
    }
    await access(canonical, constants.R_OK);
    if (!out.includes(canonical)) out.push(canonical);
    if (out.length > 32) throw new Error('input.readOnlyPaths may not exceed 32 entries after canonicalisation');
  }
  return out;
}

export const a2aPreflightRequirementsSchema = z.object({
  allowedDirectories: z.array(absolutePath).min(1).max(100).optional(),
  jobDirectory: absolutePath.optional(),
  artifactSpace: absolutePath.optional(),
  rolePublication: absolutePath.optional(),
  requiredFiles: z.array(absolutePath).max(64).optional(),
  /**
   * Extra host paths the task may READ but never write. Validated by {@link validateReadOnlyPaths}
   * (realpath + sensitive-path blacklist) and granted read-only on the host. This key is accepted by the
   * host-side preflight parser; the public `/manifest` argument schemas omit it (see gateway.ts) so the
   * published byte budget is unaffected.
   */
  readOnlyPaths: z.array(absolutePath).min(1).max(32).optional(),
  python: z.object({ executable: absolutePath, modules: z.array(pythonModule).max(32) }).strict().optional(),
  node: z.object({ executable: absolutePath, modules: z.array(nodeModule).max(32).optional(), moduleRoot: absolutePath.optional() }).strict().optional(),
  /** The sandbox this target runs in, when it runs commands. */
  sandbox: sandboxProfileSchema.optional(),
}).strict();
export const a2aPreflightInputSchema = a2aPreflightRequirementsSchema.extend({ cwd: absolutePath }).strict();
export const a2aPreflightReportSchema = z.object({
  ok: z.boolean(), checkedAt: z.string(), cwd: absolutePath, jobDirectory: absolutePath.optional(),
  artifactSpace: absolutePath.optional(), rolePublication: absolutePath.optional(),
  checks: z.array(z.object({ id: z.string(), ok: z.boolean(), detail: z.string().optional() }).strict()),
}).strict();
export class A2APreflightError extends Error {
  constructor(readonly report: A2APreflightReport) {
    super(`A2A preflight failed: ${report.checks.filter(check => !check.ok).map(check => `${check.id}: ${check.detail}`).join('; ')}`);
    this.name = 'A2APreflightError';
  }
}

const execute = promisify(execFile);
const within = (root: string, path: string): boolean => {
  const tail = relative(root, path);
  return tail === '' || (!tail.startsWith(`..${sep}`) && tail !== '..' && !isAbsolute(tail));
};
/** Creates `<cwd>/.1agents/jobs/<id>` segment by segment, refusing symbolic links so nothing is created outside cwd. */
async function ensureDefaultJobDirectory(cwd: string, directory: string): Promise<void> {
  let current = cwd;
  for (const segment of relative(cwd, directory).split(sep)) {
    current = join(current, segment);
    const info = await lstat(current).catch(() => undefined);
    if (info?.isSymbolicLink()) throw new Error('the default job directory path must not contain symbolic links');
    if (!info) await mkdir(current, { mode: 0o700 });
  }
}
const failure = (error: unknown): string => error instanceof Error ? error.message.slice(0, 400) : 'Host check failed';

/** Enforce an explicitly supplied cwd allowlist against host realpaths and access permissions.
 * This is an admission check, not an OS sandbox or a restriction on every file the agent can read.
 * Match DSH workspace-write roots: the real project and platform temporary directories.
 * A successful OS write alone cannot establish that the agent sandbox admits it.
 */
export async function runA2APreflight(raw: A2APreflightInput): Promise<A2APreflightReport> {
  const input = a2aPreflightInputSchema.parse(raw);
  const report: A2APreflightReport = { ok: true, checkedAt: new Date().toISOString(), cwd: input.cwd, checks: [] };
  const check = async (id: string, action: () => Promise<string | void>): Promise<boolean> => {
    try {
      const detail = await action();
      report.checks.push({ id, ok: true, ...(detail === undefined ? {} : { detail }) });
      return true;
    } catch (error) {
      report.checks.push({ id, ok: false, detail: failure(error) });
      report.ok = false;
      return false;
    }
  };
  const cwdOk = await check('cwd', async () => {
    report.cwd = await realpath(input.cwd);
    if (!(await stat(report.cwd)).isDirectory()) throw new Error('A2A cwd must point to a directory on the host');
    if (input.allowedDirectories) await access(report.cwd, constants.R_OK | constants.X_OK);
    return report.cwd;
  });
  if (input.allowedDirectories) {
    const allowedRoots: string[] = [];
    let rootsOk = true;
    for (const [index, root] of input.allowedDirectories.entries()) {
      const rootOk = await check(`allowedDirectory.${index}`, async () => {
        const actual = await realpath(root);
        if (!(await stat(actual)).isDirectory()) throw new Error('Allowed root must already exist and be a directory');
        await access(actual, constants.R_OK | constants.X_OK);
        allowedRoots.push(actual);
        return actual;
      });
      rootsOk = rootOk && rootsOk;
    }
    const scopeOk = await check('allowedDirectories', async () => {
      if (!cwdOk) throw new Error('Cannot validate allowed directories without an accessible cwd');
      if (!rootsOk) throw new Error('Every configured allowed directory must exist and be accessible');
      if (!allowedRoots.some(root => within(root, report.cwd)))
        throw new Error('Real cwd is outside allowedDirectories (including symlink escapes)');
      return `real cwd ${report.cwd} is within configured real roots`;
    });
    // Do not run dependency executables or a write probe after the admission policy has rejected this cwd.
    if (!scopeOk) return report;
  }
  if (input.jobDirectory) await check('jobDirectory', async () => {
    if (!cwdOk) throw new Error('Cannot validate writable scope without a valid cwd');
    if (isDefaultJobDirectory(input.cwd, input.jobDirectory!)) await ensureDefaultJobDirectory(input.cwd, input.jobDirectory!);
    const directory = await realpath(input.jobDirectory!);
    if (!(await stat(directory)).isDirectory()) throw new Error('jobDirectory must already exist and be a directory');
    const temporaryRoots = await Promise.all(['/tmp', tmpdir()].map(path => realpath(path).catch(() => undefined)));
    if (![report.cwd, ...temporaryRoots.filter((path): path is string => path !== undefined)].some(root => within(root, directory))) {
      throw new Error('jobDirectory is outside the DSH workspace-write roots (cwd or platform temporary directories)');
    }
    if (input.allowedDirectories) {
      const allowed = (await Promise.all(input.allowedDirectories.map(root => realpath(root).catch(() => undefined)))).filter((root): root is string => root !== undefined);
      if (!allowed.some(root => within(root, directory))) throw new Error('jobDirectory is outside allowedDirectories');
    }
    const probe = join(directory, `.a2a-preflight-${randomUUID()}`);
    const handle = await open(probe, 'wx', 0o600);
    try { await handle.writeFile('a2a preflight\n'); await handle.sync(); }
    finally { await handle.close(); await unlink(probe); }
    report.jobDirectory = directory;
    return directory;
  });
  if (input.rolePublication) await check('rolePublication', async () => {
    if (!cwdOk) throw new Error('Cannot create a role publication directory without a cwd');
    const roleId = roleIdFromPublication(input.cwd, input.rolePublication!) ?? roleIdFromPublication(report.cwd, input.rolePublication!);
    if (!roleId) throw new Error('rolePublication must be <cwd>/.1agents/roles/<roleId>/published');
    const expected = join(report.cwd, '.1agents', 'roles', roleId, 'published');
    await ensureDefaultJobDirectory(report.cwd, expected);
    report.rolePublication = await realpath(expected);
    return report.rolePublication;
  });
  if (input.artifactSpace) await check('artifactSpace', async () => {
    if (!cwdOk) throw new Error('Cannot admit an artifact space without a cwd');
    const directory = await realpath(input.artifactSpace!);
    if (!(await stat(directory)).isDirectory()) throw new Error('artifact space must already exist and be a directory');
    if (report.jobDirectory && directory === report.jobDirectory) throw new Error('artifact space must not be the job directory');
    const roleMarker = `${sep}.1agents${sep}roles${sep}`;
    if (directory.includes(roleMarker) || directory.endsWith(`${sep}.1agents${sep}roles`)) throw new Error('artifact space must not be a role directory');
    const temporaryRoots = await Promise.all(['/tmp', tmpdir()].map(path => realpath(path).catch(() => undefined)));
    const allowed = input.allowedDirectories ? await Promise.all(input.allowedDirectories.map(root => realpath(root).catch(() => undefined))) : [];
    if (![report.cwd, ...temporaryRoots, ...allowed].filter((path): path is string => path !== undefined).some(root => within(root, directory))) {
      throw new Error('artifact space is outside the admitted roots');
    }
    const probe = join(directory, `.a2a-preflight-${randomUUID()}`);
    const handle = await open(probe, 'wx', 0o600);
    try { await handle.writeFile('a2a preflight\n'); await handle.sync(); }
    finally { await handle.close(); await unlink(probe); }
    report.artifactSpace = directory;
    return directory;
  });
  if (input.requiredFiles) for (const [index, file] of (input.requiredFiles ?? []).entries()) await check(`requiredFile.${index}`, async () => {
    const actual = await realpath(file);
    if (!(await stat(actual)).isFile()) throw new Error('Required input is not a regular file');
    const handle = await open(actual, 'r');
    await handle.close();
    return actual;
  });
  // Every declared read-only path must really exist and clear the sensitive-path blacklist; this is the
  // same admission the gateway performs before `ledger.prepare`, re-checked here for direct host callers.
  if (input.readOnlyPaths) await check('readOnlyPaths', async () => {
    const canonical = await validateReadOnlyPaths(input.readOnlyPaths);
    return canonical.join(', ');
  });
  if (input.sandbox) await check('sandbox', async () => {
    const violation = sandboxViolation(input.sandbox!);
    if (violation) throw new Error(violation);
    // Every path the sandbox may write must live inside the admitted roots, so the sandbox cannot reach the host.
    const admitted = [report.cwd, report.jobDirectory, report.artifactSpace, ...(input.allowedDirectories ?? [])].filter((value): value is string => Boolean(value));
    for (const root of input.sandbox!.writableRoots ?? []) {
      const actual = await realpath(root).catch(() => root);
      if (!admitted.some(base => within(base, actual))) throw new Error(`sandbox root ${root} is outside the admitted roots`);
    }
    return `sandbox ${input.sandbox!.name}; network=${input.sandbox!.network}`;
  });
  if (input.python) await check('python', async () => {
    const executable = await realpath(input.python!.executable);
    const code = 'import importlib.util,json,sys; names=json.loads(sys.argv[1]); print(json.dumps({"version":sys.version.split()[0],"modules":{name:importlib.util.find_spec(name) is not None for name in names}}))';
    const { stdout } = await execute(executable, ['-I', '-c', code, JSON.stringify(input.python!.modules)], { timeout: 5000, maxBuffer: 65536, ...(cwdOk ? { cwd: report.cwd } : {}) });
    const result = JSON.parse(stdout) as { version: string; modules: Record<string, boolean> };
    const missing = input.python!.modules.filter(name => result.modules[name] !== true);
    if (missing.length) throw new Error(`Missing Python modules: ${missing.join(', ')}`);
    return `${executable}; Python ${result.version}; modules=${input.python!.modules.join(',')}`;
  });
  if (input.node) await check('node', async () => {
    const executable = await realpath(input.node!.executable);
    const moduleRoot = await realpath(input.node!.moduleRoot ?? report.cwd);
    if (!(await stat(moduleRoot)).isDirectory()) throw new Error('Node moduleRoot must be a directory');
    const code = 'const {createRequire}=require("node:module");const path=require("node:path");const req=createRequire(path.join(process.argv[1],"__a2a_preflight__.cjs"));const names=JSON.parse(process.argv[2]);console.log(JSON.stringify({version:process.version,modules:Object.fromEntries(names.map(name=>{try{return[name,req.resolve(name)]}catch{return[name,null]}}))}));';
    const { stdout } = await execute(executable, ['--input-type=commonjs', '-e', code, moduleRoot, JSON.stringify(input.node!.modules ?? [])], { timeout: 5000, maxBuffer: 65536, ...(cwdOk ? { cwd: report.cwd } : {}) });
    const result = JSON.parse(stdout) as { version: string; modules: Record<string, string | null> };
    const missing = (input.node!.modules ?? []).filter(name => typeof result.modules[name] !== 'string');
    if (missing.length) throw new Error(`Missing Node modules: ${missing.join(', ')}`);
    return `${executable}; Node ${result.version}; modules=${(input.node!.modules ?? []).join(',')}`;
  });
  return report;
}
