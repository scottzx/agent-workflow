/**
 * PR-S1: the bundled `acp-service` skill as the single source of truth, and the multi-agent global
 * sync subcommand (`acp-service skill status|install|uninstall`).
 *
 * Every case runs against a throwaway `$HOME`: the real user home is never read or written, and the
 * bundled skill is only ever the repo's own `skills/acp-service`.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  ACP_SKILL_AGENTS,
  ACP_PROFILE_DIR,
  ACP_SKILL_MARKER,
  ACP_SKILL_NAME,
  acpSkillStatus,
  acpSkillTargets,
  bundledAcpSkillDir,
  describeAcpSkillState,
  discoverAcpProfileHomes,
  installAcpSkill,
  uninstallAcpSkill,
} from '../src/skill-install.js';
import { validateSkillFrontmatter } from '../src/roles/worktree-projection.js';
import { runSkillCli } from '../bin/skill.js';

const SKILL_DIR = bundledAcpSkillDir();
const SKILL_SOURCE = await realpath(SKILL_DIR);

/** Every agent home the fixture claims is installed, plus the ACP profile `agy2`. */
const INSTALLED_HOMES = [
  '.agents',
  '.claude',
  '.codex',
  '.dsh',
  '.gemini',
  '.gemini/antigravity',
  '.config/magpie/library',
];

async function fakeHome(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'acp-skill-install-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  for (const dir of INSTALLED_HOMES) await mkdir(join(home, dir), { recursive: true });
  // An ACP isolated profile: its own tree with its own `.agents/skills`.
  await mkdir(join(home, ACP_PROFILE_DIR, 'agy2'), { recursive: true });
  return { root, home };
}

// ---------------------------------------------------------------------------------------------
// 1. The bundled source itself: valid frontmatter and a clean reference document.
// ---------------------------------------------------------------------------------------------
test('the bundled acp-service skill declares valid frontmatter', async () => {
  const text = await readFile(join(SKILL_SOURCE, 'SKILL.md'), 'utf8');
  assert.notEqual(text.charCodeAt(0), 0xfeff, 'SKILL.md must not start with a UTF-8 BOM');
  const parsed = validateSkillFrontmatter(text, ACP_SKILL_NAME);
  assert.equal(parsed.name, ACP_SKILL_NAME);
  // The description must cover the capabilities this PR documents, or the skill stops triggering.
  for (const topic of ['工作台', 'routingRoleId', '只读', '交接单', '蒸馏', 'skill install']) {
    assert.ok(parsed.description.includes(topic), `description must mention ${topic}`);
  }
  assert.ok(text.includes('>=22.15.0'), 'the documented minimum Node version must match package.json');
  assert.ok(text.includes('references/workbench-and-dispatch.md'), 'SKILL.md must link the new reference');
});

test('references/workbench-and-dispatch.md exists and carries no host paths or credentials', async () => {
  const text = await readFile(join(SKILL_SOURCE, 'references/workbench-and-dispatch.md'), 'utf8');
  assert.ok(text.includes('/workbench/ui/'));
  assert.ok(text.includes('/workbench/telemetry/sessions'));
  assert.ok(text.includes('distill-evidence'));
  assert.ok(text.includes('a2a_session_handoff'));
  assert.doesNotMatch(text, /\/Users\/[A-Za-z0-9._-]+/, 'no local user paths');
  assert.doesNotMatch(text, /\/(?:home|root)\/[A-Za-z0-9._-]+\/(?:\.ssh|\.aws|\.config)/, 'no host-specific home paths');
  assert.doesNotMatch(text, /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/, 'no credentials');
  assert.doesNotMatch(text, /\bBearer\s+[A-Za-z0-9._-]{16,}/, 'no bearer tokens');
});

test('the bundled skill ships the reference and keeps its declared directory name', async () => {
  const entries = await readdir(SKILL_SOURCE);
  assert.ok(entries.includes('SKILL.md'));
  assert.ok(entries.includes('references'));
  const references = await readdir(join(SKILL_SOURCE, 'references'));
  assert.ok(references.includes('workbench-and-dispatch.md'));
});

