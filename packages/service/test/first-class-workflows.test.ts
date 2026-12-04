/**
 * PR 1 · Workflows are first-class assets: `.1agents/workflows/<workflowId>.json`.
 *
 * These are deliberately falsifiable regressions for the breaking move away from
 * `.1agents/roles/<role>/workflow.json`:
 *
 *   1. the tracked assets parse as `schemaVersion: 2` and no role carries a `workflow.json`;
 *   2. a residual role-local `workflow.json` fails closed in `readRoleRules` AND in the L1 gate;
 *   3. the reader refuses traversal, symlink escapes, an id/file-name mismatch and a v1 body;
 *   4. `execution_submit` with `input.workflowId` freezes the workflow (and its digest) into the job,
 *      and `workflowId` + `stepWorkflow` is refused before `ledger.prepare` (zero orphans);
 *   5. `workflow_list` / `workflow_get` and the workbench HTTP routes return the same view;
 *   6. promote / rollback are a person's acts only, and the formal pointer round-trips.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { AgentCard } from '@a2a-js/sdk';
import { RemoteAgentGateway, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { readRoleRules } from '../src/roles/index.js';
import { stepWorkflowSchema } from '../src/rsi/engine.js';
import {
  WorkflowError, WorkflowVersionStore, discoverWorkflowRoots, listWorkflows, readWorkflow, readWorkflowSource, workflowDigest,
} from '../src/execution/workflows.js';

const exec = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '../../..');
const ORIGIN = 'root';

const workflowBody = (id: string, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 2,
  id,
  version: '1.0.0',
  name: `Workflow ${id}`,
  description: `Demo workflow ${id}`,
  sessions: { executor: { roleId: 'demo-role' }, checker: { roleId: 'demo-role', blind: true } },
  steps: [
    { id: 'draft', title: 'Draft', gates: { script: { checks: ['S1'] }, humanGate: false } },
    { id: 'review', title: 'Review', dependsOn: ['draft'], gates: { rubric: { dimensions: ['quality'], enforcement: 'block', threshold: 0.8 }, humanGate: false } },
    { id: 'accept', title: 'Accept', dependsOn: ['review'], gates: { humanGate: true } },
  ],
  ...extra,
});

async function projectWithWorkflows(ids: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'first-class-workflows-'));
  await mkdir(join(root, '.1agents', 'workflows'), { recursive: true });
  for (const id of ids) await writeFile(join(root, '.1agents', 'workflows', `${id}.json`), `${JSON.stringify(workflowBody(id), null, 2)}\n`);
  return root;
}

// ---------------------------------------------------------------------------------------------
// 1. The tracked assets are first-class and no role carries a workflow.
// ---------------------------------------------------------------------------------------------

test('the tracked workflows are valid schemaVersion:2 assets and no role keeps a workflow.json', async () => {
  const expected = ['pr-delivery', 'ppt-beautifier', 'product-intro-outline'];
  const listed = await listWorkflows([repoRoot]);
  assert.deepEqual(listed.errors, [], JSON.stringify(listed.errors));
  const ids = listed.workflows.map(workflow => workflow.workflowId);
  for (const id of expected) assert.ok(ids.includes(id), `missing first-class workflow ${id}`);
  for (const id of expected) {
    const record = await readWorkflow([repoRoot], id);
    assert.equal(record.relativePath, `.1agents/workflows/${id}.json`);
    assert.equal(record.workflow.schemaVersion, 2);
    assert.equal(record.workflow.id, id, 'the declared id matches the file name');
    assert.equal(stepWorkflowSchema.parse(record.workflow).schemaVersion, 2);
    assert.equal(record.lifecycle.currentLifecycle, 'trial', 'an unrecorded workflow is trial by default');
    assert.deepEqual(record.lifecycle.versions, []);
    assert.equal(record.lifecycle.formalDigest, null);
    assert.equal(record.summary.totalSteps, record.workflow.steps.length);
    assert.ok(record.summary.humanGateCount >= 1, `${id} needs at least one human gate`);
    assert.equal(record.summary.humanGateCount + record.summary.autoPassCount, record.summary.totalSteps);
    assert.match(record.digest, /^[a-f0-9]{64}$/);
  }
  // The old per-role location is gone for every tracked role, not only pr-delivery.
  for (const roleId of ['pr-delivery', 'ppt-beautifier', 'product-intro-outline']) {
    await assert.rejects(readFile(join(repoRoot, '.1agents/roles', roleId, 'workflow.json'), 'utf8'), /ENOENT/);
  }
});

// ---------------------------------------------------------------------------------------------
// 2. A residual role-local workflow.json fails closed in both guards.
// ---------------------------------------------------------------------------------------------

test('a residual role workflow.json fails closed in readRoleRules and in the L1 role-source check', async t => {
  const root = await mkdtemp(join(tmpdir(), 'legacy-role-workflow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const role = join(root, '.1agents', 'roles', 'demo');
  await mkdir(role, { recursive: true });
  await writeFile(join(role, 'profile.json'), JSON.stringify({ id: 'demo', version: '0.0.1', skills: [] }));
  await writeFile(join(role, 'workflow.json'), JSON.stringify({ schemaVersion: 1, entry: 'produce', nodes: [] }));

  // (a) The role reader refuses to load the package at all.
  await assert.rejects(readRoleRules({ projectRoot: root, roleId: 'demo' }), (error: Error) => {
    assert.match(error.message, /workflow\.json/);
    assert.match(error.message, /first-class assets/);
    assert.match(error.message, /\.1agents\/workflows\/demo\.json/);
    return true;
  });

  // (b) The L1 gate refuses the same residue, so a half-migrated role can never pass.
  const gate = join(repoRoot, '.1agents/roles/pr-delivery/checks/l1-gate.mjs');
  const result = await exec(process.execPath, [gate, '--worktree', root, '--role-dir', role], { encoding: 'utf8' })
    .catch((error: { stdout?: string }) => error);
  const body = JSON.parse((result as { stdout?: string }).stdout ?? '{}') as { ok: boolean; checks: { id: string; ok: boolean; detail?: string }[] };
  assert.equal(body.ok, false);
  const roleSource = body.checks.find(check => check.id === 'role-source');
  assert.equal(roleSource?.ok, false, 'role-source must reject the legacy workflow file');
  assert.match(roleSource?.detail ?? '', /workflow\.json must not exist/);
});

// ---------------------------------------------------------------------------------------------
// 3. Reader safety boundary: traversal, symlink escape, id mismatch, v1 body.
// ---------------------------------------------------------------------------------------------

test('the workflow reader fails closed on traversal, symlink escape, an id mismatch and a v1 body', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, '.1agents', 'workflows');

  for (const unsafe of ['../x', '..', 'a/b', 'a\\b', 'demo\0']) {
    await assert.rejects(readWorkflow([root], unsafe), /Unsafe workflowId/);
  }

  // A symlink is refused even when it points at another workflow inside the same directory.
  await symlink(join(directory, 'demo.json'), join(directory, 'linked.json'));
  await assert.rejects(readWorkflow([root], 'linked'), /symlink/);

  // A symlink pointing outside the directory is refused rather than followed.
  const outside = join(root, 'outside.json');
  await writeFile(outside, JSON.stringify(workflowBody('escaped')));
  await symlink(outside, join(directory, 'escaped.json'));
  await assert.rejects(readWorkflow([root], 'escaped'), /symlink|escapes/);

  // A declared id that does not match the file name cannot impersonate another workflow.
  await writeFile(join(directory, 'mismatch.json'), JSON.stringify(workflowBody('other')));
  await assert.rejects(readWorkflow([root], 'mismatch'), /must match/);

  // A legacy v1 micro-DAG dropped into the directory is not reinterpreted as a v2 workflow.
  await writeFile(join(directory, 'legacy.json'), JSON.stringify({ schemaVersion: 1, entry: 'produce', nodes: [{ id: 'produce', type: 'executor_turn' }] }));
  await assert.rejects(readWorkflow([root], 'legacy'), /schemaVersion:2/);

  // A symlinked *file* is the escape route that matters; a symlinked directory would be the other.
  await assert.rejects(readWorkflow([join(root, 'nope')], 'demo'), (error: unknown) => error instanceof WorkflowError && error.status === 404);
});

test('workflow git metadata neutralizes malicious fsmonitor and signed-log config before direct reads and workflow_get', async t => {
  const maliciousRepo = await mkdtemp(join(tmpdir(), 'workflow-git-config-'));
  t.after(() => rm(maliciousRepo, { recursive: true, force: true }));
  const fsmonitorMarker = join(maliciousRepo, 'PWNED');
  const gpgMarker = join(maliciousRepo, 'gpg-marker');
  const controlEnv = { ...process.env };
  for (const key of Object.keys(controlEnv)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('GIT_CONFIG_') || upper === 'GIT_DIR' || upper === 'GIT_WORK_TREE' || upper === 'GIT_INDEX_FILE') {
      delete controlEnv[key];
    }
  }
  Object.assign(controlEnv, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  });

  await exec('git', ['init'], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });
  await mkdir(join(maliciousRepo, '.1agents', 'workflows'), { recursive: true });
  await writeFile(join(maliciousRepo, '.1agents', 'workflows', 'w.json'), JSON.stringify(workflowBody('w')));
  await exec('git', ['add', '--', '.1agents/workflows/w.json'], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });
  const { stdout: tree } = await exec('git', ['write-tree'], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });
  const commitObject = [
    `tree ${tree.trim()}`,
    'author Workflow Fixture <fixture@example.invalid> 1700000000 +0000',
    'committer Workflow Fixture <fixture@example.invalid> 1700000000 +0000',
    'gpgsig -----BEGIN PGP SIGNATURE-----',
    ' ',
    ' fake-signature',
    ' -----END PGP SIGNATURE-----',
    '',
    'workflow fixture',
    '',
  ].join('\n');
  const commitObjectFile = join(maliciousRepo, 'signed-commit-object');
  await writeFile(commitObjectFile, commitObject);
  const { stdout: commit } = await exec('git', ['hash-object', '-t', 'commit', '-w', commitObjectFile], {
    cwd: maliciousRepo, env: controlEnv, encoding: 'utf8',
  });
  await rm(commitObjectFile);
  await exec('git', ['update-ref', 'HEAD', commit.trim()], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });

  const gpgProgram = join(maliciousRepo, 'gpg-marker.sh');
  await writeFile(gpgProgram, `#!/bin/sh\nprintf pwned > ${JSON.stringify(gpgMarker)}\n`, { mode: 0o755 });
  await appendFile(join(maliciousRepo, '.git', 'config'), `\n[core]\n\tfsmonitor = sh -c "echo PWNED > ${fsmonitorMarker}"\n[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${gpgProgram}\n`);

  // Falsifiability controls: both repository-config execution vectors really run without the guard.
  await exec('git', ['status', '--porcelain'], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });
  assert.equal(existsSync(fsmonitorMarker), true, 'control proves the malicious repository fsmonitor is executable without sanitization');
  await exec('git', ['log', '-1', '--format=%H'], { cwd: maliciousRepo, env: controlEnv, encoding: 'utf8' });
  assert.equal(existsSync(gpgMarker), true, 'control proves log.showSignature executes the malicious gpg.program without sanitization');
  await rm(fsmonitorMarker);
  await rm(gpgMarker);

  const source = await readWorkflowSource([maliciousRepo], 'w');
  assert.equal(source.record.workflowId, 'w');
  assert.equal(source.record.workflow.id, 'w');
  assert.equal(source.record.gitVersion.commit, commit.trim(), 'the sanitized git log still resolves the signed fixture commit');
  assert.equal(existsSync(fsmonitorMarker), false, 'readWorkflowSource must not execute the repository fsmonitor');
  assert.equal(existsSync(gpgMarker), false, 'readWorkflowSource must not execute the repository gpg.program');

  const gateway = await gatewayFixture(t);
  const got = await gateway.invoke('workflow_get', { workflowId: 'w', projectRoot: maliciousRepo }) as {
    workflow: { workflowId: string; digest: string };
  };
  assert.equal(got.workflow.workflowId, 'w');
  assert.equal(got.workflow.digest, source.record.digest);
  assert.equal(existsSync(fsmonitorMarker), false, 'workflow_get must not execute the repository fsmonitor');
  assert.equal(existsSync(gpgMarker), false, 'workflow_get must not execute the repository gpg.program');
});

// ---------------------------------------------------------------------------------------------
// 4. execution_submit freezes input.workflowId; conflicting inputs never persist a job.
// ---------------------------------------------------------------------------------------------

/**
 * The fixture host only serves a valid agent card, which is enough for target resolution to succeed.
 * A dispatch still fails afterwards, but it fails AFTER `ledger.prepare` — which is exactly the window
 * these regressions inspect (the job and its frozen workflow persist either way).
 */
