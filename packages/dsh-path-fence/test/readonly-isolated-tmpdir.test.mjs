/**
 * Falsifiable regressions for the `read-only` sandbox's per-session isolated
 * `TMPDIR`, plus the `.git`-writable leak that this change fixes.
 *
 * Run with:
 *
 *     node --test test/readonly-isolated-tmpdir.test.mjs
 *
 * (Pure ESM JS like every other test in this directory, so the package test
 * script `node --test test/*.test.mjs` and GitHub CI execute it automatically.)
 *
 * Covered:
 * 1. `sandboxWritableRoots` never appends `worktreeGrants` outside `workspace-write`
 *    (a `read-only` reviewer could previously write `.git`).
 * 2. `assertSafeIsolatedTempDir` refuses shared temp roots, the workspace, protected
 *    roots, `.git`, home / system paths and control bytes.
 * 3. `read-only` + a valid isolated temp dir: Seatbelt / bwrap / Landlock / 1A
 *    `checkToolPathAccess` agree on exactly one writable directory.
 * 4. macOS `sandbox-exec` integration (skipped when the runner is unusable, e.g.
 *    inside a nested Seatbelt sandbox or on a non-darwin host).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBwrapArgs,
  buildLandlockGrants,
  buildSeatbeltProfile,
  checkToolPathAccess,
  defaultSandboxRunnerProbe,
  deriveWritableRoots,
  assertSafeIsolatedTempDir,
  PathFenceSandboxProvider,
  sandboxWritableRoots,
} from '../dist/index.js';

/** A real, canonical temp directory under `os.tmpdir()`. */
function mkBase(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function isPathUnsafe(error) {
  return (error && error.code) === 'PATH_UNSAFE';
}

/** The `--bind` source directories of a bwrap argv, in order. */
function bwrapBinds(argv) {
  const binds = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--bind') continue;
    binds.push(String(argv[index + 1]));
  }
  return binds;
}

/** The value of `--setenv <name>` in a bwrap argv, or `undefined`. */
function bwrapEnv(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  return argv[index - 1] === '--setenv' ? argv[index + 1] : undefined;
}

test('read-only never leaks rw worktree grants: the workspace and .git stay unwritable', () => {
  const workspaceRoot = mkBase('cr-ws-');
  const gitDir = join(workspaceRoot, '.git');
  mkdirSync(gitDir);
  const policy = {
    mode: 'read-only',
    workspaceRoot,
    worktreeGrants: [{ path: gitDir, access: 'rw', source: 'worktree' }],
    tempRoots: [],
  };

  assert.deepEqual(deriveWritableRoots(policy), [], 'read-only without an isolated dir writes nothing');
  assert.deepEqual(sandboxWritableRoots(policy), [], 'rw worktree grants must not leak into read-only');

  const profile = buildSeatbeltProfile(policy);
  assert.ok(!profile.includes(workspaceRoot), 'the workspace is not writable');
  assert.ok(!profile.includes('.git'), '.git is not writable');
  assert.equal(profile.split('(allow file-write*').length - 1, 1, 'only /dev/null is writable');

  assert.deepEqual(buildLandlockGrants(policy).readWrite, ['/dev/null']);
  assert.equal(bwrapBinds(buildBwrapArgs(policy)).length, 0, 'read-only binds no writable root');
  assert.ok(!buildBwrapArgs(policy).includes('--tmpfs'), 'read-only never mounts an ephemeral /tmp');

  // No regression: `workspace-write` still receives the workspace and the worktree `.git`.
  const writable = { ...policy, mode: 'workspace-write' };
  assert.ok(sandboxWritableRoots(writable).includes(workspaceRoot));
  assert.ok(sandboxWritableRoots(writable).includes(gitDir));
});

