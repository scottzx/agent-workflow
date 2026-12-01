import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { runA2APreflight } from '@1agents/acp-service/a2a-standalone';

import { runSdk } from './sdk-runtime.js';

/** Absolute host locations a task directory must never become an `--add-dir` grant for. */
const UNGRANTABLE_ANCESTOR_ROOTS = ['/', '/Users', '/root'];

/** Any directory at or under one of these is refused (system config / sockets). */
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

/**
 * Home-relative credential locations.
 *
 * `~/.1agents/acp-profiles` and `~/.1agents/certs` and every descendant are
 * refused; `~/.1agents` as a whole is ALSO refused because it is an ancestor of
 * these credential leaves (granting it would re-expose them). The
 * `~/.1agents/artifacts` and `~/.1agents/runtime` subtrees stay grantable.
 */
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
  join('.1agents', 'acp-profiles'),
  join('.1agents', 'certs'),
  join('.config', 'gh'),
  join('.config', 'gcloud'),
  join('Library', 'Keychains'),
];

/** Expand a leading `~` home prefix the way the host does before parsing a path. */
function expandHome(path) {
  if (path === '~' || path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    return `${homedir()}${path.slice(1)}`;
  }
  return path;
}

/** Resolve `path` to a real absolute path, falling back to the absolute spelling when it does not exist. */
function canonicalGrantPath(path) {
  const expanded = expandHome(path);
  try {
    return realpathSync.native(expanded);
  } catch {
    return resolve(expanded);
  }
}

