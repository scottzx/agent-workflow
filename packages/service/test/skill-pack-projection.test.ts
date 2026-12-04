import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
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

  const manifestPath = join(cwd, '.agents', 'skills', '.manifest.json');
  const firstManifest = await readFile(manifestPath, 'utf8');
  const claude = join(cwd, '.claude', 'skills');
  assert.equal((await lstat(claude)).isSymbolicLink(), true);
  assert.equal(await realpath(claude), await realpath(join(cwd, '.agents', 'skills')));

  const unchanged = await materializeSkillPack({ cwd, graph: firstGraph, requireGitAnchor: true, now: '2026-12-04T01:00:00.000Z' });
  assert.deepEqual(unchanged.mounted, []);
  assert.deepEqual(unchanged.updated, []);
  assert.deepEqual(unchanged.unchanged.map(skill => skill.name), ['alpha']);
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

async function gatewayFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'skill-pack-gateway-'));
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(server);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token: 'fixture-host-token' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'client'), port: 0, storageBackend: 'json',
    remotes: { local: { url, token: 'fixture-host-token' } },
    workbench: { reviewerId: 'reviewer', projectRoot: root }, pollIntervalMs: 60_000,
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
