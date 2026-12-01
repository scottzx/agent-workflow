import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SendMessageRequest } from '@a2a-js/sdk';
import { parseA2AInput } from '../src/a2a/executor.js';
import type { A2AExecutionOptions } from '../src/a2a/executor.js';
import { a2aResultContractSchema, createA2AResultMetadata } from '../src/a2a/result-metadata.js';
import { runA2APreflight } from '../src/a2a/preflight.js';
import { projectRoleToWorktree, roleSkillProfileSchema } from '../src/roles/index.js';

const options: A2AExecutionOptions = {};

function request(metadata?: Record<string, unknown>): SendMessageRequest {
  return SendMessageRequest.fromJSON({
    message: { messageId: 'message-1', role: 'ROLE_USER', parts: [{ text: 'do the work' }] },
    metadata: metadata ? { '1agents': metadata } : undefined,
  });
}

test('parseA2AInput passes a bounded reasoning effort through with provider and model', () => {
  const parsed = parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4', reasoning: 'high' }), options);
  assert.equal(parsed.input.provider, 'deepseek');
  assert.equal(parsed.input.model, 'deepseek-v4');
  assert.equal(parsed.input.reasoning, 'high');

  // Omitted reasoning keeps the legacy shape byte-for-byte.
  const legacy = parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4' }), options);
  assert.equal(legacy.input.reasoning, undefined);
  assert.equal(Object.hasOwn(legacy.input, 'reasoning'), false);
});

test('parseA2AInput rejects a malformed, empty, oversized, or orphan reasoning effort', () => {
  assert.throws(() => parseA2AInput(request({ reasoning: 'high' }), options), /reasoning requires provider and model/);
  assert.throws(() => parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4', reasoning: '   ' }), options),
    /reasoning must be a nonempty string/);
  assert.throws(() => parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4', reasoning: 42 }), options),
    /reasoning must be a nonempty string/);
  assert.throws(() => parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4', reasoning: 'x'.repeat(65) }), options),
    /reasoning must be a nonempty string of at most 64/);
  assert.throws(() => parseA2AInput(request({ provider: 'deepseek', model: 'deepseek-v4', reasoning: 'a\u0007b' }), options),
    /without control characters/);
});

test('createA2AResultMetadata surfaces the selected reasoning effort', async t => {
  const cwd = await project(t);
  const metadata = await createA2AResultMetadata({ ...identity(), target: { sessionId: 's', cwd, reasoning: 'high' } });
  assert.equal(metadata.reasoning, 'high');
  const none = await createA2AResultMetadata({ ...identity(), target: { sessionId: 's', cwd } });
  assert.equal(none.reasoning, undefined);
});

test('a2aResultContractSchema accepts only relative bounded output roots', () => {
  assert.equal(a2aResultContractSchema.safeParse({ jobId: 'j', allowedOutputRoots: ['deliverables', 'docs/briefs'] }).success, true);
  assert.equal(a2aResultContractSchema.safeParse({ jobId: 'j', allowedOutputRoots: ['/abs'] }).success, false);
  assert.equal(a2aResultContractSchema.safeParse({ jobId: 'j', allowedOutputRoots: ['a\u0000b'] }).success, false);
  assert.equal(a2aResultContractSchema.safeParse({ jobId: 'j', allowedOutputRoots: Array.from({ length: 33 }, (_, i) => `d${i}`) }).success, false);
});