test('assertSafeIsolatedTempDir refuses shared temp roots, the repo, protected roots, .git, home and control bytes', () => {
  const sharedRoots = [
    '/tmp',
    '/private/tmp',
    '/var/tmp',
    '/private/var/tmp',
    tmpdir(),
    realpathSync(tmpdir()),
  ];
  for (const raw of sharedRoots) {
    assert.throws(
      () => assertSafeIsolatedTempDir(raw),
      (error) => isPathUnsafe(error) && /shared temp root/.test(String(error.message)),
      `shared temp root must never be the isolated dir: ${raw}`,
    );
  }

  const workspaceRoot = mkBase('cr-ws-');
  assert.throws(
    () => assertSafeIsolatedTempDir(workspaceRoot, { workspaceRoot }),
    isPathUnsafe,
    'the workspace itself is refused',
  );
  assert.throws(
    () => assertSafeIsolatedTempDir(join(workspaceRoot, 'tmp'), { workspaceRoot }),
    isPathUnsafe,
    'a workspace subdirectory is refused',
  );
  assert.throws(
    () => assertSafeIsolatedTempDir(join(workspaceRoot, 'child'), { protectedProjectRoots: [join(workspaceRoot, 'child')] }),
    isPathUnsafe,
    'a protected project root is refused',
  );

  const base = mkBase('cr-git-');
  assert.throws(() => assertSafeIsolatedTempDir(join(base, '.git', 'tmp')), isPathUnsafe, 'a .git path is refused');
  assert.throws(() => assertSafeIsolatedTempDir(join(base, '.git')), isPathUnsafe, 'the .git dir itself is refused');

  for (const guarded of [homedir(), '/', '/Users', '/etc', join(homedir(), '.ssh'), join(homedir(), '.dsh', 'tmp')]) {
    assert.throws(() => assertSafeIsolatedTempDir(guarded), isPathUnsafe, `guarded host path is refused: ${guarded}`);
  }

  assert.throws(() => assertSafeIsolatedTempDir(''), isPathUnsafe, 'the empty path is refused');
  assert.throws(() => assertSafeIsolatedTempDir('   '), isPathUnsafe, 'a blank path is refused');
  assert.throws(() => assertSafeIsolatedTempDir(`${tmpdir()}/ro\u0000tmp`), isPathUnsafe, 'NUL is refused');
  assert.throws(() => assertSafeIsolatedTempDir(`${tmpdir()}/ro\noneagents-ro-tmp-x`), isPathUnsafe, 'LF is refused');
  assert.throws(() => assertSafeIsolatedTempDir(`${tmpdir()}/ro\roneagents-ro-tmp-x`), isPathUnsafe, 'CR is refused');

  // A dedicated subdirectory of the platform temp root is exactly what is expected.
  const dedicated = mkBase('oneagents-ro-tmp-');
  assert.equal(assertSafeIsolatedTempDir(dedicated), realpathSync(dedicated));
});

test('read-only + a valid isolated temp dir: exactly one writable directory across 2A and 1A', async () => {
  const workspaceRoot = mkBase('cr-ws-');
  const gitDir = join(workspaceRoot, '.git');
  mkdirSync(gitDir);
  const protectedRoot = mkBase('cr-protected-');
  const isolatedTempDir = mkBase('oneagents-ro-tmp-');
  const sibling = mkBase('cr-sibling-');
  const policy = {
    mode: 'read-only',
    workspaceRoot,
    isolatedTempDir,
    protectedProjectRoots: [protectedRoot],
    worktreeGrants: [{ path: gitDir, access: 'rw', source: 'worktree' }],
    pathBoundary: 'strict',
    tempRoots: [],
  };

  assert.deepEqual(sandboxWritableRoots(policy), [isolatedTempDir]);
  assert.deepEqual(deriveWritableRoots(policy), [isolatedTempDir]);

  // Seatbelt: the ONLY writable subpaths are /dev/null and the isolated dir.
  const profile = buildSeatbeltProfile(policy);
  assert.ok(profile.includes(`(allow file-write* (subpath "${isolatedTempDir}"))`));
  assert.equal(profile.split('(allow file-write*').length - 1, 2, 'only /dev/null + the isolated dir are writable');
  assert.ok(!profile.includes(`(allow file-write* (subpath "${workspaceRoot}")`));
  assert.ok(!profile.includes('(allow file-write* (subpath "' + gitDir + '"'));

  // bwrap: bind only the isolated dir and point every temp variable at it.
  const bwrap = buildBwrapArgs(policy);
  assert.deepEqual(bwrapBinds(bwrap), [isolatedTempDir]);
  assert.ok(!bwrap.includes('--tmpfs'), 'no ephemeral /tmp for read-only');
  assert.equal(bwrapEnv(bwrap, 'TMPDIR'), isolatedTempDir);
  assert.equal(bwrapEnv(bwrap, 'TEMP'), isolatedTempDir);
  assert.equal(bwrapEnv(bwrap, 'TMP'), isolatedTempDir);

  // Landlock agrees with Seatbelt / bwrap.
  assert.deepEqual(buildLandlockGrants(policy).readWrite, ['/dev/null', isolatedTempDir]);

  // macOS confine(): TMPDIR/TEMP/TMP are injected INSIDE sandbox-exec via /usr/bin/env.
  const provider = new PathFenceSandboxProvider({}, { platform: 'darwin', probe: () => true });
  const confined = await provider.confine(['node', '-e', 'process.exit(0)'], policy);
  assert.deepEqual(confined.argv.slice(0, 2), ['sandbox-exec', '-p']);
  const envIndex = confined.argv.indexOf('/usr/bin/env');
  assert.ok(envIndex > 0, 'the env prefix must come after the profile and `--`');
  assert.equal(confined.argv[envIndex - 1], '--');
  assert.equal(confined.argv[envIndex + 1], `TMPDIR=${isolatedTempDir}`);
  assert.equal(confined.argv[envIndex + 2], `TEMP=${isolatedTempDir}`);
  assert.equal(confined.argv[envIndex + 3], `TMP=${isolatedTempDir}`);
  assert.deepEqual(confined.argv.slice(-3), ['node', '-e', 'process.exit(0)'], 'the wrapped command stays last');

  // Linux confine(): bwrap already carries --setenv, so the argv stays a plain wrap.
  const linux = new PathFenceSandboxProvider({}, { platform: 'linux', probe: () => true });
  const linuxConfined = await linux.confine(['node', '-e', 'process.exit(0)'], policy);
  assert.deepEqual(linuxConfined.argv.slice(0, 1), ['bwrap']);
  assert.equal(bwrapEnv(linuxConfined.argv, 'TMPDIR'), isolatedTempDir);

  // 1A: writes inside the isolated dir are allowed; workspace / .git / siblings are not.
  const access = (requestedPath, kind) =>
    checkToolPathAccess({ requestedPath, cwd: workspaceRoot, kind, policy });

  const inside = join(isolatedTempDir, 'note.txt');
  assert.deepEqual(access(inside, 'write'), { allowed: true, canonicalPath: inside });
  assert.deepEqual(access(inside, 'read'), { allowed: true, canonicalPath: inside }, 'a strict read still sees its own temp dir');

  for (const denied of [
    join(workspaceRoot, 'denied.txt'),
    join(gitDir, 'HEAD.lock'),
    join(sibling, 'denied.txt'),
  ]) {
    const result = access(denied, 'write');
    assert.equal(result.allowed, false, `write must be denied: ${denied}`);
    assert.equal(result.code, 'PATH_OUT_OF_BOUNDARY');
  }
});