// ---------------------------------------------------------------------------------------------
// 2. Target discovery.
// ---------------------------------------------------------------------------------------------
test('every mainstream agent is a target, and ACP profiles are discovered next to them', async t => {
  const { home } = await fakeHome(t);
  const targets = acpSkillTargets({ home });
  assert.deepEqual(
    targets.filter(target => target.profile === undefined).map(target => target.agent),
    [...ACP_SKILL_AGENTS],
  );
  const magpie = targets.find(target => target.agent === 'magpie')!;
  assert.equal(magpie.skillsDir, join(home, '.config/magpie/library/skills'));
  assert.equal(magpie.homeDir, join(home, '.config/magpie/library'));
  const antigravity = targets.find(target => target.agent === 'antigravity')!;
  assert.equal(antigravity.skillsDir, join(home, '.gemini/antigravity/skills'));

  const profile = targets.find(target => target.profile === 'agy2')!;
  assert.equal(profile.agent, 'agents');
  assert.equal(profile.skillsDir, join(home, ACP_PROFILE_DIR, 'agy2/.agents/skills'));

  // `--no-profiles` really removes them, and a hidden or symlinked profile directory is not a profile.
  assert.deepEqual(acpSkillTargets({ home, includeAcpProfiles: false }).filter(target => target.profile !== undefined), []);
  await mkdir(join(home, ACP_PROFILE_DIR, '.hidden'), { recursive: true });
  await symlink(join(home, ACP_PROFILE_DIR, 'agy2'), join(home, ACP_PROFILE_DIR, 'linked-profile'), 'dir');
  assert.deepEqual(discoverAcpProfileHomes(home).map(target => target.profile), ['agy2']);
});

// ---------------------------------------------------------------------------------------------
// 3. Link mode.
// ---------------------------------------------------------------------------------------------
test('install (link) links every installed agent plus the ACP profile, and is idempotent', async t => {
  const { home } = await fakeHome(t);
  const first = await installAcpSkill({ home, mode: 'link', agents: undefined });
  const installed = first.filter(result => result.action !== 'skipped');
  assert.ok(installed.every(result => result.action === 'linked'), JSON.stringify(first, null, 2));
  // grok is the one agent this host does not have, so it is skipped rather than created.
  assert.deepEqual(first.filter(result => result.action === 'skipped').map(result => result.agent), ['grok']);
  assert.ok(first.some(result => result.profile === 'agy2' && result.action === 'linked'));

  for (const result of installed) {
    assert.ok((await lstat(result.entryPath)).isSymbolicLink());
    assert.equal(await realpath(result.entryPath), SKILL_SOURCE);
  }
  const profileEntry = join(home, ACP_PROFILE_DIR, 'agy2/.agents/skills/acp-service');
  assert.equal(await realpath(profileEntry), SKILL_SOURCE);

  const second = await installAcpSkill({ home, mode: 'link' });
  assert.ok(second.filter(result => result.action !== 'skipped').every(result => result.action === 'unchanged'));
  assert.deepEqual(second.filter(result => result.action === 'skipped').map(result => result.agent), ['grok']);
});

test('naming an agent explicitly creates its directory instead of skipping it', async t => {
  const { home } = await fakeHome(t);
  const results = await installAcpSkill({ home, mode: 'link', agents: ['grok'] });
  assert.deepEqual(results.map(result => [result.agent, result.action]), [['grok', 'linked']]);
  assert.equal(await realpath(join(home, '.grok/skills/acp-service')), SKILL_SOURCE);
});

