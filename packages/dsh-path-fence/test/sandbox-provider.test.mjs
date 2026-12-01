import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSeatbeltProfile,
  buildSeatbeltArgs,
  buildBwrapArgs,
  buildLandlockGrants,
  sbplString,
  PathFenceSandboxProvider,
  applySandboxProvider,
  resolvePathFencePolicy,
} from '../dist/sandbox-provider.js';
import { PathFenceService } from '../dist/session-state.js';
import { detectWorktreeGitGrants } from '../dist/roots.js';

// General temp dirs prefer the OS temp root; a test needing isolation from a
// writable /tmp (the macOS read-isolation case) passes an explicit parent.
function mkBase(prefix, parent = tmpdir()) {
  return mkdtempSync(join(parent, prefix));
}

test('seatbelt profile grants writes and denies all other writes by default', () => {
  const dirs = { ws: '/work/ws', rw: '/work/rw', tmp: '/work/tmp' };
  const profile = buildSeatbeltProfile({
    mode: 'workspace-write',
    workspaceRoot: dirs.ws,
    extraRoots: [{ path: dirs.rw, access: 'rw' }],
    tempRoots: [dirs.tmp],
  });
  assert.match(profile, /^\(version 1\) \(allow default\) \(deny file-write\*\)/);
  assert.ok(profile.includes('(allow file-write* (literal "/dev/null"))'));
  assert.ok(profile.includes(`(subpath "${dirs.ws}")`));
  assert.ok(profile.includes(`(subpath "${dirs.rw}")`));
  assert.ok(profile.includes(`(subpath "${dirs.tmp}")`));
  assert.ok(!profile.includes('deny file-read*'), 'reads stay unrestricted without strict isolation');
});

test('strict seatbelt profile denies protected roots before re-allowing readable roots + ancestors', () => {
  const profile = buildSeatbeltProfile({
    mode: 'workspace-write',
    workspaceRoot: '/work/wt',
    pathBoundary: 'strict',
    protectedProjectRoots: ['/work/main'],
    extraRoots: [{ path: '/work/ro', access: 'ro' }],
    worktreeGrants: [{ path: '/work/main/.git/worktrees/wt', access: 'rw', source: 'worktree' }],
    tempRoots: ['/work/tmp'],
  });
  const denyIndex = profile.indexOf('(deny file-read*');
  const allowIndex = profile.indexOf('(allow file-read*');
  assert.ok(denyIndex >= 0, 'expected a deny file-read* rule');
  assert.ok(allowIndex > denyIndex, 'readable allow must come AFTER the protected deny (last-match-wins)');
  assert.ok(profile.includes('(deny file-read* (subpath "/work/main"))'));
  assert.ok(profile.includes('(allow file-read* '));
  assert.ok(profile.includes('(subpath "/work/wt")'));
  assert.ok(profile.includes('(subpath "/work/ro")'));
  assert.ok(profile.includes('(subpath "/work/main/.git/worktrees/wt")'));
  assert.ok(profile.includes('(allow file-read-metadata '), 'ancestor metadata traversal must be allowed');
});

test('sbplString escapes quotes/backslashes and rejects NUL or newline (fail-closed)', () => {
  assert.equal(sbplString('/a"b\\c'), '"/a\\"b\\\\c"');
  assert.throws(() => sbplString('/tmp/\0bad'), (error) => error.code === 'SBPL_UNSAFE');
  assert.throws(() => sbplString('/tmp/bad\nrule'), (error) => error.code === 'SBPL_UNSAFE');
});

