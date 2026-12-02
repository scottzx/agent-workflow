import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  canonicalizePath,
  isPathUnder,
  assertSafeExtraRoot,
  checkToolPathAccess,
  deriveReadableRoots,
  deriveWritableRoots,
  detectWorktreeGitGrants,
  PATH_BOUNDARY_HINT,
} from '../dist/roots.js';

function makeBase() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-path-fence-roots-'));
  return base;
}

function git(args, cwd) {
  return execFileSync('git', ['-c', 'user.email=fence@example.com', '-c', 'user.name=fence', ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('canonicalizePath resolves relative paths and closes ../.. escape', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const inside = canonicalizePath('a/b.txt', ws);
    assert.equal(inside, join(realpathSync(ws), 'a', 'b.txt'));
    const escaped = canonicalizePath('../outside.txt', ws);
    assert.equal(escaped, join(realpathSync(base), 'outside.txt'));
    assert.equal(isPathUnder(escaped, realpathSync(base)), true);
    assert.equal(isPathUnder(escaped, realpathSync(ws)), false);
    assert.throws(() => canonicalizePath('bad\0path'), /NUL/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('isPathUnder uses separator-aware prefixes (no /tmp/a vs /tmp/ab confusion)', () => {
  const base = makeBase();
  try {
    const a = join(base, 'a');
    const ab = join(base, 'ab');
    mkdirSync(a);
    mkdirSync(ab);
    const ca = canonicalizePath(a);
    const cab = canonicalizePath(ab);
    assert.equal(isPathUnder(cab, ca), false);
    assert.equal(isPathUnder(ca, cab), false);
    assert.equal(isPathUnder(join(ca, 'child'), ca), true);
    assert.equal(isPathUnder(ca, ca), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('canonicalizePath closes symlink escape for a to-be-created file', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    symlinkSync(outside, join(ws, 'escape'));
    const canonical = canonicalizePath('escape/secret.txt', ws);
    assert.equal(canonical, join(realpathSync(outside), 'secret.txt'));
    assert.equal(isPathUnder(canonical, realpathSync(ws)), false);
    const result = checkToolPathAccess({
      requestedPath: 'escape/secret.txt',
      cwd: ws,
      kind: 'write',
      policy: { mode: 'workspace-write', workspaceRoot: ws, tempRoots: [join(base, 'tmpx')] },
    });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'PATH_OUT_OF_BOUNDARY');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M1: canonicalizePath applies ".." AFTER following a symlink (no lexical collapse)', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    const external = join(base, 'outside', 'sub');
    mkdirSync(ws);
    mkdirSync(external, { recursive: true });
    writeFileSync(join(base, 'outside', 'secret.txt'), 'top-secret');
    symlinkSync(external, join(ws, 'link'));
    // Build the traversal by string concatenation: path.join/resolve would fold
    // `link/..` lexically to `<ws>` and reintroduce the hole.
    const requested = `${ws}/link/../secret.txt`;
    const canonical = canonicalizePath(requested, ws);
    assert.equal(
      canonical,
      join(realpathSync(join(base, 'outside')), 'secret.txt'),
      'must resolve the link first (/outside/sub) then apply .. (/outside)',
    );
    assert.equal(isPathUnder(canonical, realpathSync(ws)), false);
    const result = checkToolPathAccess({
      requestedPath: requested,
      cwd: ws,
      kind: 'read',
      policy: { mode: 'workspace-write', workspaceRoot: ws, tempRoots: [] },
    });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'PATH_OUT_OF_BOUNDARY');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('checkToolPathAccess allows inside paths and denies outside paths with actionable reason', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, 'file.txt'), 'hi');
    const policy = { mode: 'workspace-write', workspaceRoot: ws, tempRoots: [join(base, 'tmpx')] };
    assert.equal(checkToolPathAccess({ requestedPath: 'file.txt', cwd: ws, kind: 'read', policy }).allowed, true);
    assert.equal(
      checkToolPathAccess({ requestedPath: join(ws, 'file.txt'), cwd: ws, kind: 'write', policy }).allowed,
      true,
    );
    const deniedAbs = checkToolPathAccess({ requestedPath: '/etc/passwd', cwd: ws, kind: 'read', policy });
    assert.equal(deniedAbs.allowed, false);
    assert.equal(deniedAbs.code, 'PATH_OUT_OF_BOUNDARY');
    assert.match(deniedAbs.reason, /outside the read boundary/);
    assert.match(deniedAbs.hint, /request_directory_access/);
    assert.doesNotMatch(deniedAbs.hint, /danger-full-access/);
    assert.equal(deniedAbs.hint, PATH_BOUNDARY_HINT);
    const deniedTraversal = checkToolPathAccess({ requestedPath: '../../etc/passwd', cwd: ws, kind: 'read', policy });
    assert.equal(deniedTraversal.allowed, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('checkToolPathAccess respects ro bonus roots for reads but not writes and read-only mode blocks writes', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    const ro = join(base, 'ro-extra');
    mkdirSync(ws);
    mkdirSync(ro);
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: ws,
      extraRoots: [{ path: ro, access: 'ro' }],
      tempRoots: [join(base, 'tmpx')],
    };
    assert.equal(checkToolPathAccess({ requestedPath: join(ro, 'x'), cwd: ws, kind: 'read', policy }).allowed, true);
    assert.equal(checkToolPathAccess({ requestedPath: join(ro, 'x'), cwd: ws, kind: 'write', policy }).allowed, false);

    const readOnlyPolicy = { mode: 'read-only', workspaceRoot: ws, tempRoots: [join(base, 'tmpx')] };
    assert.deepEqual(deriveWritableRoots(readOnlyPolicy), []);
    assert.equal(
      checkToolPathAccess({ requestedPath: 'file.txt', cwd: ws, kind: 'write', policy: readOnlyPolicy }).allowed,
      false,
    );
    assert.equal(
      checkToolPathAccess({ requestedPath: 'file.txt', cwd: ws, kind: 'read', policy: readOnlyPolicy }).allowed,
      true,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('deriveWritableRoots/deriveReadableRoots dedupe canonical roots', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    const ro = join(base, 'ro');
    const rw = join(base, 'rw');
    const t1 = join(base, 't1');
    for (const dir of [ws, ro, rw, t1]) mkdirSync(dir);
    const policy = {
      mode: 'workspace-write',
      workspaceRoot: ws,
      extraRoots: [
        { path: ro, access: 'ro' },
        { path: rw, access: 'rw' },
        { path: rw, access: 'rw' },
      ],
      tempRoots: [t1, t1],
    };
    const writable = deriveWritableRoots(policy);
    assert.equal(writable.includes(realpathSync(ws)), true);
    assert.equal(writable.includes(realpathSync(rw)), true);
    assert.equal(writable.includes(realpathSync(ro)), false);
    assert.equal(writable.includes(realpathSync(t1)), true);
    assert.equal(new Set(writable).size, writable.length);
    const readable = deriveReadableRoots(policy);
    assert.equal(readable.includes(realpathSync(ro)), true);
    assert.equal(readable.includes(realpathSync(rw)), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('assertSafeExtraRoot refuses sensitive host paths and their children', () => {
  const home = realpathSync(homedir());
  const refused = [
    '/',
    '/Users',
    home,
    join(home, '.ssh'),
    join(home, '.ssh', 'id_rsa'),
    join(home, '.dsh'),
    join(home, '.dsh', 'nested'),
    join(home, '.config', '1agents'),
    join(home, '.docker'),
    join(home, '.kube'),
    join(home, '.git-credentials'),
    join(home, '.config', 'gh'),
    join(home, 'Library', 'Keychains'),
    '/var/run/docker.sock',
    '/etc',
  ];
  for (const path of refused) {
    assert.throws(() => assertSafeExtraRoot(path), /protected host path/, `expected refusal for ${path}`);
  }
  const base = makeBase();
  try {
    assert.equal(assertSafeExtraRoot(base), realpathSync(base));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('S1: high-risk blacklist protects both the passwd home and a rewritten $HOME', () => {
  const realHome = userInfo().homedir;
  const originalHome = process.env.HOME;
  const fake = mkdtempSync(join(tmpdir(), 'dsh-fake-home-'));
  try {
    process.env.HOME = fake;
    // A rewritten $HOME becomes a protected home directory itself.
    assert.throws(() => assertSafeExtraRoot(fake), /protected host path/);
    // The real passwd home stays protected even though $HOME points elsewhere.
    assert.throws(() => assertSafeExtraRoot(realHome), /protected host path/);
    assert.throws(() => assertSafeExtraRoot(join(realHome, '.ssh')), /protected host path/);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(fake, { recursive: true, force: true });
  }
});

test('M1: canonicalizePath expands a leading ~ home prefix like the host and leaves ~user literal', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const home = realpathSync(homedir());
    // `~` expands to the real home directory, NOT a relative path under the workspace.
    assert.equal(canonicalizePath('~', ws), home);
    const sshKey = canonicalizePath('~/.ssh/id_rsa', ws);
    assert.equal(sshKey, join(home, '.ssh', 'id_rsa'));
    assert.equal(isPathUnder(sshKey, realpathSync(ws)), false);
    // A named-user home (`~otheruser`) stays literal and lands inside the workspace.
    assert.equal(canonicalizePath('~otheruser/foo', ws), join(realpathSync(ws), '~otheruser', 'foo'));
    // The expanded home paths are refused as extra roots.
    assert.throws(() => assertSafeExtraRoot('~'), (error) => error.code === 'PATH_UNSAFE');
    assert.throws(() => assertSafeExtraRoot('~/.ssh'), (error) => error.code === 'PATH_UNSAFE');
    assert.throws(() => assertSafeExtraRoot('~/.aws'), (error) => error.code === 'PATH_UNSAFE');
    assert.throws(() => assertSafeExtraRoot('~/.dsh'), (error) => error.code === 'PATH_UNSAFE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('S1: granting the home directory itself is refused with a precise home-directory message', () => {
  const home = realpathSync(homedir());
  assert.throws(
    () => assertSafeExtraRoot(home),
    (error) => {
      assert.equal(error.code, 'PATH_UNSAFE');
      assert.match(error.message, /is itself the protected host path/);
      assert.match(error.message, /\[home directory\]/);
      assert.doesNotMatch(error.message, /\.docker\/run\/docker\.sock/);
      return true;
    },
  );
});

test('detectWorktreeGitGrants yields minimal grants and a real git worktree can run status/diff', () => {
  const base = makeBase();
  try {
    const main = join(base, 'main');
    mkdirSync(main);
    git(['init', '-q'], main);
    writeFileSync(join(main, 'secret.txt'), 'classified\n');
    git(['add', '.'], main);
    git(['commit', '-qm', 'init'], main);
    const wt = join(base, 'wt');
    git(['worktree', 'add', '-q', '-b', 'feature', wt], main);

    const grants = detectWorktreeGitGrants(wt);
    assert.ok(grants.length > 0, 'expected worktree grants');
    const realMainGit = realpathSync(join(main, '.git'));
    const realMain = realpathSync(main);
    const gitdirGrant = grants.find((g) => g.access === 'rw');
    assert.ok(gitdirGrant, 'expected a read-write gitdir grant');
    for (const grant of grants) {
      assert.equal(isPathUnder(grant.path, realMainGit), true, `${grant.path} should live under the main .git`);
      assert.notEqual(grant.path, realMain, 'the main working tree root must never be granted');
    }
    assert.ok(grants.some((g) => g.path.endsWith(join('.git', 'objects'))), 'expected commondir objects grant');

    // The worktree really works: status and diff are clean/successful.
    assert.equal(git(['status', '--porcelain'], wt), '');
    assert.equal(git(['diff', '--stat'], wt), '');
    writeFileSync(join(wt, 'feature.txt'), 'x\n');
    assert.match(git(['status', '--porcelain'], wt), /feature\.txt/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('detectWorktreeGitGrants returns [] for a normal repository', () => {
  const base = makeBase();
  try {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(['init', '-q'], repo);
    assert.deepEqual(detectWorktreeGitGrants(repo), []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('M1: a forged <cwd>/.git file (gitdir: <ordinary external dir>) yields no worktree grants', () => {
  const base = makeBase();
  try {
    const ws = join(base, 'ws');
    const external = join(base, 'external');
    mkdirSync(ws);
    mkdirSync(external);
    // A forged `.git` file points at an ordinary directory that is NOT
    // `<repo>/.git/worktrees/<name>`. The strict structural check must reject it
    // instead of turning `external` into an rw-granted worktree git dir.
    writeFileSync(join(ws, '.git'), `gitdir: ${external}\n`);
    assert.deepEqual(detectWorktreeGitGrants(ws), []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