/**
 * The real macOS run: a genuine `sandbox-exec` confine must let the child write
 * inside its isolated temp dir and deny every other write.
 *
 * Guarded by the shared runner probe: inside a nested Seatbelt sandbox (this
 * repository's own CR sandbox, CI containers) `sandbox_apply` is refused, so the
 * case skips instead of reporting a false failure. On a bare macOS host — and in
 * the release/host verification run — it executes for real.
 */
const sandboxExecUsable = (() => {
  if (process.platform !== 'darwin') return false;
  try {
    return defaultSandboxRunnerProbe('sandbox-exec');
  } catch {
    return false;
  }
})();

test('macOS sandbox-exec: read-only writes only inside the isolated temp dir and nowhere else', {
  skip: sandboxExecUsable ? false : 'sandbox-exec is unusable here (non-darwin host or nested Seatbelt sandbox)',
}, async () => {
  const workspaceRoot = mkBase('cr-ws-');
  const gitDir = join(workspaceRoot, '.git');
  mkdirSync(gitDir);
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(workspaceRoot, 'keep.txt'), 'keep\n');
  const isolatedTempDir = mkBase('oneagents-ro-tmp-');
  const sibling = mkBase('cr-sibling-');
  const policy = {
    mode: 'read-only',
    workspaceRoot,
    isolatedTempDir,
    pathBoundary: 'strict',
    tempRoots: [],
  };
  const provider = new PathFenceSandboxProvider({}, { platform: 'darwin', probe: () => true });
  const run = async (code) => {
    const confined = await provider.confine([process.execPath, '-e', code], policy);
    const [bin, ...args] = confined.argv;
    assert.ok(bin !== undefined);
    return spawnSync(bin, args, { encoding: 'utf8' });
  };

  const wrote = await run([
    "const fs=require('fs'),os=require('os'),path=require('path');",
    "const d=fs.mkdtempSync(path.join(os.tmpdir(),'cr-'));",
    "fs.writeFileSync(path.join(d,'ok.txt'),'ok');",
    'console.log(d);',
  ].join(''));
  assert.equal(wrote.status, 0, `writing inside the isolated temp dir must succeed: ${wrote.stderr}`);
  const created = (wrote.stdout ?? '').trim().split('\n').pop() ?? '';
  assert.ok(created.startsWith(isolatedTempDir), `the created path must live inside the isolated dir: ${created}`);

  const denied = [
    { label: 'workspace file', target: join(workspaceRoot, 'denied.txt') },
    { label: 'worktree .git file', target: join(gitDir, 'denied.lock') },
    { label: 'sibling dir under the shared temp root', target: join(sibling, 'denied.txt') },
  ];
  for (const { label, target } of denied) {
    const result = await run(`require('fs').writeFileSync(${JSON.stringify(target)},'x');console.log('WROTE')`);
    assert.notEqual(result.status, 0, `writing the ${label} must fail, but the sandbox allowed it`);
    const stderr = `${result.stderr ?? ''}${result.stdout ?? ''}`;
    assert.match(stderr, /EPERM|Operation not permitted/i, `the ${label} denial must be EPERM: ${stderr}`);
  }
});