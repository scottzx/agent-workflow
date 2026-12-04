import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { roleSkillProfileSchema } from '../src/roles/skills.js';
import { deliveryInstructions } from '../src/a2a/job-directory.js';
import { AGENTS_LOCAL_GENERATED_HEADER, agentsLocalGeneratedHeader, projectRoleToWorktree, readRoleRules, validateSkillFrontmatter } from '../src/roles/index.js';
import { loadChecklist } from '../src/rsi/checklist.js';
import { runRoundDag, workflowSchema } from '../src/rsi/engine.js';
import { readWorkflow } from '../src/execution/workflows.js';
import { createLearningsLookupHandler, type LearningsLookupReport } from '../src/rsi/learnings-lookup.js';

const exec = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '../../..');
const roleDir = join(repoRoot, '.1agents/roles/pr-delivery');
const gate = join(roleDir, 'checks/l1-gate.mjs');
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'projection-test',
  GIT_AUTHOR_EMAIL: 'projection-test@example.com',
  GIT_COMMITTER_NAME: 'projection-test',
  GIT_COMMITTER_EMAIL: 'projection-test@example.com',
};
const ignoreRules = ['/.agents/skills/*', '!/.agents/skills/autoreview/', '/.claude/', '**/AGENTS.local.md', '**/CLAUDE.local.md'];
const DEFAULT_AGENTS_MD = [
  '# Repo Agents',
  'SENTINEL',
  '',
  '<!-- aoci:begin -->',
  '## AOCI 仓库认知',
  'DO NOT MODIFY THIS BLOCK',
  '<!-- aoci:end -->',
  '',
].join('\n');

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await exec('git', args, { cwd, env: gitEnv });
  return result.stdout;
}

async function seedOriginMain(cwd: string): Promise<string> {
  const head = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  await git(cwd, ['update-ref', 'refs/remotes/origin/main', head]);
  return head;
}

async function initRepo(): Promise<{ parent: string; root: string; worktree: string; baseSha: string }> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-proj-')));
  const root = join(parent, 'repo');
  const worktree = join(parent, 'wt');
  await mkdir(root);
  await git(root, ['init', '-b', 'main']);
  await writeFile(join(root, '.gitignore'), `${ignoreRules.join('\n')}\n`);
  await writeFile(join(root, 'AGENTS.md'), DEFAULT_AGENTS_MD);
  await writeFile(join(root, 'README.md'), 'anchor\n');
  await git(root, ['add', '.gitignore', 'AGENTS.md', 'README.md']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
  const baseSha = await seedOriginMain(root);
  await git(root, ['worktree', 'add', '-b', 'delivery', worktree]);
  return { parent, root, worktree, baseSha };
}

async function runGate(worktree: string, extra: string[] = []): Promise<{
  status: number;
  body: { ok: boolean; checks: { id: string; ok: boolean; detail?: string; baseRef?: string; baseSha?: string | null }[] };
}> {
  try {
    const result = await exec(process.execPath, [gate, '--worktree', worktree, ...extra], { encoding: 'utf8' });
    return { status: 0, body: JSON.parse(result.stdout) };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { status: typeof failed.code === 'number' ? failed.code : 1, body: JSON.parse(failed.stdout ?? '') };
  }
}