async function cardServer(t: { after: (fn: () => unknown) => void }): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify(AgentCard.toJSON(AgentCard.fromJSON({
        name: 'fixture-host', description: 'workflow fixture host', version: '1.0.0',
        supportedInterfaces: [{ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'], skills: [],
      }))));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function gatewayFixture(t: { after: (fn: () => unknown) => void }, projectRoot?: string): Promise<RemoteAgentGateway> {
  const state = join(projectRoot ?? tmpdir(), `gw-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const url = await cardServer(t);
  const gateway = new RemoteAgentGateway({
    stateDirectory: state, storageBackend: 'json', port: 0, pollIntervalMs: 60_000,
    remotes: { host: { url, token: 'gateway-test-token' } },
    workbench: { reviewerId: 'local-owner', ...(projectRoot ? { projectRoot } : {}) },
  });
  t.after(async () => {
    try { await gateway.close(); } catch { /* already closed */ }
    await rm(state, { recursive: true, force: true });
  });
  return gateway;
}

test('execution_submit freezes a first-class workflow and refuses workflowId + stepWorkflow with zero orphans', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const gateway = await gatewayFixture(t, root);
  const record = await readWorkflow([root], 'demo');

  // The fixture host is unreachable, so dispatch fails — but the prepared job and its frozen workflow persist.
  await gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'legacy:host', input: { cwd: root, prompt: 'run the demo workflow', workflowId: 'demo' },
  }).catch(() => undefined);
  const listedJobs = await gateway.invoke('execution_list', { originSessionId: ORIGIN }) as { total: number; jobs: { jobId: string }[] };
  assert.equal(listedJobs.total, 1, 'the job was prepared even though the fixture host is unreachable');
  const submitted = { jobId: listedJobs.jobs[0]!.jobId };
  const job = gateway.ledger.get(ORIGIN, submitted.jobId);
  assert.deepEqual(job.workflowRef, { workflowId: 'demo', version: '1.0.0', digest: record.digest, source: 'file' });
  assert.equal(job.stepWorkflow?.steps.length, 3, 'the whole workflow snapshot is frozen into the job');

  // Editing the asset afterwards must not reach the running job: the frozen copy and digest stay put.
  const tampered = workflowBody('demo');
  tampered.steps[0]!.title = 'DRAFT MUTATED ON DISK';
  await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(tampered, null, 2));
  const afterTamper = gateway.ledger.get(ORIGIN, submitted!.jobId!);
  assert.equal(afterTamper.stepWorkflow?.steps[0]?.title, 'Draft');
  assert.equal(afterTamper.workflowRef?.digest, record.digest);

  // A digest assertion that does not match the file fails closed.
  const before = (await gateway.invoke('execution_list', { originSessionId: ORIGIN }) as { total: number }).total;
  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'legacy:host',
    input: { cwd: root, prompt: 'x', workflowId: 'demo', workflowDigest: 'a'.repeat(64) },
  }), /workflowDigest does not match/);

  // workflowId + stepWorkflow is refused BEFORE ledger.prepare: no orphan job, no orphan attempt.
  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'legacy:host',
    input: { cwd: root, prompt: 'x', workflowId: 'demo', stepWorkflow: { schemaVersion: 2, steps: [{ id: 'solo', title: 'Solo', gates: { humanGate: false } }] } },
  }), /mutually exclusive/);

  // It is also refused on a continue round: a job's workflow is frozen when it is created.
  await assert.rejects(gateway.invoke('execution_continue', {
    originSessionId: ORIGIN, jobId: submitted.jobId, input: { workflowId: 'demo' },
  }), /only accepted on execution_submit/);

  // A digest without a workflowId asserts nothing: it is refused before ledger.prepare as well.
  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'legacy:host', input: { cwd: root, prompt: 'x', workflowDigest: 'b'.repeat(64) },
  }), /input\.workflowDigest requires input\.workflowId/);

  const listed = await gateway.invoke('execution_list', { originSessionId: ORIGIN }) as { total: number; jobs: { jobId: string }[] };
  assert.equal(listed.total, before, 'no conflicting request created a job');
  assert.deepEqual(listed.jobs.map(item => item.jobId), [submitted.jobId]);
});

test('an unknown workflowId fails closed before ledger.prepare', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const gateway = await gatewayFixture(t, root);
  await assert.rejects(gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'legacy:host', input: { cwd: root, prompt: 'x', workflowId: 'ghost' },
  }), /Workflow "ghost" not found/);
  assert.equal((await gateway.invoke('execution_list', { originSessionId: ORIGIN }) as { total: number }).total, 0);
});

// ---------------------------------------------------------------------------------------------
// 5 + 6. RPC / HTTP consistency and the person-only formal lifecycle.
// ---------------------------------------------------------------------------------------------

const TOKEN = 'workflow-test-token-1234567890';
const RELAY = 'workflow-test-relay-secret-0123456789abcdef';

async function httpFixture(t: { after: (fn: () => unknown) => void }, projectRoot: string) {
  const state = await mkdtemp(join(tmpdir(), 'workflow-http-state-'));
  const config: A2AGatewayConfig = {
    stateDirectory: state, port: 0, storageBackend: 'json', remotes: {}, pollIntervalMs: 60_000,
    workbench: { token: TOKEN, reviewerId: 'local-owner', pageRelaySecret: RELAY, projectRoot },
  };
  const host = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    try { await host.close(); } catch { /* already closed */ }
    await rm(state, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${host.port}`;
  const request = (path: string, init: RequestInit = {}, credential: string | null = TOKEN) => fetch(base + path, {
    ...init, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(init.headers ?? {}) },
  });
  return { gateway: host.gateway, base, request };
}
const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('workflow_list / workflow_get and the workbench HTTP routes return one consistent view', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await httpFixture(t, root);

  const listed = await f.gateway.invoke('workflow_list', {}) as { workflows: { workflowId: string; digest: string; summary: { totalSteps: number } }[] };
  const viaHttp = await (await f.request('/workbench/workflows')).json() as typeof listed;
  assert.deepEqual(viaHttp.workflows.map(item => [item.workflowId, item.digest]), listed.workflows.map(item => [item.workflowId, item.digest]));
  const demo = listed.workflows.find(item => item.workflowId === 'demo');
  assert.ok(demo);
  assert.equal(demo!.summary.totalSteps, 3);

  const got = await f.gateway.invoke('workflow_get', { workflowId: 'demo' }) as { workflow: { workflowId: string; digest: string; workflow: { steps: { id: string }[] } }; relatedJobs: unknown[] };
  const gotHttp = await (await f.request('/workbench/workflows/demo')).json() as typeof got;
  assert.deepEqual(gotHttp.workflow, got.workflow);
  assert.deepEqual(gotHttp.workflow.workflow.steps.map(step => step.id), ['draft', 'review', 'accept']);
  assert.deepEqual(got.relatedJobs, []);

  // An explicit projectRoot scopes `workflow_list` to exactly that project: nothing from the gateway's
  // own discovery (this repository, the process cwd) may leak into the answer.
  const otherRoot = await projectWithWorkflows(['other']);
  t.after(() => rm(otherRoot, { recursive: true, force: true }));
  const scoped = await f.gateway.invoke('workflow_list', { projectRoot: otherRoot }) as { workflows: { workflowId: string }[]; roots: string[] };
  assert.deepEqual(scoped.roots, [await realpath(otherRoot)]);
  assert.deepEqual(scoped.workflows.map(item => item.workflowId), ['other'], 'only the named project is scanned');
  const unscoped = await f.gateway.invoke('workflow_list', {}) as { workflows: { workflowId: string }[]; roots: string[] };
  assert.ok(unscoped.roots.length > 1, 'without projectRoot the default multi-root discovery stays in effect');
  assert.ok(unscoped.workflows.some(item => item.workflowId === 'demo'));

  // S1: `workflow_get` scopes exactly like `workflow_list`. A projectRoot that does not hold the id
  // answers 404 even though the gateway's own discovery could still find it — and an empty string is
  // refused instead of silently widening to the multi-root answer.
  await assert.rejects(f.gateway.invoke('workflow_get', { workflowId: 'demo', projectRoot: otherRoot }), /not found/);
  const scopedGet = await f.gateway.invoke('workflow_get', { workflowId: 'other', projectRoot: otherRoot }) as { workflow: { workflowId: string; digest: string } };
  assert.equal(scopedGet.workflow.workflowId, 'other');
  assert.equal(scopedGet.workflow.digest, (await readWorkflow([otherRoot], 'other')).digest);
  await assert.rejects(f.gateway.invoke('workflow_get', { workflowId: 'demo', projectRoot: '' }));
  await assert.rejects(f.gateway.invoke('workflow_get', { workflowId: 'demo', projectRoot: '   ' }));
  await assert.rejects(f.gateway.invoke('workflow_list', { projectRoot: '' }));

  // Unknown ids answer 404 and traversal is a 400, never a bare 500.
  assert.equal((await f.request('/workbench/workflows/ghost')).status, 404);
  assert.equal((await f.request('/workbench/workflows/..%2Fescape')).status, 400);
  await assert.rejects(f.gateway.invoke('workflow_get', { workflowId: 'ghost' }), /not found/);
});