async function project(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'a2a-output-roots-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const identity = () => ({ taskId: 'task-1', contextId: 'context-1', requestId: 'request-1', startedAt: '2026-12-01T00:00:00.000Z', outcome: 'completed' as const });

async function fixture(t: TestContext) {
  const cwd = await project(t);
  const job = join(cwd, 'declared');
  await mkdir(job);
  await mkdir(join(cwd, 'deliverables'), { recursive: true });
  await mkdir(join(cwd, 'other'), { recursive: true });
  const preflight = await runA2APreflight({ cwd, jobDirectory: job });
  assert.equal(preflight.ok, true, preflight.checks.filter(check => !check.ok).map(check => check.detail).join('; '));
  const manifest = join(job, 'manifest.json');
  const target = { sessionId: 'session-1', cwd, preflight };
  const write = async (artifact: string) => {
    await writeFile(manifest, JSON.stringify({ artifacts: [{ path: artifact }] }));
  };
  const check = (allowedOutputRoots?: string[], deliveryMode?: 'workspace_files') => createA2AResultMetadata({
    ...identity(), target,
    contract: { jobId: 'job-1', artifactManifestPath: manifest, ...(allowedOutputRoots ? { allowedOutputRoots } : {}), ...(deliveryMode ? { deliveryMode } : {}) },
  });
  return { cwd, job, manifest, target, write, check };
}

test('allowedOutputRoots admits artifacts inside whitelisted cwd subdirectories', async t => {
  const f = await fixture(t);
  const report = join(f.cwd, 'deliverables', 'report.md');
  await writeFile(report, '# report\n');
  await f.write(report);
  const metadata = await f.check(['deliverables', 'docs/briefs']);
  assert.equal(metadata.validation.status, 'passed');
  assert.equal(metadata.artifacts.length, 1);
  assert.equal(metadata.artifacts[0]?.path, await realpath(report));
});

test('allowedOutputRoots refuses artifacts outside the whitelist and keeps the legacy default', async t => {
  const f = await fixture(t);
  const stray = join(f.cwd, 'other', 'stray.md');
  await writeFile(stray, 'stray\n');
  await f.write(stray);
  // A cwd subdirectory the caller did not whitelist stays artifact-outside-job-directory.
  await assert.rejects(f.check(['deliverables']), /artifact-outside-job-directory/);
  // No whitelist keeps exactly the previous behaviour: only the job directory is admitted.
  await assert.rejects(f.check(), /artifact-outside-job-directory/);
  // workspace_files still verifies ordinary cwd files without a whitelist.
  const admitted = await f.check(undefined, 'workspace_files');
  assert.equal(admitted.validation.status, 'passed');
});

test('allowedOutputRoots fails closed on traversal and symlink escapes', async t => {
  const f = await fixture(t);
  const report = join(f.cwd, 'deliverables', 'report.md');
  await writeFile(report, '# report\n');
  await f.write(report);
  await assert.rejects(f.check(['../escape']), /invalid-allowed-output-root/);

  const outside = await project(t);
  const link = join(f.cwd, 'link');
  await symlink(outside, link);
  await assert.rejects(f.check(['link']), /invalid-allowed-output-root/);
});

test('allowedOutputRoots refuses sensitive directory and .env configurations and never admits secret files', async t => {
  const f = await fixture(t);
  const report = join(f.cwd, 'deliverables', 'report.md');
  await writeFile(report, '# report\n');
  await f.write(report);
  for (const root of ['.git', '.1agents', '.env']) {
    await assert.rejects(f.check([root]), /invalid-allowed-output-root/, root);
  }

  // A file inside an admitted root that is nonetheless sensitive is still rejected by name.
  const secret = join(f.cwd, 'deliverables', '.env');
  await writeFile(secret, 'TOKEN=1\n');
  await f.write(secret);
  await assert.rejects(f.check(['deliverables']), /artifact-sensitive-path/);
});

test('role-distiller declares the profile and business-card hard constraints and projects cleanly', async t => {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const roleDir = join(repoRoot, '.1agents', 'roles', 'role-distiller');
  const [role, skill, checklistText] = await Promise.all([
    readFile(join(roleDir, 'ROLE.md'), 'utf8'),
    readFile(join(roleDir, 'skills', 'role-distiller', 'SKILL.md'), 'utf8'),
    readFile(join(roleDir, 'checklist.json'), 'utf8'),
  ]);
  for (const text of [role, skill, checklistText]) {
    assert.match(text, /roleSkillProfileSchema/, 'must name the strict profile schema');
    assert.match(text, /roleId/, 'must forbid roleId in profile.json');
    assert.match(text, /lifecycle/, 'must forbid lifecycle in profile.json');
    assert.match(text, /trajectoryBrief\.sha256/, 'must forbid copying trajectoryBrief.sha256');
    assert.match(text, /sessionFileSha256/, 'must forbid copying source.sessionFileSha256');
    assert.match(text, /digest/, 'must require the top-level exemplar digest');
  }

  const profile = JSON.parse(await readFile(join(roleDir, 'profile.json'), 'utf8'));
  assert.equal(roleSkillProfileSchema.safeParse(profile).success, true, 'the shipped profile.json must satisfy the strict schema');
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, roleId: 'role-distiller' }).success, false, 'roleId must be rejected');
  assert.equal(roleSkillProfileSchema.safeParse({ ...profile, lifecycle: { mode: 'persistent' } }).success, false, 'lifecycle must be rejected');

  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-hard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const result = await projectRoleToWorktree({ roleDir, worktreeDir: root });
  assert.equal(result.roleId, 'role-distiller');
  assert.deepEqual(result.skills.map(entry => entry.name), ['role-distiller']);
  const boxed = JSON.parse(checklistText) as { items: { id: string }[] };
  assert.ok(boxed.items.some(item => item.id === 'profile_schema_strict'));
  assert.ok(boxed.items.some(item => item.id === 'business_card_exemplar_digest'));
});
