/**
 * Path-safety coverage for `HeadlessDshBackend`:
 *  - high-risk host paths are never handed to `--add-dir`, while the legitimate
 *    `~/.1agents/artifacts/<case>` and `~/.1agents/runtime/<role>` spaces pass;
 *  - a REAL linked git worktree grants only its minimal `.git` dirs, never the main
 *    repository working tree root, while a forged `.git` file grants nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { HeadlessDshBackend } from '../dist/executor.js';

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=path-fence@example.test', '-c', 'user.name=Path Fence', ...args], { cwd, stdio: 'pipe' });
}

/** A real git repository plus a linked worktree, both canonical. */
function gitFixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-path-safety-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = join(base, 'main');
  mkdirSync(main);
  git(main, 'init', '--quiet');
  writeFileSync(join(main, 'main.txt'), 'main repository file\n');
  git(main, 'add', 'main.txt');
  git(main, 'commit', '--quiet', '-m', 'init');
  const worktree = join(base, 'worktree');
  git(main, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  return { base, main: realpathSync(main), worktree: realpathSync(worktree) };
}

/** Split a flat argv slice into the paths passed via `--add-dir`. */
function addDirsOf(argv) {
  const out = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--add-dir') out.push(argv[index + 1]);
  }
  return out;
}

/** A headless `dsh` stand-in that echoes its argv slice as the final text. */
async function echoArgvBackend(dir, cwd) {
  const script = join(dir, 'argv.mjs');
  writeFileSync(script,
    "for await (const _ of process.stdin) {}\n"
    + "console.log(JSON.stringify({ type: 'session', sessionId: 's' }));\n"
    + "console.log(JSON.stringify({ type: 'final', sessionId: 's', text: JSON.stringify(process.argv.slice(2)), reason: { kind: 'completed' } }));\n");
  const backend = new HeadlessDshBackend({ directory: join(dir, 'sessions'), command: process.execPath, args: [script] });
  const target = await backend.prepare({ cwd });
  return { backend, target };
}

test('high-risk host paths never reach --add-dir; shared .1agents artifacts/runtime pass', () => {
  const artifactsCase = join(homedir(), '.1agents', 'artifacts', 'case-1');
  const runtimeRole = join(homedir(), '.1agents', 'runtime', 'role-x');
  const sensitive = [
    '/etc',
    join(homedir(), '.ssh'),
    join(homedir(), '.1agents', 'acp-profiles', 'agy2'),
    join(homedir(), '.1agents', 'certs'),
  ];
  const { granted, refused } = HeadlessDshBackend.sanitizeGrantedDirectories([...sensitive, artifactsCase, runtimeRole]);

  // Every sensitive entry is refused and never appears in the grant list.
  assert.ok(refused.length >= sensitive.length, 'each high-risk path must be refused');
  for (const normalized of refused) {
    assert.equal(granted.includes(normalized), false, 'a refused path must never be granted');
  }
  assert.equal(
    granted.some((path) => path === '/etc' || path.endsWith(`${sep}etc`) || path.includes(`${sep}.ssh`)),
    false,
    'no system root or SSH directory may be granted',
  );
  assert.equal(granted.some((path) => path.includes('acp-profiles') || path.includes(`${sep}certs`)), false);

  // The legitimate shared spaces survive (in canonical form).
  assert.ok(granted.some((path) => path.endsWith(join('.1agents', 'artifacts', 'case-1'))), 'artifacts case stays grantable');
  assert.ok(granted.some((path) => path.endsWith(join('.1agents', 'runtime', 'role-x'))), 'runtime role stays grantable');

  // The exact argv handed to dsh contains only the safe dirs (and never cwd).
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-argv-')));
  try {
    const args = HeadlessDshBackend.addDirectoryArguments([...sensitive, artifactsCase, runtimeRole, cwd], cwd);
    const addDirs = addDirsOf(args);
    assert.equal(addDirs.some((path) => path === '/etc' || path.includes(`${sep}.ssh`) || path.includes('acp-profiles')), false);
    assert.ok(addDirs.some((path) => path.endsWith(join('.1agents', 'artifacts', 'case-1'))));
    assert.ok(addDirs.some((path) => path.endsWith(join('.1agents', 'runtime', 'role-x'))));
    assert.equal(addDirs.includes(cwd), false, 'cwd is the working directory, never an added root');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a real linked worktree grants only its minimal .git dirs, never the main working tree root', { skip: !gitAvailable }, async (t) => {
  const repo = gitFixture(t);
  const gitDir = realpathSync(join(repo.main, '.git', 'worktrees', 'worktree'));
  const dirs = HeadlessDshBackend.worktreeGitDirectories(repo.worktree);

  assert.ok(dirs.includes(gitDir), "the worktree's own git directory is granted");
  for (const shared of ['objects', 'refs', 'info']) {
    assert.ok(dirs.includes(join(repo.main, '.git', shared)), `the shared ${shared} store is granted`);
  }
  assert.equal(dirs.includes(repo.main), false, 'the main working tree root is NEVER granted');
  assert.equal(dirs.includes(realpathSync(join(repo.main, '.git'))), false, 'the whole common .git dir is not granted');

  // End to end: the --add-dir argv the run builds carries the git dirs, not the main root/cwd.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-wt-run-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { backend, target } = await echoArgvBackend(dir, repo.worktree);
  const result = await backend.run(target, 'go', { signal: new AbortController().signal });
  assert.equal(result.outcome, 'completed');
  const addDirs = addDirsOf(JSON.parse(result.text));
  assert.ok(addDirs.includes(gitDir), 'the worktree gitdir reaches --add-dir');
  assert.equal(addDirs.includes(repo.main), false, 'the main working tree root never reaches --add-dir');
  assert.equal(addDirs.includes(repo.worktree), false, 'the cwd is never an added root');
});

test('a forged .git file yields zero worktree grants and no extra --add-dir', { skip: !gitAvailable }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-a2a-forged-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspace = join(base, 'workspace');
  const external = join(base, 'external');
  mkdirSync(workspace);
  mkdirSync(external);
  writeFileSync(join(workspace, '.git'), `gitdir: ${external}\n`);

  assert.deepEqual(HeadlessDshBackend.worktreeGitDirectories(workspace), [], 'a forged gitdir grants nothing');

  const dir = join(base, 'run');
  mkdirSync(dir);
  const { backend, target } = await echoArgvBackend(dir, workspace);
  const result = await backend.run(target, 'go', { signal: new AbortController().signal });
  assert.equal(result.outcome, 'completed');
  const addDirs = addDirsOf(JSON.parse(result.text));
  assert.equal(addDirs.includes(realpathSync(external)), false, 'a forged gitdir never reaches --add-dir');
  assert.equal(addDirs.includes(workspace), false, 'the cwd is never an added root');
});