/** Whether `child` equals `root` or lives underneath it (separator-aware, canonical inputs). */
function underOrEqual(child, root) {
  if (child === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return child.startsWith(prefix);
}

/** Whether `ancestor` is `target` or an ancestor directory of it. */
function isAncestorOf(ancestor, target) {
  if (ancestor === target) return true;
  if (ancestor === sep) return true;
  return underOrEqual(target, ancestor);
}

/** Every home spelling that must stay protected: passwd entry, `os.homedir()` and a rewritten `$HOME`. */
function homeDirectories() {
  const raw = [];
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
  const seen = new Set();
  const out = [];
  for (const dir of raw) {
    if (dir.length === 0) continue;
    const canonical = canonicalGrantPath(dir);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

/**
 * Whether a directory is a high-risk host path that must never be passed to
 * `--add-dir`. Mirrors the PR #73 blacklist: grant no home, no system root, no
 * credential leaf, and no ancestor of a credential leaf (so `~/.1agents` itself
 * is refused while `~/.1agents/artifacts` and `~/.1agents/runtime` stay grantable).
 */
function isSensitiveGrantPath(path) {
  const canonical = canonicalGrantPath(path);
  const homes = homeDirectories();
  for (const home of homes) {
    // Refuse the home directory itself and every ancestor of it (`/`, `/Users`, ...).
    if (isAncestorOf(canonical, home)) return true;
  }
  for (const root of UNGRANTABLE_ANCESTOR_ROOTS) {
    if (isAncestorOf(canonical, canonicalGrantPath(root))) return true;
  }
  for (const root of UNGRANTABLE_SUBTREE_ROOTS) {
    if (underOrEqual(canonical, canonicalGrantPath(root))) return true;
  }
  for (const home of homes) {
    for (const suffix of UNGRANTABLE_HOME_SUFFIXES) {
      const leaf = join(home, suffix);
      // Refuse the leaf and anything under it, plus any ancestor of the leaf
      // (`~/.1agents`, `~/.config`, `~/Library`, ...) so it cannot be re-exposed.
      if (underOrEqual(canonical, leaf) || isAncestorOf(canonical, leaf)) return true;
    }
  }
  return false;
}

/** Native DSH headless or interactive SDK execution; no ACP transport. */
export class HeadlessDshBackend {
  constructor({ directory, command = 'dsh', args, env = {}, mode = 'headless', provider, model, workbench, permissionMode }) {
    if (!['headless', 'sdk'].includes(mode)) throw new Error('Unknown DSH runtime mode');
    this.runtime = { mode, command, args: args ?? ['--profile', mode], env, provider, model, workbench, permissionMode };
    this.directory = resolve(directory); this.command = command; this.args = this.runtime.args; this.env = env;
    this.active = new Map();
  }
  file(id) {
    if (!/^dsh-a2a-[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid DSH execution session identity');
    return join(this.directory, `${id}.json`);
  }
  async save(record) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = this.file(record.sessionId), temp = `${file}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 }); await rename(temp, file);
  }
  async load(id) { return JSON.parse(await readFile(this.file(id), 'utf8')); }
  preflight(input) { return runA2APreflight(input); }
  /**
   * The directory this round writes into.
   *
   * `cwd` stays the role's own path, because that is where the agent reads its files from. The work
   * directory is a different thing: the caller names it in the preflight, and the gateway defaults it
   * to the task's own `<cwd>/.1agents/jobs/<jobId>/`. A caller may declare another one instead, which
   * is how a shared artifact space outside the role's tree becomes writable.
   */
  static workDirectory(preflight, cwd) {
    const declared = preflight?.jobDirectory;
    return typeof declared === 'string' && declared.length > 0 ? declared : cwd;
  }
  /**
   * Directories admitted beyond `cwd`: the work directory, the shared artifact space and a role's
   * publication directory. They are recorded with the session so every later round can grant them
   * again; the runtime otherwise refuses writes outside its workspace.
   */
  static grantedDirectories(preflight, cwd) {
    const granted = [HeadlessDshBackend.workDirectory(preflight, cwd), preflight?.artifactSpace, preflight?.rolePublication]
      .filter(path => typeof path === 'string' && path.length > 0);
    return [...new Set(granted)];
  }
  /**
   * The minimal `.git` directories a headless `dsh` needs to operate inside a REAL linked git
   * worktree: this worktree's git directory (rw) plus the shared common dir's `objects`/`refs`/`info`
   * (ro). The main repository's working tree root is NEVER granted.
   *
   * A forged `.git` file (`gitdir: <ordinary dir>`) yields no grant: the layout is only trusted when
   * the git dir resolves to a directory, its `commondir` resolves to a real `.git` directory with a
   * `HEAD` file, and the git dir sits exactly at `<commonDir>/worktrees/<single-segment>` with its own
   * `HEAD`. This mirrors `detectWorktreeGitGrants` in `@1agents/dsh-path-fence/src/roots.ts` with
   * Node built-ins only, so the plain-JS A2A package adds no dependency on the TS workspace package.
   */
  static worktreeGitDirectories(cwd) {
    try {
      const canonicalCwd = canonicalGrantPath(cwd);
      const gitFile = join(canonicalCwd, '.git');
      let gitStat;
      try { gitStat = statSync(gitFile); } catch { return []; }
      if (!gitStat.isFile()) return [];
      const firstLine = readFileSync(gitFile, 'utf8').split(/\r?\n/, 1)[0] ?? '';
      const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
      if (match === null || match[1] === undefined) return [];
      const rawGitDir = match[1];
      const gitDirAbs = isAbsolute(rawGitDir) ? rawGitDir : resolve(canonicalCwd, rawGitDir);
      let realGitDir;
      try {
        realGitDir = realpathSync.native(gitDirAbs);
        if (!statSync(realGitDir).isDirectory()) return [];
      } catch { return []; }
      let commonDirRaw;
      try { commonDirRaw = readFileSync(join(realGitDir, 'commondir'), 'utf8').trim(); } catch { return []; }
      if (commonDirRaw.length === 0) return [];
      let realCommonDir;
      try {
        const commonDirAbs = isAbsolute(commonDirRaw) ? commonDirRaw : resolve(realGitDir, commonDirRaw);
        realCommonDir = realpathSync.native(commonDirAbs);
        if (!statSync(realCommonDir).isDirectory()) return [];
      } catch { return []; }
      if (basename(realCommonDir) !== '.git') return [];
      try { if (!statSync(join(realCommonDir, 'HEAD')).isFile()) return []; } catch { return []; }
      if (dirname(realGitDir) !== join(realCommonDir, 'worktrees')) return [];
      const worktreeName = basename(realGitDir);
      if (worktreeName === '' || worktreeName === '.' || worktreeName === '..' || worktreeName.includes(sep)) return [];
      try { if (!statSync(join(realGitDir, 'HEAD')).isFile()) return []; } catch { return []; }
      const dirs = [
        realGitDir,
        join(realCommonDir, 'objects'),
        join(realCommonDir, 'refs'),
        join(realCommonDir, 'info'),
      ].filter((dir) => { try { return statSync(dir).isDirectory(); } catch { return false; } });
      return [...new Set(dirs)];
    } catch {
      return [];
    }
  }
  /**
   * Filter the granted directories through the high-risk host-path blacklist, canonicalizing each
   * (`~` expanded and `realpath`-normalized so a symlink or a macOS `/etc -> /private/etc` alias cannot
   * smuggle a protected path past the check). A refused entry is dropped with an explicit `console.warn`
   * diagnostic; it is NEVER handed to `--add-dir`.
   */
  static sanitizeGrantedDirectories(directories) {
    const granted = [];
    const refused = [];
    for (const path of directories ?? []) {
      if (typeof path !== 'string' || path.length === 0) continue;
      const canonical = canonicalGrantPath(path);
      if (isSensitiveGrantPath(canonical)) {
        refused.push(canonical);
        try {
          console.warn(`[dsh-a2a] path-fence: refusing to grant a high-risk host path via --add-dir: ${JSON.stringify(path)}`);
        } catch {
          // Diagnostics must never break the run.
        }
        continue;
      }
      granted.push(canonical);
    }
    return { granted: [...new Set(granted)], refused };
  }
  /**
   * Build the `--add-dir <path>` argument list for a run, after the blacklist filter and excluding the
   * session `cwd` (that is the process working directory, never an added root).
   */
  static addDirectoryArguments(grantedDirectories, cwd) {
    const cwdCanonical = canonicalGrantPath(cwd);
    const { granted } = HeadlessDshBackend.sanitizeGrantedDirectories(grantedDirectories);
    return granted
      .filter((path) => path !== cwd && path !== cwdCanonical)
      .flatMap((path) => ['--add-dir', path]);
  }
  async prepare(input, { signal } = {}) {
    signal?.throwIfAborted();
    if (input.agentPreset && input.agentPreset !== 'standard') {
      throw Object.assign(new Error('Only the configured DSH headless composition is supported'), { code: 'PRESET_UNSUPPORTED' });
    }
    if (input.provider || input.model) {
      throw Object.assign(new Error('Configure the model on the DSH headless profile'), { code: 'MODEL_SELECTION_UNSUPPORTED' });
    }
    const previous = input.sessionId ? await this.load(input.sessionId) : undefined;
    const cwd = resolve(input.cwd ?? previous?.cwd ?? process.cwd());
    if (previous && previous.cwd !== cwd) throw new Error('Existing session cwd conflicts');
    const preflight = await this.preflight({ ...input.preflight, cwd });
    if (!preflight.ok) throw new Error('DSH workspace preflight failed');
    // Admit the declared directories plus the minimal `.git` dirs a real linked worktree needs, then
    // drop every high-risk host path before it can ever reach `--add-dir`.
    const candidates = [...HeadlessDshBackend.grantedDirectories(preflight, cwd), ...HeadlessDshBackend.worktreeGitDirectories(cwd)];
    const { granted } = HeadlessDshBackend.sanitizeGrantedDirectories(candidates);
    const record = previous ?? { sessionId: `dsh-a2a-${randomUUID()}`, cwd, agentPreset: 'standard' };
    // `pwd` never moves: the role keeps reading from its own path. Only the granted roots grow.
    record.workDirectory = HeadlessDshBackend.workDirectory(preflight, cwd);
    // A continuation may admit a further directory; keep the union so no earlier grant is lost.
    record.grantedDirectories = [...new Set([...(record.grantedDirectories ?? []), ...granted])];
    signal?.throwIfAborted();
    await this.save(record);
    return { sessionId: record.sessionId, cwd, agentPreset: 'standard', preflight };
  }
  async run(target, prompt, options) {
    if (this.active.has(target.sessionId)) throw new Error('DSH session is busy');
    this.active.set(target.sessionId, true);
    try {
      const record = await this.load(target.sessionId);
      if (record.uncertain) throw new Error('Previous DSH execution has an unknown outcome; inspect its persisted session before recovery');
      await options.beforeStart?.(options.signal); options.signal.throwIfAborted();
      // Persist before launch: never silently replay a run after a crash.
      record.uncertain = true; await this.save(record);
      if (this.runtime.mode === 'sdk') return await runSdk(this.runtime, record, prompt, options, value => this.save(value));
      // `pwd` stays the role's own path; the work directory (the task directory by default, or one the
      // caller declared) and the shared artifact space are granted instead of becoming the working
      // directory. Recorded per session, so a continuation keeps the same writable roots. Every entry is
      // re-checked against the high-risk blacklist here too, so a stale record can never bleed through.
      const added = HeadlessDshBackend.addDirectoryArguments(record.grantedDirectories ?? [], record.cwd);
      const args = [...this.args, '--json', '--approval-policy', 'never', ...added,
        ...(record.runtimeSessionId ? ['--session-id', record.runtimeSessionId] : []), '-'];
      let final, runtimeSessionId, invalid = false;
      const child = spawn(this.command, args, { cwd: record.cwd, env: { ...process.env, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'] });
      const abort = () => { child.kill('SIGTERM'); };
      options.signal.addEventListener('abort', abort, { once: true });
      if (options.signal.aborted) abort();
      const killer = setInterval(() => { if (options.signal.aborted) child.kill('SIGKILL'); }, 1000);
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        try {
          const event = JSON.parse(line);
          if (event.type === 'session') runtimeSessionId = event.sessionId;
          if (event.type === 'final') final = event;
        } catch { invalid = true; }
      });
      child.stderr.resume(); child.stdin.on('error', () => {}); child.stdin.end(prompt);
      let code;
      try { code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
      finally { clearInterval(killer); options.signal.removeEventListener('abort', abort); lines.close(); }
      if (record.runtimeSessionId && runtimeSessionId && record.runtimeSessionId !== runtimeSessionId) invalid = true;
      if (record.runtimeSessionId && final?.sessionId && record.runtimeSessionId !== final.sessionId) invalid = true;
      if (runtimeSessionId) record.runtimeSessionId = runtimeSessionId;
      if (final?.sessionId) {
        if (runtimeSessionId && final.sessionId !== runtimeSessionId) invalid = true;
        record.runtimeSessionId = final.sessionId;
      }
      record.uncertain = invalid || !final || options.signal.aborted;
      await this.save(record);
      options.signal.throwIfAborted();
      return { outcome: code === 0 && !invalid && final?.reason?.kind === 'completed' ? 'completed' : 'failed', text: typeof final?.text === 'string' ? final.text : typeof final?.answer === 'string' ? final.answer : '', ...(code === 0 && final?.reason?.kind === 'completed' && !invalid ? {} : { detail: 'DSH headless did not report a completed final turn' }) };
    } finally { this.active.delete(target.sessionId); }
  }
  async status(target) { await this.load(target.sessionId); return { attached: true, activeTurn: this.active.has(target.sessionId) }; }
  async close(target) { if (this.active.has(target.sessionId)) return { processReleased: 'pending', acp: false }; return { processReleased: true, acp: false }; }
}