// ---------------------------------------------------------------------------------------------
// 4. Copy mode: marker, `current`, `stale`.
// ---------------------------------------------------------------------------------------------
test('install (copy) writes the marker, reports current, then stale after tampering', async t => {
  const { home } = await fakeHome(t);
  const results = await installAcpSkill({ home, mode: 'copy', agents: ['claude', 'codex'] });
  assert.deepEqual(results.map(result => [result.agent, result.action]), [['claude', 'copied'], ['codex', 'copied']]);

  const entry = join(home, '.claude/skills/acp-service');
  const marker = JSON.parse(await readFile(join(entry, ACP_SKILL_MARKER), 'utf8')) as {
    installer?: string; skill?: string; version?: string; source?: string; digest?: string;
  };
  assert.equal(marker.installer, 'acp-service');
  assert.equal(marker.skill, ACP_SKILL_NAME);
  assert.equal(marker.source, SKILL_SOURCE);
  assert.match(marker.digest ?? '', /^[a-f0-9]{64}$/);
  assert.match(marker.version ?? '', /\d+\.\d+\.\d+/, 'the marker records the package version');

  const current = (await acpSkillStatus({ home, agents: ['claude'] }))[0]!;
  assert.equal(current.state.kind, 'copied');
  assert.equal(current.state.kind === 'copied' && current.state.current, true);
  assert.equal(describeAcpSkillState(current.state), '拷贝（current，与当前包一致）');

  // Tamper with the copied guide: the marker still claims the source digest, the bytes no longer do.
  await writeFile(join(entry, 'SKILL.md'), '---\nname: acp-service\ndescription: tampered\n---\n# tampered\n');
  const stale = (await acpSkillStatus({ home, agents: ['claude'] }))[0]!;
  assert.equal(stale.state.kind, 'copied');
  assert.equal(stale.state.kind === 'copied' && stale.state.current, false);
  assert.equal(describeAcpSkillState(stale.state), '拷贝（stale，与当前包不一致，重装以更新）');

  // Re-installing is enough to repair an owned copy; no --force needed.
  const repaired = await installAcpSkill({ home, mode: 'copy', agents: ['claude'] });
  assert.deepEqual(repaired.map(result => result.action), ['copied']);
  const afterRepair = (await acpSkillStatus({ home, agents: ['claude'] }))[0]!;
  assert.equal(afterRepair.state.kind === 'copied' && afterRepair.state.current, true);
});

// ---------------------------------------------------------------------------------------------
// 5. Foreign entries: fail closed, then replace only with --force.
// ---------------------------------------------------------------------------------------------
test('a foreign directory blocks install until --force, and no byte of it changes', async t => {
  const { home } = await fakeHome(t);
  const entry = join(home, '.agents/skills/acp-service');
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'SKILL.md'), '---\nname: other\ndescription: not ours\n---\n# hand written\n');

  const status = (await acpSkillStatus({ home, agents: ['agents'] }))[0]!;
  assert.deepEqual(status.state, { kind: 'foreign', reason: 'unmarked_copy' });

  // `--agent agents` also covers the discovered ACP profile, which has no foreign entry of its own.
  const base = (results: Awaited<ReturnType<typeof installAcpSkill>>) => results.find(result => result.profile === undefined)!;
  const blocked = await installAcpSkill({ home, mode: 'link', agents: ['agents'] });
  assert.equal(base(blocked).action, 'blocked');
  assert.equal(await readFile(join(entry, 'SKILL.md'), 'utf8'), '---\nname: other\ndescription: not ours\n---\n# hand written\n');
  assert.ok(!(await lstat(entry)).isSymbolicLink());

  const forced = await installAcpSkill({ home, mode: 'link', agents: ['agents'], force: true });
  assert.equal(base(forced).action, 'linked');
  assert.equal(await realpath(entry), SKILL_SOURCE);
});

test('a symlink pointing somewhere else is foreign too, and --force replaces it', async t => {
  const { root, home } = await fakeHome(t);
  const elsewhere = join(root, 'elsewhere');
  await mkdir(join(elsewhere, 'acp-service'), { recursive: true });
  await writeFile(join(elsewhere, 'acp-service', 'SKILL.md'), '---\nname: acp-service\ndescription: elsewhere\n---\n');
  const entry = join(home, '.codex/skills/acp-service');
  await mkdir(join(home, '.codex/skills'), { recursive: true });
  await symlink(join(elsewhere, 'acp-service'), entry, 'dir');

  const status = (await acpSkillStatus({ home, agents: ['codex'] }))[0]!;
  assert.equal(status.state.kind, 'linked');
  assert.equal(status.state.kind === 'linked' && status.state.current, false);
  assert.match(describeAcpSkillState(status.state), /指向别处/);

  const blocked = await installAcpSkill({ home, mode: 'link', agents: ['codex'] });
  assert.deepEqual(blocked.map(result => result.action), ['blocked']);
  assert.equal(await realpath(entry), join(elsewhere, 'acp-service'), 'the foreign link is untouched');

  const forced = await installAcpSkill({ home, mode: 'link', agents: ['codex'], force: true });
  assert.deepEqual(forced.map(result => result.action), ['linked']);
  assert.equal(await realpath(entry), SKILL_SOURCE);
});