test('bwrap binds every writable root (workspace + rw extra + worktree)', () => {
  const args = buildBwrapArgs({
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    extraRoots: [{ path: '/work/rw', access: 'rw' }],
    worktreeGrants: [{ path: '/work/wt/.git', access: 'rw', source: 'worktree' }],
    tempRoots: ['/work/tmp'],
  });
  assert.deepEqual(args.slice(0, 9), ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']);
  assert.ok(args.includes('--tmpfs'));
  const bindTargets = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--bind') bindTargets.push(args[i + 1]);
  assert.ok(bindTargets.includes('/work/ws'));
  assert.ok(bindTargets.includes('/work/rw'));
  assert.ok(bindTargets.includes('/work/wt/.git'));
  assert.ok(bindTargets.includes('/work/tmp'));
  const readOnly = buildBwrapArgs({ mode: 'read-only', workspaceRoot: '/work/ws', tempRoots: [] });
  assert.ok(!readOnly.includes('--bind'));
});

test('landlock grants read-write on every writable root and read-only on /', () => {
  const grants = buildLandlockGrants({
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    extraRoots: [{ path: '/work/rw', access: 'rw' }],
    tempRoots: ['/work/tmp'],
  });
  assert.deepEqual(grants.readOnly, ['/']);
  assert.ok(grants.readWrite.includes('/dev/null'));
  assert.ok(grants.readWrite.includes('/work/ws'));
  assert.ok(grants.readWrite.includes('/work/rw'));
  assert.ok(grants.readWrite.includes('/work/tmp'));
  const roGrants = buildLandlockGrants({ mode: 'read-only', workspaceRoot: '/work/ws', tempRoots: [] });
  assert.deepEqual(roGrants.readWrite, ['/dev/null']);
});

const alwaysAvailable = () => true;
const neverAvailable = () => false;

test('confine builds platform argv with a usable runner (probe injected)', async () => {
  const darwin = new PathFenceSandboxProvider({}, { platform: 'darwin', probe: alwaysAvailable });
  const confined = await darwin.confine(['/bin/echo', 'hi'], {
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    tempRoots: ['/work/tmp'],
    pathBoundary: 'standard',
  });
  assert.equal(confined.argv[0], 'sandbox-exec');
  assert.equal(confined.argv[1], '-p');
  assert.equal(confined.argv[3], '--');
  assert.deepEqual(confined.argv.slice(4), ['/bin/echo', 'hi']);
  assert.equal(confined.enforcement, 'full');
  assert.deepEqual(confined.denialSignatures, ['operation not permitted']);
  assert.ok(confined.runnerFailureRules.length > 0, 'seatbelt must return runner failure rules');
  assert.ok(confined.runnerFailureRules[0].fatalSignatures.includes('sandbox-exec:'));

  const linux = new PathFenceSandboxProvider({}, { platform: 'linux', probe: alwaysAvailable });
  const linuxConfined = await linux.confine(['/bin/echo'], {
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    tempRoots: ['/work/tmp'],
  });
  assert.equal(linuxConfined.argv[0], 'bwrap');
  assert.ok(linuxConfined.argv.includes('--ro-bind'));
  assert.equal(linuxConfined.enforcement, 'full');
  assert.ok(linuxConfined.runnerFailureRules[0].fatalSignatures.includes('bwrap:'));
  assert.deepEqual(
    linuxConfined.denialSignatures,
    ['read-only file system'],
    'bwrap speaks only its own EROFS dialect; the Landlock EACCES signature must not leak in',
  );

  // Under strict read isolation bwrap is only partially enforcing (no Seatbelt-grade protected read denies).
  const strictLinux = await linux.confine(['/bin/echo'], {
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    pathBoundary: 'strict',
    protectedProjectRoots: ['/work/main'],
    tempRoots: ['/work/tmp'],
  });
  assert.equal(strictLinux.enforcement, 'partial');
});

test('confine fails closed on danger-full-access / invalid modes (SANDBOX_UNAVAILABLE, never passthrough)', async () => {
  const darwin = new PathFenceSandboxProvider({}, { platform: 'darwin', probe: alwaysAvailable });
  await assert.rejects(
    darwin.confine(['/bin/echo', 'hi'], { mode: 'danger-full-access', workspaceRoot: '/work/ws' }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE',
  );
  await assert.rejects(
    darwin.confine(['/bin/echo', 'hi'], { mode: 'not-a-mode', workspaceRoot: '/work/ws' }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE',
  );
});

test('confine throws SANDBOX_UNAVAILABLE when the runner probe fails', async () => {
  const darwin = new PathFenceSandboxProvider({}, { platform: 'darwin', probe: neverAvailable });
  await assert.rejects(
    darwin.confine(['/bin/echo'], { mode: 'workspace-write', workspaceRoot: '/work/ws' }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE',
  );
  const linux = new PathFenceSandboxProvider({}, { platform: 'linux', probe: neverAvailable });
  await assert.rejects(
    linux.confine(['/bin/echo'], { mode: 'workspace-write', workspaceRoot: '/work/ws' }),
    (error) => error.code === 'SANDBOX_UNAVAILABLE',
  );
  const win32 = new PathFenceSandboxProvider({}, { platform: 'win32', probe: alwaysAvailable });
  await assert.rejects(
    win32.confine(['x'], { mode: 'workspace-write', workspaceRoot: '/w' }),
    /SANDBOX_UNAVAILABLE|no local sandbox backend/,
  );
});

test('resolvePathFencePolicy folds additionalWritableRoots into read-write extra roots and argv', async () => {
  const ctx = { sessions: { get: () => undefined }, pathFence: undefined };
  const policy = {
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    additionalWritableRoots: ['/work/extra'],
    tempRoots: ['/work/tmp'],
  };
  const resolved = resolvePathFencePolicy(ctx, policy);
  assert.ok(
    resolved.extraRoots.some((root) => root.path === '/work/extra' && root.access === 'rw'),
    'additionalWritableRoots must become rw extra roots',
  );
  const provider = new PathFenceSandboxProvider(ctx, { platform: 'darwin', probe: alwaysAvailable });
  const confined = await provider.confine(['/bin/echo'], policy);
  assert.ok(confined.argv.join(' ').includes('/work/extra'), 'additional writable root must reach the profile');
});

test('S2: applySandboxProvider fails closed when a sandbox service already exists (no silent overwrite)', () => {
  for (const [label, ctx] of [
    ['via get', { get: (name) => (name === 'sandbox' ? { confine() {} } : undefined), provide(_n, v) { this._provided = v; } }],
    ['via ctx.sandbox', { sandbox: { confine() {} }, provide(_n, v) { this._provided = v; } }],
  ]) {
    assert.throws(
      () => applySandboxProvider(ctx, { platform: 'darwin', probe: alwaysAvailable }),
      /id: sandbox|already registered|remove the official/i,
      `expected a clear conflict error (${label})`,
    );
    assert.equal(ctx._provided, undefined, `must not register over an existing sandbox (${label})`);
  }

  // No existing service: it registers the provider cleanly.
  const fresh = { get: () => undefined, provide(name, value) { if (name === 'sandbox') this._provided = value; } };
  const provider = applySandboxProvider(fresh, { platform: 'darwin', probe: alwaysAvailable });
  assert.equal(fresh._provided, provider);
  assert.equal(fresh.sandbox, provider);
});

// ---------------------------------------------------------------------------
// Real macOS kernel enforcement test. Skips when sandbox-exec cannot apply
// (e.g. already running inside a host seatbelt that forbids nested sandboxing).
// ---------------------------------------------------------------------------

function sandboxExecUsable() {
  if (platform() !== 'darwin') return { ok: false, reason: 'not darwin' };
  const probe = spawnSync('sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    return { ok: false, reason: `sandbox-exec cannot apply here (status ${String(probe.status)}: ${(probe.stderr || '').trim() || 'no stderr'})` };
  }
  return { ok: true };
}

function git(args, cwd) {
  return spawnSync('git', ['-c', 'user.email=fence@example.com', '-c', 'user.name=fence', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('real sandbox-exec enforces strict read isolation, worktree .git grants and dynamic grants', async (t) => {
  const usable = sandboxExecUsable();
  if (!usable.ok) {
    t.skip(`real sandbox-exec test skipped: ${usable.reason}`);
    return;
  }
  // S10: the read-isolation fixture must live OUTSIDE the writable /tmp and
  // os.tmpdir() areas (Seatbelt re-allows temp roots after the protected deny),
  // so use an independent temp root under $HOME and clean it in finally.
  const base = mkBase('.dsh-fence-kernel-', homedir());
  const extrasBase = mkBase('.dsh-fence-extras-', homedir());
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(extrasBase, { recursive: true, force: true });
  });
  try {
    const main = join(base, 'main');
    mkdirSync(main);
    git(['init', '-q'], main);
    writeFileSync(join(main, 'secret.txt'), 'classified\n');
    git(['add', '.'], main);
    git(['commit', '-qm', 'init'], main);
    const wt = join(base, 'wt');
    git(['worktree', 'add', '-q', '-b', 'feature', wt], main);

    const extraRo = join(extrasBase, 'ro');
    const extraRw = join(extrasBase, 'rw');
    mkdirSync(extraRo);
    mkdirSync(extraRw);
    writeFileSync(join(extraRo, 'readable.txt'), 'ro\n');

    const sessions = new Map();
    const ctx = { sessions: { get: (id) => sessions.get(id) }, pathFence: undefined };
    const service = new PathFenceService(ctx, {});
    await service.init();
    ctx.pathFence = service;
    const session = { id: 'session-kernel-1', header: { cwd: wt }, events: [], append(type, data) { this.events.push({ type, data }); } };
    sessions.set(session.id, session);
    service.setPathBoundary(session, { boundary: 'strict', protectedProjectRoots: [base] });

    const provider = new PathFenceSandboxProvider(ctx, { platform: 'darwin', probe: alwaysAvailable });
    const run = async (argv) => {
      const confined = await provider.confine(argv, { mode: 'workspace-write', workspaceRoot: wt, sessionId: session.id });
      return spawnSync(confined.argv[0], confined.argv.slice(1), { encoding: 'utf8' });
    };
    const readOk = async (path) => (await run(['/bin/cat', path])).status === 0;
    const writeOk = async (path) => {
      const r = await run(['/bin/sh', '-c', `printf x >> ${JSON.stringify(path)}`]);
      return r.status === 0;
    };

    // Worktree read/write succeeds.
    assert.equal(await readOk(join(wt, 'secret.txt')), true, 'worktree file should be readable');
    assert.equal((await run(['/bin/sh', '-c', `printf hi > ${JSON.stringify(join(wt, 'ok.txt'))}`])).status, 0, 'worktree write should succeed');

    // Main repo source read/write fails at the kernel (EPERM).
    assert.equal(await readOk(join(main, 'secret.txt')), false, 'main repo source must be unreadable');
    assert.equal(await writeOk(join(main, 'secret.txt')), false, 'main repo source must be unwritable');

    // Dynamic ro grant: read succeeds, write fails.
    service.grantRoot(session, { path: extraRo, access: 'ro', source: 'user' });
    assert.equal(await readOk(join(extraRo, 'readable.txt')), true, 'dynamically granted ro dir should be readable');
    assert.equal(await writeOk(join(extraRo, 'new.txt')), false, 'ro grant must not allow writes');

    // Dynamic rw grant: read and write both succeed.
    service.grantRoot(session, { path: extraRw, access: 'rw', source: 'user' });
    assert.equal((await run(['/bin/sh', '-c', `printf hi > ${JSON.stringify(join(extraRw, 'a.txt'))}`])).status, 0, 'rw grant should allow writes');
    assert.equal(await readOk(join(extraRw, 'a.txt')), true, 'rw grant should allow reads');

    // Revoke rw grant: writes fail again immediately.
    service.revokeRoot(session, extraRw);
    assert.equal(await writeOk(join(extraRw, 'b.txt')), false, 'revoked rw grant must fail writes immediately');

    // Real git worktree command works, but reading main repo source still fails.
    assert.equal((await run(['/usr/bin/env', 'git', '-C', wt, 'status', '--porcelain'])).status, 0, 'git status should succeed under the fence');
    assert.equal(await readOk(join(main, 'secret.txt')), false, 'main repo source stays isolated during git status');
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(extrasBase, { recursive: true, force: true });
  }
});
