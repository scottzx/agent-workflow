import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';
import { branchIsMerged, createManagedWorktree, disallowedDirtyFiles, fastForwardManagedWorktree, inspectManagedWorktree, removeManagedWorktree, resolveGitRepository } from '../src/execution/worktree-isolation.js';
import { canonicalWorkspacePath } from '../src/execution/workspace-activity.js';

const exec = promisify(execFile);
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-C', cwd, ...args]);
  return stdout.trim();
}
async function repo(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'worktree-isolation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  await mkdir(cwd);
  await git(cwd, ['init']);
  await git(cwd, ['config', 'user.name', 'Test']);
  await git(cwd, ['config', 'user.email', 'test@example.com']);
  await writeFile(join(cwd, 'README.md'), 'base\n');
  await git(cwd, ['add', '.']);
  await git(cwd, ['commit', '-m', 'base']);
  return { root, cwd };
}

test('host job metadata and skill projection are not treated as business dirt', () => {
  const dirty = disallowedDirtyFiles({ generatedDirtyPrefixes: ['.1agents/jobs', '.agents/skills', '.claude/skills'] } as any, [
    '.1agents/jobs/job/result-metadata.json', '.agents/skills/alpha/SKILL.md', '.claude/skills', 'one.txt',
  ]);
  assert.deepEqual(dirty, ['one.txt']);
});

test('worktree isolation refuses non-git directories', async t => {
  const { root } = await repo(t);
  const plain = join(root, 'plain');
  await mkdir(plain);
  await assert.rejects(resolveGitRepository(plain), /git working directory/);
});

test('managed worktree inspects base-relative diff, fast-forwards and cleans safely', async t => {
  const { root, cwd } = await repo(t);
  const record = await createManagedWorktree({ stateDirectory: join(root, 'state'), originalCwd: cwd, token: 'token-a', mergePolicy: 'ff-only' });
  await writeFile(join(record.worktreePath, 'feature.txt'), 'feature\n');
  await git(record.worktreePath, ['add', '.']);
  await git(record.worktreePath, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'feature']);
  const inspection = await inspectManagedWorktree(record);
  assert.match(inspection.diff, /feature\.txt/);
  assert.equal(inspection.dirty, false);
  assert.equal(await branchIsMerged(record), false);
  await fastForwardManagedWorktree(record, inspection.headCommit);
  assert.equal(await branchIsMerged(record), true);
  assert.match(await readFile(join(cwd, 'feature.txt'), 'utf8'), /feature/);
  await removeManagedWorktree(record);
  await assert.rejects(access(record.worktreePath));
});

test('manual cleanup refuses an unmerged branch and never removes the business repo', async t => {
  const { root, cwd } = await repo(t);
  const record = await createManagedWorktree({ stateDirectory: join(root, 'state'), originalCwd: cwd, token: 'token-b', mergePolicy: 'manual' });
  await writeFile(join(record.worktreePath, 'manual.txt'), 'manual\n');
  await git(record.worktreePath, ['add', '.']);
  await git(record.worktreePath, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'manual']);
  await assert.rejects(removeManagedWorktree({ ...record, worktreePath: cwd }), /outside the managed worktree root/);
  assert.equal(await branchIsMerged(record), false);
  await git(cwd, ['merge', '--ff-only', record.branch]);
  await removeManagedWorktree(record);
  await assert.rejects(access(record.worktreePath));
});

