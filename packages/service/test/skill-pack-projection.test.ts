import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2AExecutionOptions } from '../src/a2a/executor.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import {
  formatSkillPointerHeader, materializeSkillPack, resolveSkillPackGraph,
  type SkillManifest,
} from '../src/roles/skill-pack.js';
import { testCapacity } from './capacity-fixture.js';

async function makeSkill(root: string, name: string, options: {
  kind?: SkillManifest['kind']; dependsOn?: SkillManifest['dependsOn']; description?: string; body?: string;
} = {}): Promise<string> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const description = options.description ?? `${name} description`;
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${options.body ?? `# ${name}\n`}`);
  if (options.kind || options.dependsOn) {
    await writeFile(join(directory, 'skill.json'), JSON.stringify({
      schemaVersion: 1, kind: options.kind ?? 'atomic', ...(options.dependsOn ? { dependsOn: options.dependsOn } : {}),
    }));
  }
  return directory;
}

async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error('skill-pack projection test condition deadline');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('resolveSkillPackGraph expands a dependency-first, de-duplicated topology', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-graph-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await makeSkill(source, 'gamma');
  await makeSkill(source, 'beta', { dependsOn: [{ name: 'gamma' }] });
  await makeSkill(source, 'alpha', { kind: 'composite', dependsOn: ['beta', 'gamma'] });

  const graph = await resolveSkillPackGraph({ skillNames: ['alpha'], sourceRoots: [source] });
  assert.deepEqual(graph.skills.map(skill => skill.name), ['gamma', 'beta', 'alpha']);
  assert.deepEqual(Object.keys(graph.mountedSkills), ['gamma', 'beta', 'alpha']);
  assert.equal(graph.mountedSkills.alpha?.kind, 'composite');
  assert.match(graph.revision, /^[a-f0-9]{64}$/);
});

test('resolveSkillPackGraph fails closed for cycles, missing skills, illegal names, symlinks and bad frontmatter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source, { recursive: true });
  const cwd = join(root, 'worktree');
  await mkdir(cwd, { recursive: true });

  await makeSkill(source, 'cycle-a', { dependsOn: ['cycle-b'] });
  await makeSkill(source, 'cycle-b', { dependsOn: ['cycle-a'] });
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['cycle-a'], sourceRoots: [source] }), /Cyclic skill dependency/);
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['missing'], sourceRoots: [source] }), /Missing skill/);
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['../escape'], sourceRoots: [source] }), /Unsafe skill name/);

  const bad = join(source, 'bad-frontmatter');
  await mkdir(bad);
  await writeFile(join(bad, 'SKILL.md'), '---\nname: bad-frontmatter\n---\nNo description.\n');
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['bad-frontmatter'], sourceRoots: [source] }), /requires a non-empty description/);

  const outside = join(root, 'outside');
  await makeSkill(outside, 'linked');
  await symlink(outside, join(source, 'linked'), 'dir');
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['linked'], sourceRoots: [source] }), /Unsafe skill directory|symlink/i);

  await assert.rejects(access(join(cwd, '.agents', 'skills')), /ENOENT/);
});

async function access(path: string): Promise<void> {
  await lstat(path);
}

test('materializeSkillPack incrementally updates .manifest.json and maintains the .claude/skills symlink', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-materialize-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree'), source = join(root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha', { body: '# Alpha v1\n' });

  const firstGraph = await resolveSkillPackGraph({ skillNames: ['alpha'], sourceRoots: [source] });
  const first = await materializeSkillPack({ cwd, graph: firstGraph, requireGitAnchor: true, now: '2026-12-04T00:00:00.000Z' });
  assert.deepEqual(first.mounted.map(skill => skill.name), ['alpha']);
  assert.deepEqual(first.updated, []);
  assert.deepEqual(first.unchanged, []);
  assert.deepEqual(first.removed, []);

  const manifestPath = join(cwd, '.agents', 'skills', '.manifest.json');
  const firstManifest = await readFile(manifestPath, 'utf8');
  const claude = join(cwd, '.claude', 'skills');
  assert.equal((await lstat(claude)).isSymbolicLink(), true);
  assert.equal(await realpath(claude), await realpath(join(cwd, '.agents', 'skills')));

  const unchanged = await materializeSkillPack({ cwd, graph: firstGraph, requireGitAnchor: true, now: '2026-12-04T01:00:00.000Z' });
  assert.deepEqual(unchanged.mounted, []);
  assert.deepEqual(unchanged.updated, []);
  assert.deepEqual(unchanged.unchanged.map(skill => skill.name), ['alpha']);
  assert.deepEqual(unchanged.removed, []);
  assert.equal(await readFile(manifestPath, 'utf8'), firstManifest, 'unchanged retry must not rewrite the manifest');

  await writeFile(join(source, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: alpha description\n---\n\n# Alpha v2\n');
  const secondGraph = await resolveSkillPackGraph({ skillNames: ['alpha'], sourceRoots: [source] });
  const updated = await materializeSkillPack({ cwd, graph: secondGraph, requireGitAnchor: true, now: '2026-12-04T02:00:00.000Z' });
  assert.deepEqual(updated.mounted, []);
  assert.deepEqual(updated.unchanged, []);
  assert.deepEqual(updated.updated.map(skill => skill.name), ['alpha']);
  assert.match(await readFile(join(cwd, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf8'), /Alpha v2/);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { skills: Array<{ name: string; revision: string }> };
  assert.equal(manifest.skills[0]?.revision, secondGraph.skills[0]?.revision);
});

test('formatSkillPointerHeader emits initial pointers and a changed-only delta', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-header-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeSkill(root, 'alpha');
  await makeSkill(root, 'beta');
  const graph = await resolveSkillPackGraph({ skillNames: ['alpha', 'beta'], sourceRoots: [root] });

  const initial = formatSkillPointerHeader({ mode: 'initial', skills: graph.skills });
  assert.match(initial, /^\[Mounted Skills\]/);
  assert.match(initial, /alpha/);
  assert.match(initial, /beta/);
  assert.equal(formatSkillPointerHeader({ mode: 'delta', skills: graph.skills, mountedSkills: graph.mountedSkills }), '');

  const previous = { ...graph.mountedSkills, beta: { kind: 'atomic' as const, revision: '0'.repeat(64) } };
  const delta = formatSkillPointerHeader({ mode: 'delta', skills: graph.skills, mountedSkills: previous });
  assert.match(delta, /^\[Updated Skills\]/);
  assert.match(delta, /beta/);
  assert.doesNotMatch(delta, /alpha/);

  const removedOnly = formatSkillPointerHeader({ mode: 'delta', skills: [], removed: ['zeta', 'beta'] });
  assert.equal(removedOnly, '[Updated Skills]\n- beta (removed)\n- zeta (removed)\n');
  assert.equal(formatSkillPointerHeader({ mode: 'delta', skills: [], removed: [] }), '');
});

async function projectionSnapshot(cwd: string): Promise<Record<string, unknown>> {
  const snapshot: Record<string, unknown> = {};
  const visit = async (directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const file = join(directory, name), info = await lstat(file);
      const key = file.slice(cwd.length + 1);
      snapshot[key] = info.isSymbolicLink() ? { link: await readlink(file) }
        : info.isDirectory() ? { directory: true }
          : { bytes: await readFile(file).then(bytes => bytes.toString('base64')) };
      if (info.isDirectory() && !info.isSymbolicLink()) await visit(file);
    }
  };
  await visit(join(cwd, '.agents', 'skills'));
  await visit(join(cwd, '.claude', 'skills'));
  return snapshot;
}

test('materializeSkillPack removes stale manifest skills and rejects unsafe removal targets before writing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-remove-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree'), source = join(root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  await makeSkill(source, 'beta');
  const both = await resolveSkillPackGraph({ skillNames: ['alpha', 'beta'], sourceRoots: [source] });
  await materializeSkillPack({ cwd, graph: both, requireGitAnchor: true });
  const manifestPath = join(cwd, '.agents', 'skills', '.manifest.json');
  const before = await readFile(manifestPath, 'utf8');

  await rm(join(cwd, '.agents', 'skills', 'beta'), { recursive: true });
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'keep');
  await symlink(outside, join(cwd, '.agents', 'skills', 'beta'), 'dir');
  const onlyAlpha = await resolveSkillPackGraph({ skillNames: ['alpha'], sourceRoots: [source] });
  await assert.rejects(materializeSkillPack({ cwd, graph: onlyAlpha, requireGitAnchor: true }), /Symlink is not allowed/);
  assert.equal(await readFile(manifestPath, 'utf8'), before);
  assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'keep');

  await rm(join(cwd, '.agents', 'skills', 'beta'));
  const removed = await materializeSkillPack({ cwd, graph: onlyAlpha, requireGitAnchor: true });
  assert.deepEqual(removed.removed, ['beta']);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { skills: Array<{ name: string }> };
  assert.deepEqual(manifest.skills.map(skill => skill.name), ['alpha']);
  assert.deepEqual((await readdir(join(cwd, '.agents', 'skills'))).sort(), ['.manifest.json', 'alpha']);
});

test('materializeSkillPack removes stale Claude links from a real directory and rejects foreign removal entries without writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-claude-remove-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree'), source = join(root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  await makeSkill(source, 'beta');
  const both = await resolveSkillPackGraph({ skillNames: ['alpha', 'beta'], sourceRoots: [source] });
  await materializeSkillPack({ cwd, graph: both, requireGitAnchor: true });
  const target = join(cwd, '.agents', 'skills'), claude = join(cwd, '.claude', 'skills');
  await rm(claude, { recursive: true });
  await mkdir(claude, { recursive: true });
  for (const name of ['alpha', 'beta']) await symlink(`../../.agents/skills/${name}`, join(claude, name), 'dir');

  const onlyAlpha = await resolveSkillPackGraph({ skillNames: ['alpha'], sourceRoots: [source] });
  const removed = await materializeSkillPack({ cwd, graph: onlyAlpha, requireGitAnchor: true });
  assert.deepEqual(removed.removed, ['beta']);
  await assert.rejects(lstat(join(target, 'beta')), /ENOENT/);
  await assert.rejects(lstat(join(claude, 'beta')), /ENOENT/);
  assert.equal(await realpath(join(claude, 'alpha')), await realpath(join(target, 'alpha')));
  const manifest = JSON.parse(await readFile(join(target, '.manifest.json'), 'utf8')) as { skills: Array<{ name: string }> };
  assert.deepEqual(manifest.skills.map(skill => skill.name), ['alpha']);

  // Recreate the valid state, then prove a foreign file, directory or link cannot be deleted even partially.
  await materializeSkillPack({ cwd, graph: both, requireGitAnchor: true });
  const betaLink = join(claude, 'beta');
  const outside = join(root, 'outside-beta');
  await mkdir(outside);
  await writeFile(join(outside, 'keep'), 'keep');
  const foreign: Array<{ create: () => Promise<void>; error: RegExp }> = [
    { create: () => rm(betaLink).then(() => writeFile(betaLink, 'foreign')), error: /Removed Claude skill path must be a symlink/ },
    { create: () => rm(betaLink).then(() => mkdir(betaLink)), error: /Removed Claude skill path must be a symlink/ },
    { create: () => rm(betaLink).then(() => symlink(outside, betaLink, 'dir')), error: /Unsafe Claude skill link/ },
  ];
  for (const entry of foreign) {
    await entry.create();
    const before = await projectionSnapshot(cwd);
    await assert.rejects(materializeSkillPack({ cwd, graph: onlyAlpha, requireGitAnchor: true }), entry.error);
    assert.deepEqual(await projectionSnapshot(cwd), before, 'rejected removal must leave the whole projection byte-identical');
    assert.equal(await readFile(join(outside, 'keep'), 'utf8'), 'keep');
    await rm(betaLink, { recursive: true });
    await symlink('../../.agents/skills/beta', betaLink, 'dir');
  }
});

test('skill trees fail closed on per-file and aggregate byte limits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree'), source = join(root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  const oversizedFile = await makeSkill(source, 'oversized-file');
  await writeFile(join(oversizedFile, 'large.bin'), Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['oversized-file'], sourceRoots: [source] }), /file must not exceed/);

  const oversizedTree = await makeSkill(source, 'oversized-tree');
  for (let index = 0; index < 9; index++) await writeFile(join(oversizedTree, `${index}.bin`), Buffer.alloc(1024 * 1024));
  await assert.rejects(resolveSkillPackGraph({ skillNames: ['oversized-tree'], sourceRoots: [source] }), /tree must not exceed/);
  await assert.rejects(stat(join(cwd, '.agents', 'skills')), /ENOENT/);
});

class Backend implements A2ABackend {
  readonly prepares: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string; signal: AbortSignal; finish: (result: A2ARunResult) => void }> = [];
  async preflight(input: A2APreflightInput) {
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(structuredClone(input));
    return { sessionId: input.sessionId ?? 'fixture-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, signal: options.signal,
        finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function gatewayFixture(t: TestContext, overrides: Partial<A2AGatewayConfig> = {}, roleSkills?: A2AExecutionOptions['roleSkills']) {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-gateway-'));
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(server);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token: 'fixture-host-token', ...(roleSkills ? { roleSkills } : {}) });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'client'), port: 0, storageBackend: 'json',
    remotes: { local: { url, token: 'fixture-host-token' } },
    workbench: { reviewerId: 'reviewer', projectRoot: root }, pollIntervalMs: 60_000,
    ...overrides,
  };
  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => {
    for (const gateway of gateways) await gateway.close();
    await host.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, backend, config, gateway: () => {
    const gateway = new RemoteAgentGateway(config);
    gateways.add(gateway);
    return gateway;
  } };
}

test('gateway submit/continue hot-updates inherited skills, freezes acceptanceLock and rejects preflight failures with zero orphans', async t => {
  const f = await gatewayFixture(t);
  const cwd = join(f.root, 'worktree'), source = join(f.root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha', { body: '# Alpha v1\n' });
  await writeFile(join(cwd, 'CHECKLIST.md'), '# Checklist\n');
  await writeFile(join(cwd, 'RUBRIC.md'), '# Rubric\n');
  await writeFile(join(cwd, 'OTHER.md'), '# Other\n');
  const gateway = f.gateway();

  const outside = await mkdtemp(join(tmpdir(), 'skill-pack-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await makeSkill(outside, 'alpha');
  const sourceLink = join(f.root, 'source-link');
  await symlink(outside, sourceLink, 'dir');
  const submit = (input: Record<string, unknown>, clientRequestId: string) => gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId,
    input: { cwd, prompt: 'initial', agentPreset: 'standard', ...input },
  });

  await assert.rejects(submit({ skillPack: { skills: ['missing'], sourceDirs: [source] } }, 'bad-missing'), /Missing skill/);
  await assert.rejects(submit({ skillPack: { skills: ['alpha'], sourceDirs: [outside] } }, 'bad-outside'), /escapes the allowed project roots/);
  await assert.rejects(submit({ skillPack: { skills: ['alpha'], sourceDirs: [sourceLink] } }, 'bad-symlink'), /escapes through a symlink/);
  assert.deepEqual((await gateway.invoke('execution_list', { originSessionId: 'root' }) as { jobs: unknown[] }).jobs, []);

  const first = await submit({
    skillPack: { skills: ['alpha'], sourceDirs: [source] },
    acceptance: { checklistRef: 'CHECKLIST.md', rubricRef: 'RUBRIC.md' },
  }, 'valid-submit') as any;
  await until(async () => f.backend.runs.length, count => count === 1);
  assert.match(first.mountedSkills?.alpha?.revision ?? '', /^[a-f0-9]{64}$/);
  assert.equal(first.acceptanceLock?.checklistRef, 'CHECKLIST.md');
  assert.equal(first.acceptanceLock?.rubricRef, 'RUBRIC.md');
  assert.deepEqual(first.attempts[0].input.skillPack, { skills: ['alpha'], sourceDirs: [source] });
  assert.equal(Object.hasOwn(f.backend.prepares[0]!, 'skillPack'), false);
  assert.equal(Object.hasOwn(f.backend.prepares[0]!, 'acceptance'), false);
  assert.match(f.backend.runs[0]!.prompt, /^\[Mounted Skills\]/);
  assert.match(f.backend.runs[0]!.prompt, /alpha/);
  const locked = structuredClone(first.acceptanceLock);

  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  await writeFile(join(source, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: alpha description\n---\n\n# Alpha v2\n');
  const second = await gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'hot-update', input: { prompt: 'continue' },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 2);
  assert.equal(second.attempts.length, 2);
  assert.deepEqual(second.acceptanceLock, locked);
  assert.notEqual(second.mountedSkills?.alpha?.revision, first.mountedSkills?.alpha?.revision);
  assert.deepEqual(second.attempts[1].input.skillPack, { skills: ['alpha'], sourceDirs: [source] });
  assert.match(f.backend.runs[1]!.prompt, /^\[Updated Skills\]/);
  assert.doesNotMatch(f.backend.runs[1]!.prompt, /\[Mounted Skills\]/);
  assert.match(f.backend.runs[1]!.prompt, /alpha/);
  f.backend.runs[1]!.finish({ outcome: 'completed', text: 'second done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  await assert.rejects(gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'bad-acceptance',
    input: { prompt: 'bad', acceptance: { checklistRef: 'OTHER.md' } },
  }), /conflicts with the job acceptanceLock/);
  await assert.rejects(gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'bad-continue-skill',
    input: { prompt: 'bad', skillPack: { skills: ['missing'], sourceDirs: [source] } },
  }), /Missing skill/);

  const final = await gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as any;
  assert.equal(final.attempts.length, 2);
  assert.equal(f.backend.runs.length, 2);
  assert.equal((await gateway.invoke('execution_list', { originSessionId: 'root' }) as { jobs: unknown[] }).jobs.length, 1);
});

test('changing role on continue never rewrites the frozen acceptance lock', async t => {
  const roleRoot = await mkdtemp(join(tmpdir(), 'role-change-'));
  t.after(() => rm(roleRoot, { recursive: true, force: true }));
  const profileAPath = join(roleRoot, 'profile-a.json');
  const profileBPath = join(roleRoot, 'profile-b.json');
  await writeFile(join(roleRoot, 'ROLE-A.md'), '# Role A\n');
  await writeFile(join(roleRoot, 'ROLE-B.md'), '# Role B\n');
  await writeFile(profileAPath, JSON.stringify({ id: 'role-a', version: '1', instructionsPath: 'ROLE-A.md', entrySkill: 'test', skills: [{ key: 'test', name: 'test' }] }));
  await writeFile(profileBPath, JSON.stringify({ id: 'role-b', version: '1', instructionsPath: 'ROLE-B.md', entrySkill: 'test', skills: [{ key: 'test', name: 'test' }] }));
  const f = await gatewayFixture(t, {}, { profiles: { 'role-a': profileAPath, 'role-b': profileBPath } });
  const cwd = join(f.root, 'worktree');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await mkdir(join(cwd, '.agents', 'skills', 'test'), { recursive: true });
  await writeFile(join(cwd, '.agents', 'skills', 'test', 'SKILL.md'), '---\nname: test\ndescription: test skill\n---\n# Test\n');
  await writeFile(join(cwd, 'CHECKLIST.md'), '# Checklist\n');
  await writeFile(join(cwd, 'RUBRIC.md'), '# Rubric\n');
  const gateway = f.gateway();
  const first = await gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId: 'role-a-submit',
    input: { cwd, prompt: 'initial', agentPreset: 'standard', roleId: 'role-a',
      acceptance: { checklistRef: 'CHECKLIST.md', rubricRef: 'RUBRIC.md' } },
  }) as any;
  assert.equal(first.error, undefined, `role submit failed: ${first.error ?? first.diagnostic ?? 'unknown'}`);
  await until(async () => f.backend.runs.length, count => count === 1);
  const locked = structuredClone(first.acceptanceLock);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  const second = await gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'role-b-continue',
    input: { prompt: 'continue', roleId: 'role-b' },
  }) as any;
  assert.equal(second.error, undefined, `role continue failed: ${second.error ?? second.diagnostic ?? 'unknown'}`);
  assert.equal(second.attempts[1].input.roleId, 'role-b');
  assert.deepEqual(second.acceptanceLock, locked);
  assert.equal(second.acceptanceLock.checklistRef, 'CHECKLIST.md');
  assert.equal(second.acceptanceLock.rubricRef, 'RUBRIC.md');
});

test('gateway continue uses the initial header when the job had no prior skill mount', async t => {
  const f = await gatewayFixture(t);
  const cwd = join(f.root, 'worktree'), source = join(f.root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  const gateway = f.gateway();
  const first = await gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId: 'without-skills',
    input: { cwd, prompt: 'initial', agentPreset: 'standard' },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 1);
  assert.equal(first.mountedSkills, undefined);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  await gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'first-mount',
    input: { prompt: 'continue', skillPack: { skills: ['alpha'], sourceDirs: [source] } },
  });
  await until(async () => f.backend.runs.length, count => count === 2);
  assert.match(f.backend.runs[1]!.prompt, /^\[Mounted Skills\]/);
  assert.doesNotMatch(f.backend.runs[1]!.prompt, /\[Updated Skills\]/);
  f.backend.runs[1]!.finish({ outcome: 'completed', text: 'done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');
});

test('gateway continue removes stale skills from disk, manifest and delta prompt', async t => {
  const f = await gatewayFixture(t);
  const cwd = join(f.root, 'worktree'), source = join(f.root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  await makeSkill(source, 'beta');
  const gateway = f.gateway();
  const first = await gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId: 'mount-both',
    input: { cwd, prompt: 'initial', agentPreset: 'standard', skillPack: { skills: ['alpha', 'beta'], sourceDirs: [source] } },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 1);
  assert.deepEqual(Object.keys(first.mountedSkills), ['alpha', 'beta']);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  const second = await gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'remove-beta',
    input: { prompt: 'continue', skillPack: { skills: ['alpha'], sourceDirs: [source] } },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 2);
  assert.deepEqual(Object.keys(second.mountedSkills), ['alpha']);
  await assert.rejects(lstat(join(cwd, '.agents', 'skills', 'beta')), /ENOENT/);
  const manifest = JSON.parse(await readFile(join(cwd, '.agents', 'skills', '.manifest.json'), 'utf8')) as { skills: Array<{ name: string }> };
  assert.deepEqual(manifest.skills.map(skill => skill.name), ['alpha']);
  assert.match(f.backend.runs[1]!.prompt, /^\[Updated Skills\]/);
  assert.match(f.backend.runs[1]!.prompt, /- beta \(removed\)/);
  assert.doesNotMatch(f.backend.runs[1]!.prompt, /\[Mounted Skills\]/);
  f.backend.runs[1]!.finish({ outcome: 'completed', text: 'second done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');
});

test('gateway rejects a symlinked cwd outside allowedDirectories before prepare or projection writes', async t => {
  const f = await gatewayFixture(t);
  const allowed = join(f.root, 'allowed'), outside = join(f.root, 'outside-worktree');
  await mkdir(allowed, { recursive: true });
  await mkdir(join(outside, '.git'), { recursive: true });
  const link = join(allowed, 'link');
  await symlink(outside, link, 'dir');
  await makeSkill(outside, 'alpha');
  const gateway = f.gateway();
  await gateway.invoke('execution_target_create', {
    targetId: 'restricted', kind: 'resident_agent', name: 'Restricted', connectionId: 'remote:local',
    binding: { cwd: link, agentPreset: 'standard', roleId: 'reviewer', allowedDirectories: [allowed] },
  });

  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'restricted', clientRequestId: 'escape',
    input: { prompt: 'must not run', skillPack: { skills: ['alpha'], sourceDirs: [outside] } },
  }), /outside allowedDirectories after realpath resolution/);
  assert.equal(f.backend.prepares.length, 0);
  assert.equal(f.backend.runs.length, 0);
  assert.deepEqual((await gateway.invoke('execution_list', { originSessionId: 'root' }) as { jobs: unknown[] }).jobs, []);
  await assert.rejects(lstat(join(outside, '.agents', 'skills')), /ENOENT/);
  await assert.rejects(lstat(join(outside, '.claude', 'skills')), /ENOENT/);
});

test('gateway request preflight.allowedDirectories blocks a symlinked cwd before prepare or projection writes', async t => {
  const f = await gatewayFixture(t);
  const allowed = join(f.root, 'request-allowed'), outside = join(f.root, 'request-outside');
  await mkdir(allowed, { recursive: true });
  await mkdir(join(outside, '.git'), { recursive: true });
  const link = join(allowed, 'link');
  await symlink(outside, link, 'dir');
  await makeSkill(outside, 'alpha');
  const gateway = f.gateway();
  await gateway.invoke('execution_target_create', {
    targetId: 'request-scoped', kind: 'agent_host', name: 'Request scoped host', connectionId: 'remote:local', binding: {},
  });

  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'request-scoped', clientRequestId: 'request-escape',
    input: { cwd: link, prompt: 'must not run', preflight: { allowedDirectories: [allowed] },
      skillPack: { skills: ['alpha'], sourceDirs: [outside] } },
  }), /outside allowedDirectories after realpath resolution/);
  assert.equal(f.backend.prepares.length, 0);
  assert.equal(f.backend.runs.length, 0);
  assert.deepEqual((await gateway.invoke('execution_list', { originSessionId: 'root' }) as { jobs: unknown[] }).jobs, []);
  await assert.rejects(lstat(join(outside, '.agents', 'skills')), /ENOENT/);
  await assert.rejects(lstat(join(outside, '.claude', 'skills')), /ENOENT/);

  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'request-scoped', clientRequestId: 'missing-root',
    input: { cwd: outside, prompt: 'must not run', preflight: { allowedDirectories: [join(f.root, 'missing')] },
      skillPack: { skills: ['alpha'], sourceDirs: [outside] } },
  }), /Allowed root must already exist and be a directory:/);
  assert.equal(f.backend.prepares.length, 0);
  assert.deepEqual((await gateway.invoke('execution_list', { originSessionId: 'root' }) as { jobs: unknown[] }).jobs, []);
  await assert.rejects(lstat(join(outside, '.agents', 'skills')), /ENOENT/);
});

test('SQLite restart preserves mountedSkills and the complete acceptanceLock', async t => {
  const f = await gatewayFixture(t, { storageBackend: 'sqlite' });
  const cwd = join(f.root, 'worktree'), source = join(f.root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  await writeFile(join(cwd, 'CHECKLIST.md'), '# Checklist\n');
  const gateway = f.gateway();
  const first = await gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId: 'sqlite-submit',
    input: { cwd, prompt: 'initial', agentPreset: 'standard', skillPack: { skills: ['alpha'], sourceDirs: [source] },
      acceptance: { checklistRef: 'CHECKLIST.md' } },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 1);
  const mountedSkills = structuredClone(first.mountedSkills), acceptanceLock = structuredClone(first.acceptanceLock);
  assert.equal(typeof acceptanceLock.lockedAt, 'string');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');
  await gateway.close();

  const reopened = f.gateway();
  const restored = await reopened.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as any;
  assert.deepEqual(restored.mountedSkills, mountedSkills);
  assert.deepEqual(restored.acceptanceLock, acceptanceLock);
});

test('idempotent submit replay performs no manifest write and frozen acceptance distinguishes ref conflicts from disk drift', async t => {
  const f = await gatewayFixture(t);
  const cwd = join(f.root, 'worktree'), source = join(f.root, 'source');
  await mkdir(join(cwd, '.git'), { recursive: true });
  await makeSkill(source, 'alpha');
  await writeFile(join(cwd, 'CHECKLIST.md'), '# Checklist\n');
  await writeFile(join(cwd, 'OTHER.md'), '# Other\n');
  const gateway = f.gateway();
  const submit = () => gateway.invoke('execution_submit', {
    originSessionId: 'root', targetId: 'legacy:local', clientRequestId: 'replay-submit',
    input: { cwd, prompt: 'initial', agentPreset: 'standard', skillPack: { skills: ['alpha'], sourceDirs: [source] },
      acceptance: { checklistRef: 'CHECKLIST.md' } },
  }) as Promise<any>;
  const first = await submit();
  await until(async () => f.backend.runs.length, count => count === 1);
  const manifestPath = join(cwd, '.agents', 'skills', '.manifest.json');
  const manifestBytes = await readFile(manifestPath, 'utf8');
  const oldTime = new Date('2001-01-01T00:00:00.000Z');
  await utimes(manifestPath, oldTime, oldTime);
  const mtime = (await stat(manifestPath)).mtimeMs;
  const replay = await submit();
  assert.equal(replay.jobId, first.jobId);
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBytes);
  assert.equal((await stat(manifestPath)).mtimeMs, mtime);
  assert.equal(f.backend.runs.length, 1);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  const second = await gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'same-acceptance',
    input: { prompt: 'continue', acceptance: { checklistRef: 'CHECKLIST.md' } },
  }) as any;
  await until(async () => f.backend.runs.length, count => count === 2);
  assert.deepEqual(second.acceptanceLock, first.acceptanceLock);
  f.backend.runs[1]!.finish({ outcome: 'completed', text: 'second done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as Promise<any>, item => item.executionStatus === 'completed');

  await assert.rejects(gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'different-ref',
    input: { prompt: 'bad', acceptance: { checklistRef: 'OTHER.md' } },
  }), /input\.acceptance conflicts with the job acceptanceLock/);
  await writeFile(join(cwd, 'CHECKLIST.md'), '# Changed on disk\n');
  await assert.rejects(gateway.invoke('execution_continue', {
    originSessionId: 'root', jobId: first.jobId, clientRequestId: 'changed-file',
    input: { prompt: 'bad', acceptance: { checklistRef: 'CHECKLIST.md' } },
  }), /Frozen acceptance file changed on disk since execution_submit/);
  const final = await gateway.invoke('execution_get', { originSessionId: 'root', jobId: first.jobId }) as any;
  assert.equal(final.attempts.length, 2);
  assert.equal(f.backend.runs.length, 2);
});
