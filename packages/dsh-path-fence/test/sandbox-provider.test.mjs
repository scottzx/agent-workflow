import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import {
  buildSeatbeltProfile,
  buildSeatbeltArgs,
  buildBwrapArgs,
  buildLandlockGrants,
  sbplString,
  PathFenceSandboxProvider,
} from '../dist/sandbox-provider.js';
import { PathFenceService } from '../dist/session-state.js';
import { detectWorktreeGitGrants } from '../dist/roots.js';

function mkBase(prefix) {
  return mkdtempSync(join(homedir(), prefix));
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

test('PathFenceSandboxProvider.confine builds platform argv and passthroughs danger-full-access', async () => {
  const darwin = new PathFenceSandboxProvider({}, { platform: 'darwin' });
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

  const full = await darwin.confine(['/bin/echo', 'hi'], { mode: 'danger-full-access', workspaceRoot: '/work/ws' });
  assert.deepEqual(full.argv, ['/bin/echo', 'hi']);
  assert.equal(full.enforcement, 'none');

  const linux = new PathFenceSandboxProvider({}, { platform: 'linux' });
  const linuxConfined = await linux.confine(['/bin/echo'], {
    mode: 'workspace-write',
    workspaceRoot: '/work/ws',
    tempRoots: ['/work/tmp'],
  });
  assert.equal(linuxConfined.argv[0], 'bwrap');
  assert.ok(linuxConfined.argv.includes('--ro-bind'));

  await assert.rejects(
    new PathFenceSandboxProvider({}, { platform: 'win32' }).confine(['x'], { mode: 'workspace-write', workspaceRoot: '/w' }),
    /SANDBOX_UNAVAILABLE|no local sandbox backend/,
  );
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
  const base = mkBase('.dsh-fence-kernel-');
  const extrasBase = mkBase('.dsh-fence-extras-');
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

    const provider = new PathFenceSandboxProvider(ctx, { platform: 'darwin' });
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