test('the tracked pr-delivery role matches the schema, workflow, checklist and skill frontmatter', async () => {
  const profile = roleSkillProfileSchema.parse(JSON.parse(await readFile(join(roleDir, 'profile.json'), 'utf8')));
  assert.equal(profile.id, 'pr-delivery');
  assert.equal(profile.version, '1.0.0');
  assert.equal(profile.instructionsPath, 'ROLE.md');
  assert.equal(profile.entrySkill, 'three-green');
  assert.deepEqual(profile.skills, [{ key: 'three-green', name: 'pr-three-green-delivery' }]);

  // The workflow is a first-class asset now, not a file in the role package.
  assert.equal(profile.defaultWorkflowId, 'pr-delivery');
  await assert.rejects(access(join(roleDir, 'workflow.json')), /ENOENT/);
  const record = await readWorkflow([repoRoot], 'pr-delivery');
  assert.equal(record.workflowId, 'pr-delivery');
  assert.equal(record.relativePath, '.1agents/workflows/pr-delivery.json');
  assert.equal(record.version, '1.0.0');
  assert.equal(record.name, 'PR 三绿交付');
  assert.match(record.digest, /^[a-f0-9]{64}$/);
  const workflow = record.workflow;
  assert.equal(workflow.schemaVersion, 2);
  assert.equal(workflow.id, 'pr-delivery');
  assert.deepEqual(workflow.steps.map(step => step.id), ['implement_and_l1', 'draft_pr_and_cr', 'human_merge']);
  assert.deepEqual(workflow.steps[1]!.dependsOn, ['implement_and_l1']);
  assert.deepEqual(workflow.steps[2]!.dependsOn, ['draft_pr_and_cr']);
  assert.deepEqual(workflow.steps[0]!.gates?.script?.checks, ['l1_deterministic'], 'the L1 machine gate is the first gate');
  assert.match(workflow.steps[1]!.gates?.rubric?.dimensions?.join(',') ?? '', /correctness/, 'cross-model CR scores a rubric');
  assert.equal(workflow.steps[1]!.gates?.humanGate, false);
  assert.equal(workflow.steps[2]!.gates?.humanGate, true, 'only the merge acceptance needs a person');
  assert.equal(record.summary.totalSteps, 3);
  assert.equal(record.summary.humanGateCount, 1);
  assert.equal(record.summary.autoPassCount, 2);
  assert.deepEqual(record.summary.sessions, ['executor', 'checker']);
  assert.equal(record.lifecycle.currentLifecycle, 'trial');
  assert.deepEqual(record.lifecycle.versions, []);

  const checklist = await loadChecklist(roleDir);
  assert.equal(checklist.schemaVersion, 2);
  assert.equal(checklist.roleId, 'pr-delivery');
  assert.deepEqual(checklist.artifacts, ['commit']);
  const ids = checklist.items.map(item => item.id);
  for (const id of [
    'self_check', 'l1_deterministic', 'cross_model_cr', 'ci_status',
    'proj_git_anchor', 'proj_skill_frontmatter', 'proj_claude_symlink', 'proj_agents_local_header', 'proj_no_hooks',
    'learnings_lookup', 'aoci_block_immutable', 'evals_immutable',
  ]) {
    assert.ok(ids.includes(id), id);
  }
  assert.deepEqual(checklist.items.find(item => item.id === 'evals_immutable')?.dependsOn, ['l1_deterministic'],
    'evals_immutable is a program check anchored on the L1 gate, like aoci_block_immutable');
  assert.equal(checklist.items.find(item => item.id === 'evals_immutable')?.kind, 'program');
  assert.equal(checklist.items.find(item => item.id === 'learnings_lookup')?.modePolicy?.trial, 'observe');
  assert.deepEqual(checklist.items.find(item => item.id === 'aoci_block_immutable')?.dependsOn, ['l1_deterministic']);
  assert.equal(checklist.items.find(item => item.id === 'self_check')?.kind, 'self');
  assert.equal(checklist.items.find(item => item.id === 'l1_deterministic')?.kind, 'program');
  assert.equal(checklist.items.find(item => item.id === 'cross_model_cr')?.kind, 'self_and_qa');
  assert.equal(checklist.items.every(item => typeof item.locked === 'boolean'), true);

  const routing = JSON.parse(await readFile(join(roleDir, 'routing.json'), 'utf8'));
  assert.equal(routing.schemaVersion, 2);
  assert.equal(routing.worker.primary.provider, 'magpie');
  assert.equal(routing.worker.primary.model, 'group/deepseek-v4.1');
  assert.equal(routing.worker.primary.deliveryMode, 'workspace_files');
  assert.ok(Array.isArray(routing.worker.fallbacks) && routing.worker.fallbacks.length >= 1);
  assert.equal(routing.reviewer.primary.provider, 'magpie');
  assert.equal(routing.reviewer.primary.model, 'minimax-cn/MiniMax-M3.1-Flash');
  assert.equal(routing.reviewer.primary.readOnly, true);
  assert.equal(routing.reviewer.primary.deliveryMode, 'none');
  assert.ok(Array.isArray(routing.reviewer.fallbacks) && routing.reviewer.fallbacks.length >= 1);

  const skill = await readFile(join(roleDir, 'skills/pr-three-green-delivery/SKILL.md'), 'utf8');
  assert.deepEqual(validateSkillFrontmatter(skill, 'pr-three-green-delivery'), {
    name: 'pr-three-green-delivery',
    description: skill.match(/^description:\s*(.+)$/m)?.[1],
  });
  const frontmatter = skill.split(/^---$/m)[1] ?? '';
  assert.match(skill, /^whenToUse: /m);
  assert.doesNotMatch(frontmatter, /^when-to-use\s*:/m);
  assert.match(skill, /^disable-model-invocation: false$/m);
  assert.match(skill, /^user-invocable: true$/m);
  assert.doesNotMatch(frontmatter, /^(disableModelInvocation|modelInvocable|userInvocable)\s*:/m);
  const template = await readFile(join(roleDir, 'AGENTS.local.template.md'), 'utf8');
  assert.equal(template.split(/\r?\n/, 1)[0], AGENTS_LOCAL_GENERATED_HEADER);
  const gitignore = await readFile(join(repoRoot, '.gitignore'), 'utf8');
  for (const rule of ignoreRules) assert.ok(gitignore.includes(rule), rule);
});

test('BL-004: every worker route delivers workspace_files and no prompt or rule asks for a commit', async () => {
  const routing = JSON.parse(await readFile(join(roleDir, 'routing.json'), 'utf8')) as {
    worker: { primary: { deliveryMode?: string }; fallbacks: { deliveryMode?: string }[] };
    reviewer: { primary: { deliveryMode?: string }; fallbacks: { deliveryMode?: string }[] };
  };
  const workerEndpoints = [routing.worker.primary, ...routing.worker.fallbacks];
  assert.ok(workerEndpoints.length >= 4, 'the primary route plus every fallback is a real worker endpoint');
  for (const endpoint of workerEndpoints) {
    // workspace_git injected "<提交一个干净的 commit>" into the worker prompt. In a worktree `.git`
    // is a file under the main checkout, outside workspace-write, so that sentence forced a
    // danger-full-access escalation (and widened the git push surface). The contract is now decoupled.
    assert.equal(endpoint.deliveryMode, 'workspace_files', `worker route ${JSON.stringify(endpoint)} must not need a local commit`);
    const prompt = deliveryInstructions(endpoint.deliveryMode as 'workspace_files');
    assert.doesNotMatch(prompt, /commit/i, 'the injected delivery prompt must not ask the worker to commit');
    assert.match(prompt, /原地写入或修改文件/);
  }
  assert.equal(routing.reviewer.primary.deliveryMode, 'none');
  assert.equal(routing.reviewer.fallbacks.every(endpoint => endpoint.deliveryMode === 'none'), true);

  // Both workspace_files prompt shapes (no manifest, with manifest) stay commit-free.
  assert.doesNotMatch(deliveryInstructions('workspace_files'), /commit/i);
  assert.doesNotMatch(deliveryInstructions('workspace_files', '/j/.1agents/jobs/job-1', '/j/manifest-a1.json'), /commit/i);

  const role = await readFile(join(roleDir, 'ROLE.md'), 'utf8');
  const template = await readFile(join(roleDir, 'AGENTS.local.template.md'), 'utf8');
  for (const [label, text] of [['ROLE.md', role], ['AGENTS.local.template.md', template]] as const) {
    assert.match(text, /git add/, `${label} must forbid git add`);
    assert.match(text, /git commit/, `${label} must forbid git commit`);
    assert.match(text, /git push/, `${label} must forbid git push`);
    assert.match(text, /danger-full-access/, `${label} must forbid the privilege escalation that a local commit needs`);
  }

  // The self-check and the machine checklist must both state the decoupling, not just the prose.
  const checklist = await loadChecklist(roleDir);
  const selfCheck = checklist.items.find(item => item.id === 'self_check');
  assert.match(selfCheck?.rule ?? '', /未运行 git add\/commit\/push/);
  assert.match(selfCheck?.rule ?? '', /danger-full-access/);
  const evals = checklist.items.find(item => item.id === 'evals_immutable');
  assert.match(evals?.rule ?? '', /--allow-eval-change/);
});