class Backend implements A2ABackend {
  readonly prepares: A2APrepareInput[] = [];
  readonly preflights: A2APreflightInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string; finish: (result: A2ARunResult) => void }> = [];
  async preflight(input: A2APreflightInput) {
    this.preflights.push(structuredClone(input));
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(structuredClone(input));
    return { sessionId: input.sessionId ?? `session-${this.prepares.length}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
}

async function until<T>(read: () => Promise<T> | T, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`condition deadline; last=${JSON.stringify(last)}`);
}

async function gatewayFixture(t: TestContext, storageBackend: 'json' | 'sqlite' = 'json') {
  const { root, cwd } = await repo(t);
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token: '{{SECRET_5zbryctw}}' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend, pollIntervalMs: 60_000,
    remotes: { local: { url, token: '{{SECRET_5zbryctw}}' } }, worktreeRoot: join(root, 'managed'),
    workbench: { reviewerId: 'reviewer', projectRoot: root },
  };
  const gateway = new RemoteAgentGateway(config);
  t.after(async () => { await gateway.close(); await host.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { root, cwd, backend, gateway, config };
}

async function commitFile(target: A2ATarget, name: string, content: string) {
  await writeFile(join(target.cwd, name), content);
  await git(target.cwd, ['add', '.']);
  await git(target.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', name]);
}

async function accept(gateway: RemoteAgentGateway, jobId: string) {
  const view = await gateway.invoke('execution_get', { originSessionId: 'pm', jobId }) as any;
  return gateway.invoke('execution_review', { originSessionId: 'pm', jobId, attemptId: view.currentAttemptId,
    resultRevision: view.resultRevision, resultDigest: view.resultDigest, reviewStatus: 'accepted',
    decidedBy: { kind: 'coach', agent: 'test', sessionId: 'pm' } }) as Promise<any>;
}

test('gateway rejects illegal isolation and non-git cwd before creating jobs', async t => {
  const { root, cwd, gateway } = await gatewayFixture(t);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'x', agentPreset: 'standard', isolation: 'docker' } }), /input\.isolation/);
  const plain = join(root, 'plain'); await mkdir(plain);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd: plain, prompt: 'x', agentPreset: 'standard', isolation: 'worktree' } }), /git working directory/);
  assert.deepEqual((await gateway.invoke('execution_list', { originSessionId: 'pm' }) as any).jobs, []);
});

test('two parallel worktree writes stay isolated and activity collapses their cleaned paths to the business cwd', async t => {
  const { root, cwd, backend, gateway } = await gatewayFixture(t);
  const submit = (name: string) => gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    clientRequestId: name, input: { cwd, prompt: name, agentPreset: 'standard', isolation: 'worktree' } }) as Promise<any>;
  const [one, two] = await Promise.all([submit('one'), submit('two')]);
  await until(() => backend.runs.length, count => count === 2);
  assert.notEqual(one.isolation.worktreePath, two.isolation.worktreePath);
  assert.ok(one.isolation.worktreePath.startsWith(await realpath(join(root, 'managed'))));
  assert.equal(one.isolation.status, 'active');
  const preflightOne = backend.preflights.find(item => item.cwd === one.isolation.executionCwd)!;
  assert.ok(preflightOne);
  assert.deepEqual(preflightOne.allowedDirectories, [one.isolation.worktreePath]);
  const runOne = backend.runs.find(run => run.target.cwd === one.isolation.executionCwd)!;
  const runTwo = backend.runs.find(run => run.target.cwd === two.isolation.executionCwd)!;
  assert.ok(runOne); assert.ok(runTwo);
  await commitFile(runOne.target, 'one.txt', 'one\n');
  await commitFile(runTwo.target, 'two.txt', 'two\n');
  runOne.finish({ outcome: 'completed', text: 'one done' });
  runTwo.finish({ outcome: 'completed', text: 'two done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: one.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: two.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  const acceptedOne = await accept(gateway, one.jobId);
  assert.equal(acceptedOne.isolation.status, 'awaiting_manual_merge');
  assert.match(acceptedOne.isolation.diff, /one\.txt/);
  assert.equal(await branchIsMerged(acceptedOne.isolation), false);
  await assert.rejects(gateway.invoke('execution_continue', { originSessionId: 'pm', jobId: one.jobId, input: { prompt: 'late continue' } }), /finalized/);
  await assert.rejects(access(join(cwd, 'one.txt')));
  await git(cwd, ['merge', '--ff-only', acceptedOne.isolation.branch]);
  const cleaned = await gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: one.jobId }) as any;
  assert.equal(cleaned.isolation.status, 'removed');
  await assert.rejects(access(acceptedOne.isolation.worktreePath));
  const acceptedTwo = await accept(gateway, two.jobId);
  await git(cwd, ['merge', '--no-ff', acceptedTwo.isolation.branch, '-m', 'merge two']);
  await gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: two.jobId });
  assert.match(await readFile(join(cwd, 'one.txt'), 'utf8'), /one/);
  assert.match(await readFile(join(cwd, 'two.txt'), 'utf8'), /two/);
  const activity = gateway.workspaceActivityView();
  assert.deepEqual(activity.items.map(item => item.cwd), [canonicalWorkspacePath(cwd)]);
  assert.equal(activity.items.some(item => item.cwd.includes(`${sep}managed${sep}`)), false);
});

test('ff-only isolation merges and removes the temporary tree automatically after acceptance', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'ff', agentPreset: 'standard', isolation: 'worktree', isolationMerge: 'ff-only' } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  await commitFile(backend.runs[0]!.target, 'ff.txt', 'ff\n');
  backend.runs[0]!.finish({ outcome: 'completed', text: 'ff done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: submitted.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  const accepted = await accept(gateway, submitted.jobId);
  assert.equal(accepted.isolation.status, 'removed');
  assert.match(await readFile(join(cwd, 'ff.txt'), 'utf8'), /ff/);
  await assert.rejects(access(accepted.isolation.worktreePath));
});

test('SQLite restart preserves worktree isolation metadata', async t => {
  const { cwd, gateway, config } = await gatewayFixture(t, 'sqlite');
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'sqlite', agentPreset: 'standard', isolation: 'worktree' } }) as any;
  assert.ok(submitted.isolation?.worktreePath);
  await gateway.close();
  const restarted = new RemoteAgentGateway(config);
  t.after(() => restarted.close());
  const view = await restarted.invoke('isolation_get', { originSessionId: 'pm', jobId: submitted.jobId }) as any;
  assert.equal(view.isolation.worktreePath, submitted.isolation.worktreePath);
  assert.equal(view.isolation.status, 'active');
});

test('isolation participates in idempotency digests', async t => {
  const { cwd, gateway } = await gatewayFixture(t);
  const base = { originSessionId: 'pm', targetId: 'legacy:local', clientRequestId: 'same-request',
    input: { cwd, prompt: 'same', agentPreset: 'standard' } };
  const first = await gateway.invoke('execution_submit', base) as any;
  await assert.rejects(gateway.invoke('execution_submit', { ...base, input: { ...base.input, isolation: 'worktree' } }), /idempoten|different|conflict/i);
  assert.equal((await gateway.invoke('isolation_get', { originSessionId: 'pm', jobId: first.jobId }) as any).isolation, null);
});

test('continue reuses the original isolation worktree', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const first = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'first', agentPreset: 'standard', isolation: 'worktree' } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  backend.runs[0]!.finish({ outcome: 'completed', text: 'first done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: first.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  const second = await gateway.invoke('execution_continue', { originSessionId: 'pm', jobId: first.jobId,
    input: { prompt: 'continue' } }) as any;
  assert.equal(second.error, undefined, second.error ?? second.diagnostic);
  assert.equal(second.isolation.worktreePath, first.isolation.worktreePath);
  await until(() => backend.runs.length, count => count === 2);
  assert.equal(backend.runs[1]!.target.cwd, first.isolation.executionCwd);
  backend.runs[1]!.finish({ outcome: 'completed', text: 'second done' });
});

test('dirty manual worktree cannot be cleaned without committing first', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'dirty', agentPreset: 'standard', isolation: 'worktree' } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  await writeFile(join(backend.runs[0]!.target.cwd, 'dirty.txt'), 'uncommitted\n');
  backend.runs[0]!.finish({ outcome: 'completed', text: 'dirty done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: submitted.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  const accepted = await accept(gateway, submitted.jobId);
  assert.equal(accepted.isolation.dirty, true);
  await assert.rejects(gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: submitted.jobId }), /uncommitted changes/);
  await git(backend.runs[0]!.target.cwd, ['add', '.']);
  await git(backend.runs[0]!.target.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'dirty']);
  await git(cwd, ['merge', '--ff-only', accepted.isolation.branch]);
  const cleaned = await gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: submitted.jobId }) as any;
  assert.equal(cleaned.isolation.status, 'removed');
});

test('failed ff-only merge cannot be force-cleaned without an explicit audit note', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'ff-fail', agentPreset: 'standard', isolation: 'worktree', isolationMerge: 'ff-only' } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  await commitFile(backend.runs[0]!.target, 'ff-fail.txt', 'ff\n');
  backend.runs[0]!.finish({ outcome: 'completed', text: 'ff done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: submitted.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  await writeFile(join(cwd, 'diverge.txt'), 'diverge\n');
  await git(cwd, ['add', '.']);
  await git(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'diverge']);
  const accepted = await accept(gateway, submitted.jobId);
  assert.equal(accepted.isolation.status, 'cleanup_failed');
  await assert.rejects(gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: submitted.jobId }), /not merged/);
  await access(accepted.isolation.worktreePath);
  await assert.rejects(gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: submitted.jobId, force: true }), /note/);
  const forced = await gateway.invoke('isolation_cleanup', { originSessionId: 'pm', jobId: submitted.jobId, force: true, note: 'explicitly discard unmerged isolated work' }) as any;
  assert.equal(forced.isolation.status, 'removed');
});

test('async todo dispatch forwards worktree isolation into the shared submit path', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const submitted = await gateway.invoke('async_todo_dispatch', { originSessionId: 'pm', targetId: 'legacy:local', cwd,
    todo: { todoId: 'todo-wt', title: 'Isolated todo', goal: 'isolated todo' }, isolation: 'worktree',
    initiatedBy: { kind: 'coach', agent: 'test', sessionId: 'pm' } }) as any;
  assert.ok(submitted.isolation?.worktreePath);
  await until(() => backend.runs.length, count => count === 1);
  assert.equal(backend.runs[0]!.target.cwd, submitted.isolation.executionCwd);
  backend.runs[0]!.finish({ outcome: 'completed', text: 'todo done' });
});

test('skill projection is materialized inside the isolated tree, not the business tree', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const source = join(cwd, 'skill-source');
  await mkdir(join(source, 'alpha'), { recursive: true });
  await writeFile(join(source, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: alpha skill\n---\n# Alpha\n');
  await git(cwd, ['add', '.']);
  await git(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'skill source']);
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'skills', agentPreset: 'standard', isolation: 'worktree', isolationMerge: 'ff-only',
      skillPack: { skills: ['alpha'], sourceDirs: [source] } } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  await access(join(backend.runs[0]!.target.cwd, '.agents', 'skills', 'alpha', 'SKILL.md'));
  await assert.rejects(access(join(cwd, '.agents', 'skills', 'alpha', 'SKILL.md')));
  backend.runs[0]!.finish({ outcome: 'completed', text: 'skills done' });
  await until(() => gateway.invoke('execution_get', { originSessionId: 'pm', jobId: submitted.jobId }) as Promise<any>, view => view.executionStatus === 'completed');
  const accepted = await accept(gateway, submitted.jobId);
  assert.equal(accepted.isolation.status, 'removed');
});

test('read-only review keeps the business cwd and creates no isolation worktree', async t => {
  const { cwd, backend, gateway } = await gatewayFixture(t);
  const submitted = await gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local',
    input: { cwd, prompt: 'review', agentPreset: 'standard', sandboxMode: 'read-only' } }) as any;
  await until(() => backend.runs.length, count => count === 1);
  assert.equal(backend.runs[0]!.target.cwd, cwd);
  assert.equal(submitted.isolation, undefined);
  assert.deepEqual((await gateway.invoke('isolation_get', { originSessionId: 'pm', jobId: submitted.jobId }) as any).isolation, null);
  backend.runs[0]!.finish({ outcome: 'completed', text: 'review done' });
});
