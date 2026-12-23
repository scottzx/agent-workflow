import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReadOnlyShell, planReadOnlyShell } from '../dist/readonly-shell.js';
import { buildSeatbeltProfile, buildBwrapArgs, PathFenceSandboxProvider } from '../dist/sandbox-provider.js';

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'readonly-shell-'));
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test('T3: strict parser accepts only the whitelisted read-only argv grammar', () => {
  const f = root();
  try {
    const file = join(f.dir, 'a.md');
    const cases = [
      `cat ${file}`,
      `ls -l ${f.dir}`,
      `sed -n 1,10p ${file}`,
      `rg --files ${f.dir}`,
      'git status --short',
      `git show HEAD -- ${file}`,
    ];
    for (const line of cases) {
      const parsed = parseReadOnlyShell(line, [f.dir], f.dir);
      assert.equal(parsed.ok, true, `${line}: ${JSON.stringify(parsed)}`);
      if (parsed.ok) assert.deepEqual(parsed.value.argv, line.trim().split(/\s+/));
    }
    const plan = planReadOnlyShell(parseReadOnlyShell(`cat ${file}`, [f.dir], f.dir).value, true);
    assert.equal(plan.mode, 'read-only');
    assert.equal(plan.network, 'none');
    assert.equal(plan.dryRun, true);
    assert.equal(plan.sandboxRequired, true);
  } finally { f.dispose(); }
});

test('T3: parser rejects shell syntax, expansion, chaining and write-like commands', () => {
  const f = root();
  try {
    const file = join(f.dir, 'a.md');
    const bad = [
      `cat ${file} | rg x`, `cat ${file} > out`, `cat ${file} >> out`, `cat ${file} &`,
      `cat ${file} && rm -rf ${f.dir}`, `cat ${file}; rm x`, 'cat `whoami`', 'cat $(whoami)',
      'cat $HOME/a', 'cat "${HOME}/a"', `cat ${file}\\`, `cat ${file}*`, 'cat ../outside',
      `cat ${join(f.dir, '..', 'secret')}`, 'git push origin main', 'git status --porcelain -uall',
      'sed s/a/b/ ' + file, 'rm ' + file, 'curl https://example.com', 'echo hi', '',
      'cat\n' + file, 'cat ' + file + ' # comment', 'cat -i ' + file,
    ];
    for (const line of bad) {
      assert.equal(parseReadOnlyShell(line, [f.dir], f.dir).ok, false, `must reject: ${JSON.stringify(line)}`);
    }
  } finally { f.dispose(); }
});

test('T3: parser refuses paths outside the declared roots', () => {
  const f = root();
  const outside = root();
  try {
    const secret = join(outside.dir, 'secret.md');
    assert.equal(parseReadOnlyShell(`cat ${secret}`, [f.dir], f.dir).ok, false);
    assert.equal(parseReadOnlyShell('cat secret.md', [f.dir]).ok, false);
    assert.equal(parseReadOnlyShell('cat secret.md', [], outside.dir).ok, false);
    assert.equal(parseReadOnlyShell(`cat ${join(outside.dir, 'secret.md')}`, [outside.dir], f.dir).ok, true);
  } finally { f.dispose(); outside.dispose(); }
});

test('S5: symlink inside an allowed root pointing outside is refused', () => {
  const f = root();
  const outside = root();
  try {
    const secret = join(outside.dir, 'secret.md');
    writeFileSync(secret, 'secret');
    const link = join(f.dir, 'escape.md');
    symlinkSync(secret, link);
    const parsed = parseReadOnlyShell(`cat ${link}`, [f.dir], f.dir);
    assert.equal(parsed.ok, false, 'a symlink escape must not parse as in-root');
    if (!parsed.ok) assert.equal(parsed.reason, 'path_outside_roots');
  } finally { f.dispose(); outside.dispose(); }
});

test('T3: parser rejects each forbidden shell category explicitly', () => {
  const f = root();
  try {
    const file = join(f.dir, 'a.md');
    const categories = {
      pipeline: `cat ${file} | rg x`,
      redirect: `cat ${file} > out`,
      append: `cat ${file} >> out`,
      command_substitution: `cat $(whoami)`,
      backtick_substitution: 'cat `whoami`',
      chaining: `cat ${file}; rm x`,
      background: `cat ${file} &`,
      env_expansion: 'cat $HOME/a',
      glob_star: `cat ${file}*`,
      glob_question: `cat ${file}?`,
      traversal: `cat ${f.dir}/../secret.md`,
    };
    for (const [name, line] of Object.entries(categories)) {
      const parsed = parseReadOnlyShell(line, [f.dir], f.dir);
      assert.equal(parsed.ok, false, `${name} must be rejected: ${JSON.stringify(line)}`);
      if (!parsed.ok) assert.ok(parsed.reason.length > 0, `${name} needs a reason`);
    }
  } finally { f.dispose(); }
});

test('T3: fuzz-ish adversarial corpus never yields an unsafe plan', () => {
  const f = root();
  try {
    const alphabet = ['|', '&', ';', '<', '>', '$', '`', '"', "'", '\\', '*', '?', '(', ')', '{', '}', '\n', ' '];
    for (const ch of alphabet) {
      for (const command of ['cat', 'ls', 'git status', 'sed -n 1p']) {
        const line = `${command} ${ch} ${join(f.dir, 'a.md')}`;
        const parsed = parseReadOnlyShell(line, [f.dir], f.dir);
        if (!parsed.ok) continue;
        assert.equal(parsed.value.argv.some(arg => arg.includes(ch)), false, `unsafe token survived: ${JSON.stringify(line)}`);
      }
    }
  } finally { f.dispose(); }
});

test('T3: sandbox builders enforce network: none and fail closed on unsupported hosts', async () => {
  const base = { mode: 'read-only', workspaceRoot: '/work/ws' };
  const withNetwork = buildSeatbeltProfile({ ...base, network: 'none' });
  assert.ok(withNetwork.includes('(deny network*)'));
  assert.ok(!buildSeatbeltProfile(base).includes('(deny network*)'));
  assert.ok(buildBwrapArgs({ ...base, network: 'none' }).includes('--unshare-net'));
  assert.ok(!buildBwrapArgs(base).includes('--unshare-net'));
  const provider = new PathFenceSandboxProvider({}, { platform: 'win32', probe: () => true });
  await assert.rejects(
    provider.confine(['cat', 'a.md'], { ...base, network: 'none' }),
    (error) => error?.code === 'SANDBOX_UNAVAILABLE',
  );
});

test('T3: fail closed with SANDBOX_UNAVAILABLE when no backend runner is usable', async () => {
  const policy = { mode: 'read-only', workspaceRoot: '/work/ws', network: 'none' };
  for (const platform of ['darwin', 'linux']) {
    const provider = new PathFenceSandboxProvider({}, { platform, probe: () => false });
    await assert.rejects(
      provider.confine(['cat', 'a.md'], policy),
      (error) => error?.code === 'SANDBOX_UNAVAILABLE',
      `${platform} must not fall back to unconfined execution`,
    );
  }
});