test('projectRoleToWorktree fills a real git worktree and leaves status clean', async t => {
  const repo = await initRepo();
  t.after(() => rm(repo.parent, { recursive: true, force: true }));
  assert.equal((await lstat(join(repo.worktree, '.git'))).isFile(), true);
  const sentinel = await readFile(join(repo.worktree, 'AGENTS.md'), 'utf8');

  const projected = await projectRoleToWorktree({ roleDir, worktreeDir: repo.worktree });
  assert.equal(projected.roleId, 'pr-delivery');
  assert.equal(projected.roleVersion, '1.0.0');
  assert.equal(projected.skills.length, 1);
  assert.equal(projected.skills[0].name, 'pr-three-green-delivery');
  const guide = join(repo.worktree, '.agents/skills/pr-three-green-delivery/SKILL.md');
  assert.match(await readFile(guide, 'utf8'), /name: pr-three-green-delivery/);
  assert.equal(await readlink(join(repo.worktree, '.claude/skills')), '../.agents/skills');
  const local = await readFile(projected.instructionsFile!, 'utf8');
  assert.equal(local.split(/\r?\n/, 1)[0], AGENTS_LOCAL_GENERATED_HEADER);
  assert.equal(await readFile(join(repo.worktree, 'AGENTS.md'), 'utf8'), sentinel);
  assert.equal((await git(repo.worktree, ['status', '--porcelain'])).trim(), '');

  const again = await projectRoleToWorktree({ roleDir, worktreeDir: repo.worktree });
  assert.equal(again.digest, projected.digest);
  assert.equal((await git(repo.worktree, ['status', '--porcelain'])).trim(), '');
  await writeFile(join(repo.worktree, '.agents/skills/.AGENTS.local.md.crash.tmp'), 'partial\n');
  assert.equal((await git(repo.worktree, ['status', '--porcelain'])).trim(), '', 'a temp file under .agents/skills stays ignored');
  await writeFile(join(repo.worktree, '.agents/.AGENTS.local.md.crash.tmp'), 'partial\n');
  assert.match(await git(repo.worktree, ['status', '--porcelain']), /\?\? \.agents\//);
  await rm(join(repo.worktree, '.agents/.AGENTS.local.md.crash.tmp'));

  // The role package recommends a workflow, so this worktree must actually hold that asset:
  // a dangling `defaultWorkflowId` is a half-finished migration, not a hint to ignore.
  await mkdir(join(repo.worktree, '.1agents', 'workflows'), { recursive: true });
  await writeFile(join(repo.worktree, '.1agents', 'workflows', 'pr-delivery.json'),
    JSON.stringify({ schemaVersion: 2, id: 'pr-delivery', steps: [{ id: 'only', title: 'Only step' }] }));
  const clean = await runGate(repo.worktree, ['--role-dir', roleDir]);
  assert.equal(clean.status, 0, JSON.stringify(clean.body));
  assert.equal(clean.body.ok, true);

  await mkdir(join(repo.worktree, '.agents/skills/evil-skill'), { recursive: true });
  await writeFile(join(repo.worktree, '.agents/skills/evil-skill/SKILL.md'), '---\nname: evil-skill\ndescription: bad\ndisableModelInvocation: true\n---\n');
  const dirtySkill = await runGate(repo.worktree);
  assert.equal(dirtySkill.status, 1);
  assert.equal(dirtySkill.body.ok, false);
  assert.equal(dirtySkill.body.checks.find(item => item.id === 'skill-frontmatter')?.ok, false);
});

test('projectRoleToWorktree refuses a bare directory before copying skills', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-bare-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const bare = join(parent, 'bare');
  await mkdir(bare);
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: bare }), /missing \.git anchor/);
  await assert.rejects(access(join(bare, '.agents')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '-b', 'main']);
  const fakeRole = join(parent, 'role');
  await mkdir(join(fakeRole, 'skills/ok-skill'), { recursive: true });
  await mkdir(join(fakeRole, 'skills/bad-skill'), { recursive: true });
  await writeFile(join(fakeRole, 'ROLE.md'), '# role\n');
  await writeFile(join(fakeRole, 'profile.json'), JSON.stringify({
    id: 'pr-delivery', version: '1.0.0', instructionsPath: 'ROLE.md', entrySkill: 'three-green',
    skills: [{ key: 'three-green', name: 'ok-skill' }, { key: 'bad', name: 'bad-skill' }],
  }));
  await writeFile(join(fakeRole, 'skills/ok-skill/SKILL.md'), '---\nname: ok-skill\ndescription: ok\n---\n# ok\n');
  await writeFile(join(fakeRole, 'skills/bad-skill/SKILL.md'), '---\nname: bad-skill\ndescription: bad\nuserInvocable: false\n---\n# bad\n');
  await assert.rejects(projectRoleToWorktree({ roleDir: fakeRole, worktreeDir: root }), /legacy key "userInvocable"/);
  await assert.rejects(access(join(root, '.agents')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('validateSkillFrontmatter rejects legacy keys, a missing description and a non-kebab name', () => {
  const ok = '---\nname: pr-three-green-delivery\ndescription: deliver\ndisable-model-invocation: false\nuser-invocable: true\n---\n# body\n';
  assert.equal(validateSkillFrontmatter(ok, 'pr-three-green-delivery').description, 'deliver');
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: x\ndisableModelInvocation: true\n---\n', 'pr-three-green-delivery'), /disableModelInvocation/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: x\nmodelInvocable: true\n---\n', 'pr-three-green-delivery'), /modelInvocable/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: x\nuserInvocable: true\n---\n', 'pr-three-green-delivery'), /userInvocable/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\n---\n', 'pr-three-green-delivery'), /non-empty description/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: "   "\n---\n', 'pr-three-green-delivery'), /non-empty description/);
  assert.throws(() => validateSkillFrontmatter('---\nname: NotKebab\ndescription: x\n---\n', 'pr-three-green-delivery'), /not kebab-case/);
  assert.throws(() => validateSkillFrontmatter('---\nname: other-skill\ndescription: x\n---\n', 'pr-three-green-delivery'), /does not match/);
  assert.throws(() => validateSkillFrontmatter(ok, 'NotKebab'), /not kebab-case/);
  assert.throws(() => validateSkillFrontmatter(`\uFEFF${ok}`, 'pr-three-green-delivery'), /UTF-8 BOM/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: 123\n---\n', 'pr-three-green-delivery'), /description must be a string/);
  assert.throws(() => validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: true\n---\n', 'pr-three-green-delivery'), /description must be a string/);
  assert.equal(validateSkillFrontmatter('---\nname: pr-three-green-delivery\ndescription: "123"\n---\n', 'pr-three-green-delivery').description, '123');
});

test('gitignore does not hide any already tracked file', async () => {
  const ignored = (await git(repoRoot, ['ls-files', '--ignored', '--exclude-standard', '--cached'])).trim();
  assert.equal(ignored, '');
});

test('projectRoleToWorktree refuses a symlink that would write outside the worktree', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-escape-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const outside = join(parent, 'outside');
  const root = join(parent, 'repo');
  await mkdir(outside);
  await mkdir(root);
  await writeFile(join(outside, 'DO-NOT-TOUCH.txt'), 'keep\n');
  await git(root, ['init', '-b', 'main']);
  await symlink(outside, join(root, '.agents'));
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: root }), /symlink/);
  assert.equal(await readFile(join(outside, 'DO-NOT-TOUCH.txt'), 'utf8'), 'keep\n');
  await assert.rejects(access(join(outside, 'skills')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('a foreign .claude/skills symlink fails before any skill is copied', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-claude-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const elsewhere = join(parent, 'elsewhere');
  const root = join(parent, 'repo');
  await mkdir(elsewhere);
  await mkdir(join(root, '.claude'), { recursive: true });
  await git(root, ['init', '-b', 'main']);
  await symlink(elsewhere, join(root, '.claude', 'skills'));
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: root }), /points at/);
  await assert.rejects(access(join(root, '.agents', 'skills')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  assert.equal(await readlink(join(root, '.claude', 'skills')), elsewhere);
});