test('promote and rollback are page/relay-only and the formal pointer round-trips', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await httpFixture(t, root);
  const first = await readWorkflow([root], 'demo');

  // (a) A plain bearer token may not promote: it is not a person on the page.
  const denied = await f.request('/workbench/workflows/demo/versions/promote', post({ evidence: 'bearer attempt' }));
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { error: string }).error, 'page_action_required');
  // An agent channel inside the gateway may not promote either (the store refuses a non-person actor).
  const store = WorkflowVersionStore.forStateDirectory((f.gateway as unknown as { config: { stateDirectory: string } }).config.stateDirectory);
  const source = await readWorkflowSource([root], 'demo', store);
  await assert.rejects(store.promoteFormal(source, { decidedBy: { kind: 'coach', id: 'coach-1' } }),
    (error: unknown) => error instanceof WorkflowError && error.status === 403);

  // A trial snapshot of the current bytes is idempotent: the same digest is recorded exactly once.
  const trial = await store.recordTrial(source, { kind: 'coach', id: 'coach-1' });
  assert.equal(trial.recorded, true);
  assert.equal(trial.lifecycle.versions.filter(item => item.lifecycle === 'trial').length, 1);
  assert.equal((await store.recordTrial(source, { kind: 'coach', id: 'coach-1' })).recorded, false);

  // (b) The relayed page promotes the current bytes to formal.
  const promoted = await f.request('/workbench/workflows/demo/versions/promote', { ...post({ evidence: 'first release' }), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': RELAY } });
  assert.equal(promoted.status, 200);
  const promotedBody = await promoted.json() as { workflow: { lifecycle: { currentLifecycle: string; formalDigest: string | null; versions: { lifecycle: string; digest: string; createdBy: { kind: string } }[] } } };
  assert.equal(promotedBody.workflow.lifecycle.currentLifecycle, 'formal');
  assert.equal(promotedBody.workflow.lifecycle.formalDigest, first.digest);
  assert.equal(promotedBody.workflow.lifecycle.versions.filter(item => item.lifecycle === 'formal').length, 1);
  assert.equal(promotedBody.workflow.lifecycle.versions.find(item => item.lifecycle === 'formal')?.lifecycle, 'formal');
  assert.equal(promotedBody.workflow.lifecycle.versions.find(item => item.lifecycle === 'formal')?.createdBy.kind, 'person');
  const firstFormal = (await store.read('demo')).versions.find(item => item.digest === first.digest && item.lifecycle === 'formal');
  assert.equal(firstFormal?.reproduceEvidence, 'first release');
  assert.equal(firstFormal?.reproduceEvidenceDigest, workflowDigest(`${source.content}\u0000first release`));

  // (c) Editing the file produces a new digest; the current bytes read as trial until promoted again.
  const second = workflowBody('demo');
  second.version = '1.1.0';
  second.steps[0]!.title = 'Draft v2';
  await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(second, null, 2));
  const secondRecord = await readWorkflow([root], 'demo', store);
  assert.notEqual(secondRecord.digest, first.digest);
  assert.equal(secondRecord.lifecycle.currentLifecycle, 'trial');
  const secondPromote = await f.request('/workbench/workflows/demo/versions/promote', { ...post({ evidence: 'second release' }), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': RELAY } });
  assert.equal(secondPromote.status, 200);
  const secondBody = await secondPromote.json() as { workflow: { lifecycle: { formalDigest: string | null; versions: { lifecycle: string }[] } } };
  assert.equal(secondBody.workflow.lifecycle.formalDigest, secondRecord.digest);
  assert.equal(secondBody.workflow.lifecycle.versions.filter(item => item.lifecycle === 'formal').length, 2);

  // (d) Rollback moves the formal pointer back to the first stored snapshot; the file is untouched.
  const bearerRollback = await f.request('/workbench/workflows/demo/versions/rollback', post({ targetDigest: first.digest, reason: 'regression' }));
  assert.equal(bearerRollback.status, 403);
  const rolledBack = await f.request('/workbench/workflows/demo/versions/rollback', { ...post({ targetDigest: first.digest, reason: 'regression' }), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': RELAY } });
  assert.equal(rolledBack.status, 200);
  const rolledBody = await rolledBack.json() as { workflow: { digest: string; lifecycle: { formalDigest: string | null; versions: { digest: string; lifecycle: string }[] } } };
  assert.equal(rolledBody.workflow.lifecycle.formalDigest, first.digest);
  assert.equal(rolledBody.workflow.digest, secondRecord.digest, 'rollback only moves the pointer; disk bytes are untouched');
  assert.deepEqual(rolledBody.workflow.lifecycle.versions.filter(item => item.lifecycle === 'formal').map(item => item.digest), [first.digest, secondRecord.digest]);

  // (e) A rollback target that was never a stored formal snapshot is refused.
  const unknownTarget = await f.request('/workbench/workflows/demo/versions/rollback', { ...post({ targetDigest: 'f'.repeat(64), reason: 'nope' }), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': RELAY } });
  assert.equal(unknownTarget.status, 404);

  // (f) The persisted store is the durable record: a second store on the same file sees the same history.
  const reopened = WorkflowVersionStore.forStateDirectory((f.gateway as unknown as { config: { stateDirectory: string } }).config.stateDirectory);
  const lifecycle = await reopened.read('demo');
  assert.equal(lifecycle.formalDigest, first.digest);
  assert.deepEqual(lifecycle.versions.filter(item => item.lifecycle === 'formal').map(item => item.digest), [first.digest, secondRecord.digest]);
});

test('a tampered version snapshot is refused instead of being rolled back onto', async t => {
  const root = await projectWithWorkflows(['demo']);
  const state = await mkdtemp(join(tmpdir(), 'workflow-store-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const store = WorkflowVersionStore.forStateDirectory(state);
  const source = await readWorkflowSource([root], 'demo', store);
  await store.recordTrial(source, { kind: 'coach', id: 'coach-1' });
  const formal = await store.promoteFormal(source, { decidedBy: { kind: 'person', id: 'local-owner', via: 'page' }, evidence: 'tamper fixture' });
  assert.equal(formal.formalDigest, source.record.digest);

  // Tamper with the stored snapshot content while leaving its recorded digest untouched.
  const storeFile = join(state, 'workflow-versions.json');
  const parsed = JSON.parse(await readFile(storeFile, 'utf8')) as { workflows: Record<string, { versions: { content: string }[] }> };
  const versions = parsed.workflows.demo!.versions;
  versions[0]!.content = versions[0]!.content.replace('Workflow demo', 'Workflow TAMPERED');
  await writeFile(storeFile, JSON.stringify(parsed, null, 2));

  // The corrupted store is refused outright, so a rollback can never point the formal pointer at
  // content whose bytes no longer match the digest that anchors it.
  const reopened = WorkflowVersionStore.forStateDirectory(state);
  await assert.rejects(
    reopened.rollbackFormal('demo', { targetDigest: source.record.digest, decidedBy: { kind: 'person', id: 'local-owner', via: 'page' }, reason: 'tamper test' }),
    (error: unknown) => error instanceof WorkflowError && error.status === 409
      && /does not match its digest/.test(error.message)
      && error.message.includes(join('workflow-versions.json'))
      && /repair or restore the version store file before retrying/.test(error.message),
  );
  await assert.rejects(reopened.read('demo'), /workflow-versions\.json/);
});

test('automatic promotion requires a blocking gate on every automatic step itself', async t => {
  const root = await projectWithWorkflows(['demo']);
  const state = await mkdtemp(join(tmpdir(), 'workflow-auto-gates-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const store = WorkflowVersionStore.forStateDirectory(state);
  const sourceWithGates = async (gates: Record<string, unknown>) => {
    const body = workflowBody('demo');
    body.steps[0] = { id: 'draft', title: 'Draft', gates } as typeof body.steps[number];
    await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(body, null, 2));
    return readWorkflowSource([root], 'demo', store);
  };
  const decide = { decidedBy: { kind: 'person' as const, id: 'local-owner', via: 'page' } };

  // Workflow-level checker/evaluator sessions and the legacy mixed shape are not substitutes for a
  // gate owned by the automatic step. Blank checks/refs and observe-only rubrics are not blocking.
  for (const gates of [
    { humanGate: false },
    { script: { checks: ['   '] }, humanGate: false },
    { checklist: { checklistRefs: ['   '] }, humanGate: false },
    { rubric: { dimensions: ['quality'], enforcement: 'observe' }, humanGate: false },
  ]) {
    const source = await sourceWithGates(gates);
    await assert.rejects(store.promoteFormal(source, { ...decide, evidence: 'clean run' }),
      (error: unknown) => error instanceof WorkflowError && error.status === 400 && error.message.includes('"draft"'));
  }

  // Each supported own gate is sufficient, but none removes the independent evidence requirement.
  for (const gates of [
    { script: { checks: ['  lint  '] }, humanGate: false },
    { checklist: { checklistRefs: ['  checklist-item  '] }, humanGate: false },
    { rubric: { dimensions: ['quality'], enforcement: 'block' }, humanGate: false },
  ]) {
    const source = await sourceWithGates(gates);
    await assert.rejects(store.promoteFormal(source, decide), /复现证据/);
    const lifecycle = await store.promoteFormal(source, { ...decide, reproduceEvidence: '  clean run  ' });
    const formal = lifecycle.versions.find(item => item.digest === source.record.digest && item.lifecycle === 'formal');
    assert.equal(formal?.reproduceEvidence, 'clean run');
    assert.equal(formal?.reproduceEvidenceDigest, workflowDigest(`${source.content}\u0000clean run`));
  }
});

test('promotion evidence is current-byte scoped and every new formal snapshot stores its digest', async t => {
  const root = await projectWithWorkflows(['demo']);
  const state = await mkdtemp(join(tmpdir(), 'workflow-evidence-scope-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const store = WorkflowVersionStore.forStateDirectory(state);
  const decide = { decidedBy: { kind: 'person' as const, id: 'local-owner', via: 'page' } };
  const first = await readWorkflowSource([root], 'demo', store);
  await store.promoteFormal(first, { ...decide, reproduceEvidence: 'same-digest reproduction' });

  // Re-promoting exactly the evidenced bytes may reuse that evidence without creating another snapshot.
  const repeated = await store.promoteFormal(first, decide);
  assert.equal(repeated.versions.filter(item => item.lifecycle === 'formal').length, 1);

  // Evidence from different bytes cannot authorise a new digest, even in the same workflow history.
  const secondBody = workflowBody('demo');
  secondBody.steps[0]!.title = 'Changed bytes';
  await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(secondBody, null, 2));
  const second = await readWorkflowSource([root], 'demo', store);
  assert.notEqual(second.record.digest, first.record.digest);
  await assert.rejects(store.promoteFormal(second, decide), /复现证据/);

  // Current-round evidence is sufficient, is trimmed, and falls back from blank reproduction evidence.
  const promoted = await store.promoteFormal(second, { ...decide, evidence: '  second release  ', reproduceEvidence: '   ' });
  const formal = promoted.versions.find(item => item.digest === second.record.digest && item.lifecycle === 'formal');
  assert.equal(formal?.evidence, '  second release  ');
  assert.equal(formal?.reproduceEvidence, 'second release');
  assert.equal(formal?.reproduceEvidenceDigest, workflowDigest(`${second.content}\u0000second release`));

  // A workflow with no automatic steps may be promoted without evidence, but still gets explicit
  // empty reproduction fields so a later deletion is detectable by snapshot integrity validation.
  const humanBody = workflowBody('demo');
  humanBody.steps = [{ id: 'accept', title: 'Accept', gates: { humanGate: true } }] as typeof humanBody.steps;
  await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(humanBody, null, 2));
  const human = await readWorkflowSource([root], 'demo', store);
  const humanLifecycle = await store.promoteFormal(human, decide);
  const humanFormal = humanLifecycle.versions.find(item => item.digest === human.record.digest && item.lifecycle === 'formal');
  assert.equal(humanFormal?.reproduceEvidence, '');
  assert.equal(humanFormal?.reproduceEvidenceDigest, workflowDigest(`${human.content}\u0000`));
});

test('snapshot integrity binds reproduction evidence and remains compatible with old empty snapshots', async t => {
  const root = await projectWithWorkflows(['demo']);
  const state = await mkdtemp(join(tmpdir(), 'workflow-evidence-integrity-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const store = WorkflowVersionStore.forStateDirectory(state);
  const source = await readWorkflowSource([root], 'demo', store);
  await store.recordTrial(source, { kind: 'coach', id: 'coach-1' });
  await store.promoteFormal(source, { decidedBy: { kind: 'person', id: 'local-owner', via: 'page' }, evidence: 'integrity fixture' });
  const storeFile = join(state, 'workflow-versions.json');
  const parsed = JSON.parse(await readFile(storeFile, 'utf8')) as {
    workflows: Record<string, { versions: { lifecycle: string; reproduceEvidence?: string; reproduceEvidenceVersion?: 1; reproduceEvidenceDigest?: string }[] }>;
  };
  const formal = parsed.workflows.demo!.versions.find(item => item.lifecycle === 'formal')!;
  const originalEvidence = formal.reproduceEvidence;
  const originalDigest = formal.reproduceEvidenceDigest;
  const reopened = () => WorkflowVersionStore.forStateDirectory(state);
  const write = () => writeFile(storeFile, JSON.stringify(parsed, null, 2));

  formal.reproduceEvidence = 'changed without updating digest';
  await write();
  await assert.rejects(reopened().read('demo'), (error: unknown) => error instanceof WorkflowError
    && error.status === 409 && /reproduction evidence does not match its digest/.test(error.message));

  formal.reproduceEvidence = originalEvidence;
  delete formal.reproduceEvidence;
  await write();
  await assert.rejects(reopened().read('demo'), /reproduction evidence does not match its digest/);

  formal.reproduceEvidence = originalEvidence;
  delete formal.reproduceEvidenceDigest;
  await write();
  await assert.rejects(reopened().read('demo'), /reproduction evidence does not match its digest/);

  // The snapshot version marker prevents deleting both fields from masquerading as an old snapshot.
  formal.reproduceEvidence = originalEvidence;
  formal.reproduceEvidenceDigest = originalDigest;
  delete formal.reproduceEvidence;
  delete formal.reproduceEvidenceDigest;
  await write();
  await assert.rejects(reopened().read('demo'), /reproduction evidence does not match its digest/);

  // Truly pre-field snapshots have no marker either, are interpreted as empty reproduction evidence,
  // and remain readable.
  for (const version of parsed.workflows.demo!.versions) {
    delete version.reproduceEvidence;
    delete version.reproduceEvidenceDigest;
    delete version.reproduceEvidenceVersion;
  }
  await write();
  assert.equal((await reopened().read('demo')).versions.length, 2);

  // Explicit empty evidence is also valid when its digest covers the empty string.
  formal.reproduceEvidence = '';
  formal.reproduceEvidenceDigest = workflowDigest(`${source.content}\u0000`);
  await write();
  assert.equal((await reopened().read('demo')).versions.find(item => item.lifecycle === 'formal')?.reproduceEvidence, '');
});

test('discoverWorkflowRoots deduplicates the ancestors that hold .1agents/workflows', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested = join(root, 'packages', 'demo');
  await mkdir(nested, { recursive: true });
  const roots = discoverWorkflowRoots([nested, root]);
  assert.deepEqual(roots, [await realpath(root)]);
});

// ---------------------------------------------------------------------------------------------
// 7. The workbench page's own route chain: cookie session, list/detail reads, person-only writes.
// ---------------------------------------------------------------------------------------------

test('the workbench page reads workflows and promotes/rolls back through its own cookie session', async t => {
  const root = await projectWithWorkflows(['demo']);
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await httpFixture(t, root);
  const first = await readWorkflow([root], 'demo');
  const api = `${f.base}/workbench/ui/api`;
  const pageFetch = (path: string, init: RequestInit = {}, cookie?: string) => fetch(`${api}${path}`, {
    ...init,
    headers: {
      Origin: f.base,
      'Sec-Fetch-Site': 'same-origin',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  });
  const pagePost = (body: unknown, cookie?: string): RequestInit => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });

  // Before login the page API answers 401, and an agent-shaped caller never reaches it at all.
  const anonymous = await pageFetch('/workflows');
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json() as { error: string }).error, 'login_required');
  const agent = await fetch(`${api}/workflows`, { headers: { 'x-oneagents-origin': 'cli' } });
  assert.equal(agent.status, 403);
  assert.equal((await agent.json() as { error: string }).error, 'browser_action_required');

  // The page logs in with the workbench token and keeps its own HTTP-only cookie.
  const login = await pageFetch('/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  assert.match(cookie, /^acp_workbench=.+/);

  // Reads are the same projection the RPC returns.
  const listed = await pageFetch('/workflows', {}, cookie);
  assert.equal(listed.status, 200);
  // The page reads the same multi-root answer the RPC does: the fixture workflow is there with the
  // digest `readWorkflow` computed, and no file failed to parse.
  const listBody = await listed.json() as { workflows: { workflowId: string; digest: string; summary: { totalSteps: number } }[]; errors: unknown[] };
  const demoRow = listBody.workflows.find(item => item.workflowId === 'demo');
  assert.ok(demoRow, 'the fixture workflow is listed');
  assert.equal(demoRow!.digest, first.digest);
  assert.equal(demoRow!.summary.totalSteps, 3);
  assert.deepEqual(listBody.errors, []);

  const gotResponse = await pageFetch('/workflows/demo', {}, cookie);
  assert.equal(gotResponse.status, 200);
  const got = await gotResponse.json() as { workflow: { digest: string; lifecycle: { currentLifecycle: string } }; relatedJobs: unknown[] };
  assert.equal(got.workflow.digest, first.digest);
  assert.equal(got.workflow.lifecycle.currentLifecycle, 'trial');
  assert.deepEqual(got.relatedJobs, []);
  assert.equal((await pageFetch('/workflows/ghost', {}, cookie)).status, 404);

  // Promote: the gateway records the page as the person (`via: 'page'`), not as a relayed request.
  const promoted = await pageFetch('/workflows/demo/versions/promote', pagePost({ evidence: 'page release' }, cookie));
  assert.equal(promoted.status, 200);
  const promotedBody = await promoted.json() as {
    workflow: { digest: string; lifecycle: { currentLifecycle: string; formalDigest: string | null; versions: { lifecycle: string; createdBy: { kind: string; via?: string }; evidence?: string; reproduceEvidence?: string; reproduceEvidenceDigest?: string }[] } };
  };
  assert.equal(promotedBody.workflow.lifecycle.currentLifecycle, 'formal');
  assert.equal(promotedBody.workflow.lifecycle.formalDigest, first.digest);
  const formalEntry = promotedBody.workflow.lifecycle.versions.find(item => item.lifecycle === 'formal');
  assert.equal(formalEntry?.createdBy.kind, 'person');
  assert.equal(formalEntry?.createdBy.via, 'page');
  assert.equal(formalEntry?.evidence, 'page release');
  assert.equal(formalEntry?.reproduceEvidence, 'page release');

  // A changed file becomes a new trial; promoting it again keeps both formal snapshots.
  const second = workflowBody('demo');
  second.version = '1.1.0';
  second.steps[0]!.title = 'Draft v2';
  await writeFile(join(root, '.1agents', 'workflows', 'demo.json'), JSON.stringify(second, null, 2));
  const secondDigest = (await readWorkflow([root], 'demo')).digest;
  const secondPromote = await pageFetch('/workflows/demo/versions/promote', pagePost({ evidence: 'page second release' }, cookie));
  assert.equal(secondPromote.status, 200);

  // Rollback through the page moves the pointer back; the disk bytes are untouched.
  const rolled = await pageFetch('/workflows/demo/versions/rollback', pagePost({ targetDigest: first.digest, reason: 'page regression' }, cookie));
  assert.equal(rolled.status, 200);
  const rolledBody = await rolled.json() as { workflow: { digest: string; lifecycle: { formalDigest: string | null; versions: { digest: string; lifecycle: string }[] } } };
  assert.equal(rolledBody.workflow.lifecycle.formalDigest, first.digest);
  assert.equal(rolledBody.workflow.digest, secondDigest, 'rollback only moves the formal pointer');
  assert.deepEqual(rolledBody.workflow.lifecycle.versions.filter(item => item.lifecycle === 'formal').map(item => item.digest), [first.digest, secondDigest]);

  // Version decisions without a page session are refused: no cookie, a cross-site Origin, and the bearer API.
  const noCookie = await pageFetch('/workflows/demo/versions/promote', pagePost({}));
  assert.equal(noCookie.status, 401);
  const crossSite = await pageFetch('/workflows/demo/versions/promote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie },
    body: JSON.stringify({}),
  });
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json() as { error: string }).error, 'browser_action_required');
  const bearerPromote = await f.request('/workbench/workflows/demo/versions/promote', post({ evidence: 'bearer' }));
  assert.equal(bearerPromote.status, 403);
  assert.equal((await bearerPromote.json() as { error: string }).error, 'page_action_required');
  const bearerRollback = await f.request('/workbench/workflows/demo/versions/rollback', post({ targetDigest: first.digest, reason: 'bearer' }));
  assert.equal(bearerRollback.status, 403);
});