test('dryRun reports the plan and writes nothing at all', async t => {
  const { home } = await fakeHome(t);
  const before = await acpSkillStatus({ home });
  const planned = await installAcpSkill({ home, mode: 'copy', dryRun: true });
  assert.ok(planned.filter(result => result.action !== 'skipped').every(result => result.action === 'copied'));
  assert.ok(planned.filter(result => result.action !== 'skipped').every(result => result.note.includes('--dry-run')));
  for (const status of before) {
    assert.equal(existsSync(status.entryPath), false, `dryRun must not create ${status.entryPath}`);
  }
  assert.equal(existsSync(join(home, '.agents/skills')), false, 'dryRun must not create the skills directory');

  // A dry-run replace is equally inert: the foreign entry survives byte for byte.
  const entry = join(home, '.claude/skills/acp-service');
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'SKILL.md'), '---\nname: acp-service\ndescription: keep me\n---\n');
  const dryForced = await installAcpSkill({ home, mode: 'link', agents: ['claude'], force: true, dryRun: true });
  assert.deepEqual(dryForced.map(result => result.action), ['linked']);
  assert.equal(await readFile(join(entry, 'SKILL.md'), 'utf8'), '---\nname: acp-service\ndescription: keep me\n---\n');

  // A dry-run uninstall of an owned entry deletes nothing either.
  await installAcpSkill({ home, mode: 'link', agents: ['dsh'] });
  const ownedLink = join(home, '.dsh/skills/acp-service');
  const dryRemove = await uninstallAcpSkill({ home, agents: ['dsh'], dryRun: true });
  assert.deepEqual(dryRemove.map(result => result.action), ['removed']);
  assert.ok(existsSync(ownedLink));
});

// ---------------------------------------------------------------------------------------------
// 6. Uninstall.
// ---------------------------------------------------------------------------------------------
test('uninstall removes only entries this installer created and refuses a foreign copy', async t => {
  const { home } = await fakeHome(t);
  await installAcpSkill({ home, mode: 'link' });
  const ownCopy = join(home, '.gemini/skills/acp-service');
  await rm(ownCopy, { recursive: true, force: true });
  await mkdir(ownCopy, { recursive: true });
  await writeFile(join(ownCopy, 'SKILL.md'), '---\nname: acp-service\ndescription: mine, not the installer\n---\n');

  const results = await uninstallAcpSkill({ home });
  const blocked = results.filter(result => result.action === 'blocked');
  assert.deepEqual(blocked.map(result => result.agent), ['gemini']);
  assert.ok(existsSync(ownCopy), 'the foreign copy is preserved');
  const removed = results.filter(result => result.action === 'removed');
  assert.ok(removed.length >= 6, JSON.stringify(results, null, 2));
  assert.ok(removed.some(result => result.profile === 'agy2'), 'the ACP profile entry is removed too');
  for (const result of removed) assert.equal(existsSync(result.entryPath), false);
  assert.ok(!(await lstat(join(home, '.agents/skills/acp-service')).catch(() => undefined)));

  // Second run: everything it could see is already gone, the foreign copy is still refused.
  const again = await uninstallAcpSkill({ home });
  assert.equal(again.filter(result => result.action === 'removed').length, 0);
  assert.deepEqual(again.filter(result => result.action === 'blocked').map(result => result.agent), ['gemini']);

  // --force is the only way to delete something we cannot prove we created.
  const forced = await uninstallAcpSkill({ home, agents: ['gemini'], force: true });
  assert.deepEqual(forced.map(result => result.action), ['removed']);
  assert.equal(existsSync(ownCopy), false);
});