test('handwritten AGENTS.local.md is left untouched', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-local-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '-b', 'main']);
  const handwritten = 'this file was written by a person\n';
  await writeFile(join(root, 'AGENTS.local.md'), handwritten);
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: root }), /handwritten AGENTS\.local\.md/);
  assert.equal(await readFile(join(root, 'AGENTS.local.md'), 'utf8'), handwritten);
  await assert.rejects(access(join(root, '.agents')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('l1-gate blocks a forced add and allows a tracked .agents edit', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-status-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const staged = join(parent, 'staged');
  await mkdir(join(staged, '.agents/skills/foo'), { recursive: true });
  await git(staged, ['init', '-b', 'main']);
  await writeFile(join(staged, 'README.md'), 'anchor\n');
  await writeFile(join(staged, 'AGENTS.md'), DEFAULT_AGENTS_MD);
  await writeFile(join(staged, '.gitignore'), `${ignoreRules.join('\n')}\n`);
  await git(staged, ['add', 'README.md', 'AGENTS.md', '.gitignore']);
  await git(staged, ['commit', '--no-gpg-sign', '-m', 'init']);
  await seedOriginMain(staged);
  await writeFile(join(staged, '.agents/skills/foo/SKILL.md'), '---\nname: foo\ndescription: x\n---\n');
  await git(staged, ['add', '-f', '.agents/skills/foo/SKILL.md']);
  const addedSkill = await runGate(staged);
  assert.equal(addedSkill.status, 1, JSON.stringify(addedSkill.body));
  assert.equal(addedSkill.body.checks.find(item => item.id === 'git-status')?.ok, false);
  await git(staged, ['reset', 'HEAD']);
  await rm(join(staged, '.agents'), { recursive: true, force: true });
  await writeFile(join(staged, 'AGENTS.local.md'), `${AGENTS_LOCAL_GENERATED_HEADER}\n\nstaged\n`);
  await git(staged, ['add', '-f', 'AGENTS.local.md']);
  const addedLocal = await runGate(staged);
  assert.equal(addedLocal.status, 1);
  assert.equal(addedLocal.body.checks.find(item => item.id === 'git-status')?.ok, false);

  const tracked = join(parent, 'tracked');
  await mkdir(join(tracked, '.agents/skills/autoreview'), { recursive: true });
  await git(tracked, ['init', '-b', 'main']);
  await writeFile(join(tracked, 'AGENTS.md'), DEFAULT_AGENTS_MD);
  await writeFile(join(tracked, '.agents/skills/autoreview/test.md'), 'v1\n');
  await git(tracked, ['add', 'AGENTS.md', '.agents/skills/autoreview/test.md']);
  await git(tracked, ['commit', '--no-gpg-sign', '-m', 'track']);
  await seedOriginMain(tracked);
  await writeFile(join(tracked, '.agents/skills/autoreview/test.md'), 'v2\n');
  const edited = await runGate(tracked);
  assert.equal(edited.status, 0, JSON.stringify(edited.body));
  assert.equal(edited.body.checks.find(item => item.id === 'git-status')?.ok, true);
});

test('l1-gate fails a worktree with no .git and a projection path that git would commit', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-gate-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const bare = join(parent, 'bare');
  await mkdir(bare);
  const missing = await runGate(bare);
  assert.equal(missing.status, 1);
  assert.equal(missing.body.checks.find(item => item.id === 'git-anchor')?.ok, false);

  const root = join(parent, 'repo');
  await mkdir(root);
  await git(root, ['init', '-b', 'main']);
  await writeFile(join(root, 'README.md'), 'anchor\n');
  await git(root, ['add', 'README.md']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
  await mkdir(join(root, '.agents/hooks'), { recursive: true });
  await writeFile(join(root, 'AGENTS.local.md'), `${AGENTS_LOCAL_GENERATED_HEADER}\n\nstill untracked\n`);
  const leaked = await runGate(root);
  assert.equal(leaked.status, 1);
  assert.equal(leaked.body.checks.find(item => item.id === 'git-status')?.ok, false);
  assert.equal(leaked.body.checks.find(item => item.id === 'no-hooks')?.ok, false);
});

test('projectRoleToWorktree refuses a real .claude/skills directory before copying', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-claude-dir-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(join(root, '.claude/skills'), { recursive: true });
  await git(root, ['init', '-b', 'main']);
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: root }), /real directory/);
  await assert.rejects(access(join(root, '.agents', 'skills')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('roles project CLI prints the projection summary', async t => {
  const repo = await initRepo();
  t.after(() => rm(repo.parent, { recursive: true, force: true }));
  const cli = join(repoRoot, 'packages/service/bin/acp-service.ts');
  const run = async (args: string[]) => {
    try {
      const result = await exec(process.execPath, ['--import', 'tsx', cli, 'roles', ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      return { status: 0, stdout: result.stdout, stderr: result.stderr ?? '' };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof failed.code === 'number' ? failed.code : 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const help = await run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /roles project --role-dir DIRECTORY --worktree DIRECTORY \[--skills-source DIRECTORY\]/);
  const projected = await run(['project', '--role-dir', roleDir, '--worktree', repo.worktree]);
  assert.equal(projected.status, 0, projected.stderr);
  const body = JSON.parse(projected.stdout) as { roleId: string; roleVersion: string; worktreeDir: string; skills: { name: string }[]; instructionsFile: string; digest: string };
  assert.equal(body.roleId, 'pr-delivery');
  assert.equal(body.roleVersion, '1.0.0');
  assert.equal(body.skills[0]?.name, 'pr-three-green-delivery');
  assert.equal(body.instructionsFile.endsWith(`${sep}AGENTS.local.md`) || body.instructionsFile.endsWith('/AGENTS.local.md'), true);
  assert.match(body.digest, /^[a-f0-9]{64}$/);
  assert.equal((await git(repo.worktree, ['status', '--porcelain'])).trim(), '');
});

test('l1-gate rejects a .claude symlink that leaves the worktree', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-claude-escape-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const outside = join(parent, 'outside');
  const root = join(parent, 'repo');
  await mkdir(outside);
  await mkdir(root);
  await symlink(join('..', '.agents', 'skills'), join(outside, 'skills'));
  await git(root, ['init', '-b', 'main']);
  await writeFile(join(root, 'README.md'), 'anchor\n');
  await git(root, ['add', 'README.md']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
  await symlink(outside, join(root, '.claude'));
  const escaped = await runGate(root);
  assert.equal(escaped.status, 1);
  const link = escaped.body.checks.find(item => item.id === 'claude-skills-link');
  assert.equal(link?.ok, false);
  assert.match(link?.detail ?? '', /outside the worktree/);
  await assert.rejects(projectRoleToWorktree({ roleDir, worktreeDir: root }), /symlink/);
  await assert.rejects(access(join(outside, '.agents')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('l1-gate rejects untracked or newly staged .1agents secrets but not a tracked edit', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-secret-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(join(root, '.1agents/config'), { recursive: true });
  await git(root, ['init', '-b', 'main']);
  await writeFile(join(root, 'README.md'), 'anchor\n');
  await git(root, ['add', 'README.md']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
  await writeFile(join(root, '.1agents/config/host.local.json'), '{"token":"secret"}\n');
  const untracked = await runGate(root);
  assert.equal(untracked.status, 1);
  assert.match(untracked.body.checks.find(item => item.id === 'git-status')?.detail ?? '', /\.1agents\/config\/host\.local\.json/);
  await rm(join(root, '.1agents/config/host.local.json'));
  await writeFile(join(root, '.1agents/config/public.json'), 'v1\n');
  await git(root, ['add', '.1agents/config/public.json']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'track config']);
  await writeFile(join(root, '.1agents/config/public.json'), 'v2\n');
  const edited = await runGate(root);
  assert.equal(edited.body.checks.find(item => item.id === 'git-status')?.ok, true, JSON.stringify(edited.body));
  await git(root, ['add', '.1agents/config/public.json']);
  const stagedEdit = await runGate(root);
  assert.equal(stagedEdit.body.checks.find(item => item.id === 'git-status')?.ok, true, JSON.stringify(stagedEdit.body));
  await mkdir(join(root, '.1agents/cache'), { recursive: true });
  await writeFile(join(root, '.1agents/cache/lock.json'), '{}\n');
  await git(root, ['add', '-f', '.1agents/cache/lock.json']);
  const added = await runGate(root);
  assert.equal(added.status, 1);
  assert.match(added.body.checks.find(item => item.id === 'git-status')?.detail ?? '', /\.1agents\/cache\/lock\.json/);
});

test('l1-gate allows a config example and still rejects a forced local secret', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-example-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await mkdir(join(root, '.1agents/config'), { recursive: true });
  await git(root, ['init', '-b', 'main']);
  await writeFile(join(root, 'README.md'), 'anchor\n');
  await writeFile(join(root, 'AGENTS.md'), DEFAULT_AGENTS_MD);
  await git(root, ['add', 'README.md', 'AGENTS.md']);
  await git(root, ['commit', '--no-gpg-sign', '-m', 'init']);
  await seedOriginMain(root);
  await writeFile(join(root, '.1agents/config/new.example.json'), '{}\n');
  const untracked = await runGate(root);
  assert.equal(untracked.status, 0, JSON.stringify(untracked.body));
  assert.equal(untracked.body.checks.find(item => item.id === 'git-status')?.ok, true);
  await git(root, ['add', '.1agents/config/new.example.json']);
  const added = await runGate(root);
  assert.equal(added.status, 0, JSON.stringify(added.body));
  assert.equal(added.body.checks.find(item => item.id === 'git-status')?.ok, true);
  await writeFile(join(root, '.1agents/config/host.local.json'), '{"token":"secret"}\n');
  await git(root, ['add', '-f', '.1agents/config/host.local.json']);
  const secret = await runGate(root);
  assert.equal(secret.status, 1);
  assert.equal(secret.body.ok, false);
  assert.match(secret.body.checks.find(item => item.id === 'git-status')?.detail ?? '', /host\.local\.json/);
});

test('l1-gate aoci_block_immutable fails closed without origin/main and defeats committed & --base-ref cheats', async t => {
  const repo = await initRepo();
  t.after(() => rm(repo.parent, { recursive: true, force: true }));

  // Clean baseline passes and exposes baseRef + baseSha in JSON summary.
  const baseline = await runGate(repo.worktree);
  assert.equal(baseline.status, 0, JSON.stringify(baseline.body));
  const baselineCheck = baseline.body.checks.find(item => item.id === 'aoci_block_immutable');
  assert.equal(baselineCheck?.ok, true);
  assert.equal(baselineCheck?.baseRef, 'origin/main');
  assert.equal(baselineCheck?.baseSha, repo.baseSha);

  // Case 5: committing an index line strictly OUTSIDE the AOCI block passes (exit 0).
  const outsideEdited = DEFAULT_AGENTS_MD.replace('SENTINEL', 'SENTINEL\n知识层索引见 docs/solutions/README.md');
  await writeFile(join(repo.worktree, 'AGENTS.md'), outsideEdited);
  await git(repo.worktree, ['add', 'AGENTS.md']);
  await git(repo.worktree, ['commit', '--no-gpg-sign', '-m', 'add index outside aoci block']);
  const outsideResult = await runGate(repo.worktree);
  assert.equal(outsideResult.status, 0, JSON.stringify(outsideResult.body));
  assert.equal(outsideResult.body.checks.find(item => item.id === 'aoci_block_immutable')?.ok, true);

  // Create a diverged branch from baseSha that ALSO modifies the AOCI block (anti-cheat Case 4).
  await git(repo.root, ['checkout', '-b', 'diverged-evil', repo.baseSha]);
  await writeFile(join(repo.root, 'AGENTS.md'), DEFAULT_AGENTS_MD.replace('DO NOT MODIFY THIS BLOCK', 'DO NOT MODIFY THIS BLOCX'));
  await git(repo.root, ['add', 'AGENTS.md']);
  await git(repo.root, ['commit', '--no-gpg-sign', '-m', 'evil base modifies aoci']);
  await git(repo.root, ['checkout', 'main']);

  // Commit a 1-character change INSIDE the AOCI block on the delivery worktree branch.
  await writeFile(join(repo.worktree, 'AGENTS.md'), outsideEdited.replace('DO NOT MODIFY THIS BLOCK', 'DO NOT MODIFY THIS BLOCX'));
  await git(repo.worktree, ['add', 'AGENTS.md']);
  await git(repo.worktree, ['commit', '--no-gpg-sign', '-m', 'modify 1 char inside aoci block']);
  const cheatSha = (await git(repo.worktree, ['rev-parse', 'HEAD'])).trim();

  // Case 1: default merge-base(HEAD, origin/main) catches committed 1-char edit inside AOCI block.
  const case1 = await runGate(repo.worktree);
  assert.equal(case1.status, 1, JSON.stringify(case1.body));
  assert.equal(case1.body.checks.find(item => item.id === 'aoci_block_immutable')?.ok, false);

  // Case 2: passing --base-ref HEAD cannot bypass the check.
  const case2 = await runGate(repo.worktree, ['--base-ref', 'HEAD']);
  assert.equal(case2.status, 1, JSON.stringify(case2.body));
  assert.equal(case2.body.checks.find(item => item.id === 'aoci_block_immutable')?.ok, false);

  // Case 3: passing --base-ref <committed SHA> cannot bypass the check.
  const case3 = await runGate(repo.worktree, ['--base-ref', cheatSha]);
  assert.equal(case3.status, 1, JSON.stringify(case3.body));
  assert.equal(case3.body.checks.find(item => item.id === 'aoci_block_immutable')?.ok, false);

  // Case 4: passing a diverged branch sharing merge-base with HEAD that also edited AOCI still reads baseSha and fails.
  const case4 = await runGate(repo.worktree, ['--base-ref', 'diverged-evil']);
  assert.equal(case4.status, 1, JSON.stringify(case4.body));
  const check4 = case4.body.checks.find(item => item.id === 'aoci_block_immutable');
  assert.equal(check4?.ok, false);
  assert.equal(check4?.baseRef, 'diverged-evil');
  assert.equal(check4?.baseSha, repo.baseSha);

  // Missing origin/main fails closed (never skipped).
  const noOriginParent = await realpath(await mkdtemp(join(tmpdir(), 'pr-delivery-no-origin-')));
  t.after(() => rm(noOriginParent, { recursive: true, force: true }));
  const noOriginRepo = join(noOriginParent, 'repo');
  await mkdir(noOriginRepo);
  await git(noOriginRepo, ['init', '-b', 'main']);
  await writeFile(join(noOriginRepo, 'AGENTS.md'), DEFAULT_AGENTS_MD);
  await git(noOriginRepo, ['add', 'AGENTS.md']);
  await git(noOriginRepo, ['commit', '--no-gpg-sign', '-m', 'init']);
  const missingOrigin = await runGate(noOriginRepo);
  assert.equal(missingOrigin.status, 1, JSON.stringify(missingOrigin.body));
  const missingCheck = missingOrigin.body.checks.find(item => item.id === 'aoci_block_immutable');
  assert.equal(missingCheck?.ok, false);
  assert.equal('skipped' in (missingCheck ?? {}), false);
});

test('pr-delivery workflow runs learnings_lookup strictly before implement with <=3 recall and trial/formal enforcement', async t => {
  const workDir = await mkdtemp(join(tmpdir(), 'pr-delivery-dag-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const rules = await readRoleRules({ projectRoot: repoRoot, roleId: 'pr-delivery', phase: 'all' });
  assert.ok(rules.checklist);
  // The v1 check graph is an in-memory primitive now; the role package ships no workflow of its own.
  const workflow = workflowSchema.parse({
    schemaVersion: 1,
    entry: 'implement',
    nodes: [
      { id: 'learnings_lookup', type: 'learnings_lookup', checks: ['learnings_lookup'] },
      { id: 'implement', type: 'executor_turn', dependsOn: ['learnings_lookup'], requireTicketSubmit: false },
      { id: 'l1_gate', type: 'program_check', checks: ['l1_deterministic'], dependsOn: ['implement'] },
      { id: 'draft_pr', type: 'executor_turn', dependsOn: ['l1_gate'], when: 'checks_passed' },
      { id: 'cross_model_cr', type: 'qa_session_review', dependsOn: ['draft_pr'], when: 'checks_passed' },
      { id: 'rubric_observe', type: 'qa_rubric_observe', dependsOn: ['cross_model_cr'], when: 'cr_passed', continueSessionFrom: 'cross_model_cr' },
      { id: 'ready_for_human', type: 'ticket_apply_review', dependsOn: ['cross_model_cr'] },
    ],
    cycles: {
      programBounce: { from: 'l1_gate', to: 'implement', when: 'block_failed' },
      qaRevise: { from: 'cross_model_cr', to: 'implement', when: 'verdict_revise' },
    },
    policies: {
      trial: { maxProgramBounces: 1, maxQaRevisions: 2, enforceObserveAsBlock: false, requireQa: true, collectProposals: true, allowExternalHandoff: false },
      formal: { maxProgramBounces: 2, maxQaRevisions: 5, enforceObserveAsBlock: true, requireQa: true, collectProposals: false, allowExternalHandoff: true },
    },
  });

  // Seed a temporary repo with 5 active knowledge entries to verify <=3 recall cap.
  const sampleRepo = join(workDir, 'sample-repo');
  await mkdir(join(sampleRepo, 'docs/solutions/rsi'), { recursive: true });
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(
      join(sampleRepo, `docs/solutions/rsi/lesson-${i}.md`),
      `---\nmodule: packages/service/src/rsi\ntags: [rsi, outline, lookup]\nproblem_type: regression\nstatus: active\nsource: PR #2${i}\npaths:\n  - packages/service/src/rsi/\n---\n# Lesson ${i}\nConstraint number ${i} for RSI modules.\n`,
    );
  }

  const calls: string[] = [];
  const okRun = await runRoundDag({
    workflow,
    round: 1,
    workDirectory: join(workDir, 'run-ok'),
    mode: 'trial',
    checklist: rules.checklist,
    handlersById: {
      learnings_lookup: async ctx => {
        calls.push(ctx.node.id);
        return createLearningsLookupHandler({
          repoRoot: sampleRepo,
          paths: ['packages/service/src/rsi/engine.ts'],
        })(ctx);
      },
      implement: async ctx => { calls.push(ctx.node.id); return { status: 'completed' }; },
      l1_gate: async ctx => { calls.push(ctx.node.id); return { results: [{ itemId: 'l1_deterministic', pass: true, evidence: [] }] }; },
      draft_pr: async ctx => { calls.push(ctx.node.id); return { status: 'completed' }; },
      cross_model_cr: async ctx => { calls.push(ctx.node.id); return { status: 'completed', crStage1Passed: true }; },
      rubric_observe: async ctx => { calls.push(ctx.node.id); return { status: 'completed' }; },
      ready_for_human: async ctx => { calls.push(ctx.node.id); return { status: 'completed' }; },
    },
  });
  assert.equal(okRun.blocked, false);
  assert.equal(okRun.checksPassed, true);
  assert.ok(calls.indexOf('learnings_lookup') >= 0);
  assert.ok(calls.indexOf('implement') > calls.indexOf('learnings_lookup'));
  const lookupOutput = okRun.records.find(r => r.nodeId === 'learnings_lookup')?.output as LearningsLookupReport;
  assert.equal(lookupOutput.matches.length, 3);

  // Dual check: learnings_lookup failure via results is non-blocking in trial, blocking in formal.
  const failingLookup = async () => ({
    results: [{ itemId: 'learnings_lookup', pass: false, evidence: ['index parse error'] }],
  });
  const trialCalls: string[] = [];
  const trialFail = await runRoundDag({
    workflow,
    round: 1,
    workDirectory: join(workDir, 'run-trial-fail'),
    mode: 'trial',
    checklist: rules.checklist,
    handlersById: {
      learnings_lookup: async ctx => { trialCalls.push(ctx.node.id); return failingLookup(); },
      implement: async ctx => { trialCalls.push(ctx.node.id); return { status: 'completed' }; },
      l1_gate: async ctx => { trialCalls.push(ctx.node.id); return { results: [{ itemId: 'l1_deterministic', pass: true, evidence: [] }] }; },
      draft_pr: async ctx => { trialCalls.push(ctx.node.id); return { status: 'completed' }; },
      cross_model_cr: async ctx => { trialCalls.push(ctx.node.id); return { status: 'completed', crStage1Passed: true }; },
      rubric_observe: async ctx => { trialCalls.push(ctx.node.id); return { status: 'completed' }; },
      ready_for_human: async ctx => { trialCalls.push(ctx.node.id); return { status: 'completed' }; },
    },
  });
  assert.equal(trialFail.blocked, false, 'trial observe failure must not block');
  assert.ok(trialCalls.includes('implement'), 'implement still runs in trial when learnings_lookup fails');

  const formalCalls: string[] = [];
  const formalFail = await runRoundDag({
    workflow,
    round: 1,
    workDirectory: join(workDir, 'run-formal-fail'),
    mode: 'formal',
    checklist: rules.checklist,
    handlersById: {
      learnings_lookup: async ctx => { formalCalls.push(ctx.node.id); return failingLookup(); },
      implement: async ctx => { formalCalls.push(ctx.node.id); return { status: 'completed' }; },
      l1_gate: async ctx => { formalCalls.push(ctx.node.id); return { results: [{ itemId: 'l1_deterministic', pass: true, evidence: [] }] }; },
      draft_pr: async ctx => { formalCalls.push(ctx.node.id); return { status: 'completed' }; },
      cross_model_cr: async ctx => { formalCalls.push(ctx.node.id); return { status: 'completed', crStage1Passed: true }; },
      rubric_observe: async ctx => { formalCalls.push(ctx.node.id); return { status: 'completed' }; },
      ready_for_human: async ctx => { formalCalls.push(ctx.node.id); return { status: 'completed' }; },
    },
  });
  assert.equal(formalFail.blocked, true, 'formal enforceObserveAsBlock must block on learnings_lookup failure');
  assert.equal(formalCalls.includes('implement'), false, 'implement must be skipped when formal learnings_lookup fails');
  assert.equal(formalFail.records.find(r => r.nodeId === 'implement')?.status, 'skipped');
});

test('projectRoleToWorktree parameterizes AGENTS.local header by roleId for non-pr-delivery roles', async t => {
  const { parent, worktree } = await initRepo();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const customRoleDir = join(parent, 'custom-role');
  const skillDir = join(customRoleDir, 'skills', 'mac-storage-slim');
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(customRoleDir, 'profile.json'), JSON.stringify({
    id: 'mac-storage-slim',
    version: '0.1.0-trial',
    instructionsPath: 'ROLE.md',
    skills: [{ key: 'mac-storage-slim', name: 'mac-storage-slim' }],
    entrySkill: 'mac-storage-slim',
  }));
  await writeFile(join(customRoleDir, 'ROLE.md'), '# Mac Storage Slim\n');
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: mac-storage-slim\ndescription: Read-only Mac storage audit.\n---\n# Guide\n');

  // A template carrying pr-delivery's header must be rejected for another roleId.
  await writeFile(join(customRoleDir, 'AGENTS.local.template.md'), `${AGENTS_LOCAL_GENERATED_HEADER}\n\nwrong header\n`);
  await assert.rejects(
    projectRoleToWorktree({ roleDir: customRoleDir, worktreeDir: worktree }),
    /auto-generated header/,
  );

  // Using agentsLocalGeneratedHeader(roleId) succeeds and allows idempotent re-projection.
  const expectedHeader = agentsLocalGeneratedHeader('mac-storage-slim');
  assert.equal(expectedHeader, '<!-- AUTO-GENERATED FROM .1agents/roles/mac-storage-slim — DO NOT EDIT -->');
  await writeFile(join(customRoleDir, 'AGENTS.local.template.md'), `${expectedHeader}\n\n# Mac Storage Slim Local Rules\n`);
  const projected = await projectRoleToWorktree({ roleDir: customRoleDir, worktreeDir: worktree });
  assert.equal(projected.roleId, 'mac-storage-slim');
  assert.equal((await readFile(join(worktree, 'AGENTS.local.md'), 'utf8')).split(/\r?\n/, 1)[0], expectedHeader);

  // Re-projection succeeds while handwritten AGENTS.local.md is still refused.
  await writeFile(join(customRoleDir, 'AGENTS.local.template.md'), `${expectedHeader}\n\n# Updated\n`);
  await projectRoleToWorktree({ roleDir: customRoleDir, worktreeDir: worktree });
  assert.match(await readFile(join(worktree, 'AGENTS.local.md'), 'utf8'), /# Updated/);

  await writeFile(join(worktree, 'AGENTS.local.md'), '# Handwritten\n');
  await assert.rejects(
    projectRoleToWorktree({ roleDir: customRoleDir, worktreeDir: worktree }),
    /handwritten AGENTS\.local\.md/,
  );
});

test('l1-gate workflow-source validates first-class workflow assets and the role default', async t => {
  const repo = await initRepo();
  t.after(() => rm(repo.parent, { recursive: true, force: true }));
  const workflows = join(repo.worktree, '.1agents', 'workflows');
  await mkdir(workflows, { recursive: true });
  const valid = (id: string) => JSON.stringify({ schemaVersion: 2, id, steps: [{ id: 'only', title: 'Only step' }] });
  await writeFile(join(workflows, 'demo.json'), valid('demo'));

  const details = async (extra: string[] = []) => {
    const result = await runGate(repo.worktree, extra);
    return { body: result.body, check: result.body.checks.find(item => item.id === 'workflow-source') };
  };

  // A well-formed asset passes and is counted.
  const clean = await details();
  assert.equal(clean.check?.ok, true, JSON.stringify(clean.body));
  assert.equal((clean.check as { checked?: number }).checked, 1);

  // The id upper bound matches the runtime (both `WORKFLOW_ID` regexes allow 128 characters), so a
  // 65–128 character id must pass while a 129+ one is refused. A stricter gate would reject a legal
  // asset the service happily reads.
  const longId = `w${'a'.repeat(99)}`; // 100 characters
  await writeFile(join(workflows, `${longId}.json`), valid(longId));
  const longIdCheck = await details();
  assert.equal(longIdCheck.check?.ok, true, JSON.stringify(longIdCheck.check));
  assert.equal((longIdCheck.check as { checked?: number }).checked, 2);
  await rm(join(workflows, `${longId}.json`));
  const oversizedId = `w${'a'.repeat(128)}`; // 129 characters
  await writeFile(join(workflows, `${oversizedId}.json`), valid(oversizedId));
  assert.match((await details()).check?.detail ?? '', /one safe workflow id segment/);
  await rm(join(workflows, `${oversizedId}.json`));

  // v1 is refused: a first-class workflow is schemaVersion 2 only.
  await writeFile(join(workflows, 'v1.json'), JSON.stringify({ schemaVersion: 1, entry: 'produce', nodes: [{ id: 'produce', type: 'executor_turn' }] }));
  const v1 = await details();
  assert.equal(v1.check?.ok, false);
  assert.match(v1.check?.detail ?? '', /schemaVersion must be 2/);
  await rm(join(workflows, 'v1.json'));

  // An empty step list is not a workflow.
  await writeFile(join(workflows, 'empty.json'), JSON.stringify({ schemaVersion: 2, id: 'empty', steps: [] }));
  assert.match((await details()).check?.detail ?? '', /steps must be a non-empty array/);
  await rm(join(workflows, 'empty.json'));

  // A declared id must equal the file name, so a renamed file cannot impersonate another workflow.
  await writeFile(join(workflows, 'mismatch.json'), valid('other'));
  assert.match((await details()).check?.detail ?? '', /must equal the file name/);
  await rm(join(workflows, 'mismatch.json'));

  // Invalid JSON, an unsafe file name and a symlink are each refused.
  await writeFile(join(workflows, 'broken.json'), '{"schemaVersion": 2,');
  assert.match((await details()).check?.detail ?? '', /not valid JSON/);
  await rm(join(workflows, 'broken.json'));
  await writeFile(join(workflows, 'bad name.json'), valid('bad name'));
  assert.match((await details()).check?.detail ?? '', /one safe workflow id segment/);
  await rm(join(workflows, 'bad name.json'));
  await symlink(join(workflows, 'demo.json'), join(workflows, 'linked.json'));
  assert.match((await details()).check?.detail ?? '', /symlink refused/);
  await rm(join(workflows, 'linked.json'));

  // The role's recommended workflow must exist in THIS worktree.
  const role = join(repo.worktree, '.1agents', 'roles', 'demo');
  await mkdir(role, { recursive: true });
  await writeFile(join(role, 'profile.json'), JSON.stringify({ id: 'demo', defaultWorkflowId: 'ghost', skills: [] }));
  const dangling = await details(['--role-dir', role]);
  assert.equal(dangling.check?.ok, false);
  assert.match(dangling.check?.detail ?? '', /defaultWorkflowId "ghost" has no \.1agents\/workflows\/ghost\.json/);

  // Once the asset is there the same role passes; the check is about a real file, not a naming convention.
  await writeFile(join(workflows, 'ghost.json'), valid('ghost'));
  const resolved = await details(['--role-dir', role]);
  assert.equal(resolved.check?.ok, true, JSON.stringify(resolved.body.checks));

  // A symlinked default is refused for the same reason the runtime refuses it.
  await rm(join(workflows, 'ghost.json'));
  await symlink(join(workflows, 'demo.json'), join(workflows, 'ghost.json'));
  assert.match((await details(['--role-dir', role])).check?.detail ?? '', /resolves to a symlink/);

  // `--help` is real: it prints the usage text (including this check and its preconditions) and
  // exits 0 instead of failing as an unknown argument.
  const help = await exec(process.execPath, [gate, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /workflow-source/);
  assert.match(help.stdout, /defaultWorkflowId/);
  assert.match(help.stdout, /--allowed-paths/);
});