// ---------------------------------------------------------------------------------------------
// 7. The CLI surface.
// ---------------------------------------------------------------------------------------------
function capture(): { log: (line: string) => void; error: (line: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { log: (line: string) => { lines.push(line); }, error: (line: string) => { lines.push(line); }, lines };
}

test('runSkillCli prints JSON status and install/uninstall results', async t => {
  const { home } = await fakeHome(t);
  const statusIo = capture();
  await runSkillCli(['status', '--home', home, '--json'], statusIo);
  const status = JSON.parse(statusIo.lines.join('\n')) as { command: string; source: string; targets: Array<{ agent: string; profile?: string; state: { kind: string } }> };
  assert.equal(status.command, 'status');
  assert.equal(await realpath(status.source), SKILL_SOURCE);
  assert.deepEqual(status.targets.filter(target => target.profile === undefined).map(target => target.agent), [...ACP_SKILL_AGENTS]);
  assert.ok(status.targets.every(target => target.state.kind === 'absent'));
  assert.ok(status.targets.some(target => target.profile === 'agy2'));

  const installIo = capture();
  await runSkillCli(['install', '--home', home, '--agent', 'claude,codex', '--mode', 'copy', '--json'], installIo);
  const installed = JSON.parse(installIo.lines.join('\n')) as { mode: string; dryRun: boolean; results: Array<{ agent: string; action: string }> };
  assert.equal(installed.mode, 'copy');
  assert.equal(installed.dryRun, false);
  assert.deepEqual(installed.results.map(result => [result.agent, result.action]), [['claude', 'copied'], ['codex', 'copied']]);

  const uninstallIo = capture();
  await runSkillCli(['uninstall', '--home', home, '--agent', 'claude,codex', '--no-profiles', '--json'], uninstallIo);
  const removed = JSON.parse(uninstallIo.lines.join('\n')) as { results: Array<{ agent: string; action: string }> };
  assert.deepEqual(removed.results.map(result => [result.agent, result.action]), [['claude', 'removed'], ['codex', 'removed']]);
});

test('runSkillCli prints a human table and the help text', async t => {
  const { home } = await fakeHome(t);
  const io = capture();
  await runSkillCli(['install', '--home', home, '--agent', 'claude'], io);
  const text = io.lines.join('\n');
  assert.match(text, /内置技能源:/);
  assert.match(text, /claude\s+linked/);

  const help = capture();
  await runSkillCli(['--help'], help);
  assert.match(help.lines.join('\n'), /acp-service skill <status\|install\|uninstall>/);
  const bare = capture();
  await runSkillCli([], bare);
  assert.match(bare.lines.join('\n'), /--mode link\|copy/);
});

test('runSkillCli rejects unknown commands, flags, modes and agents', async t => {
  const { home } = await fakeHome(t);
  await assert.rejects(runSkillCli(['frobnicate'], capture()), /未知的 skill 子命令/);
  await assert.rejects(runSkillCli(['install', '--home', home, '--mode', 'readonly'], capture()), /无效的 --mode/);
  await assert.rejects(runSkillCli(['install', '--home', home, '--agent', 'not-an-agent'], capture()), /未知的 --agent/);
  await assert.rejects(runSkillCli(['install', '--home', home, '--agent', ','], capture()), /--agent 需要一个非空值/);
  await assert.rejects(runSkillCli(['status', '--home', home, '--force'], capture()), /status 是只读命令/);
  await assert.rejects(runSkillCli(['status', '--home', home, '--mode', 'copy'], capture()), /status 是只读命令/);
  await assert.rejects(runSkillCli(['install', '--home'], capture()), /--home 需要一个值/);
  await assert.rejects(runSkillCli(['install', '--wat'], capture()), /无法识别的参数/);
  await assert.rejects(runSkillCli(['--json'], capture()), /请先指定子命令/);
});

test('the skill subcommand is wired ahead of the legacy --skill flag', async () => {
  const bin = await readFile(new URL('../bin/acp-service.ts', import.meta.url), 'utf8');
  const subcommand = bin.indexOf("rawArgs[0] === 'skill'");
  const legacy = bin.indexOf("rawArgs.includes('--skill')");
  assert.ok(subcommand > 0, 'acp-service.ts must route `skill` to runSkillCli');
  assert.ok(legacy > subcommand, '`acp-service --skill ...` must keep its skillflag path, evaluated after the subcommand');
  assert.match(bin, /skill status\|install\|uninstall/);
});
