import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertDistinctSessionEnvironmentCwds,
  AutoWorkspaceProvisioner,
  createWorkspaceProvisioner,
  listEnvironmentManifests,
  MagpieWorkspaceProvisioner,
  NoopWorkspaceProvisioner,
  readEnvironmentManifest,
  WorkspaceProvisionError,
} from '../src/execution/workspace-provisioner.js';
import { JobLedger } from '../src/execution/ledger.js';
import { advanceStepJob, prepareStepWorkflow, type StepRoleTurnInput } from '../src/execution/step-driver.js';
import { loadRoleProfile, roleSkillProfileSchema } from '../src/roles/index.js';

async function setupProjectFixture(t: test.TestContext): Promise<{
  root: string;
  workerCwd: string;
  reviewerCwd: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), '1acp-magpie-env-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const envDir = join(root, '.1agents', 'environments');
  const workerCwd = join(root, 'wt-worker');
  const reviewerCwd = join(root, 'wt-reviewer');
  await mkdir(envDir, { recursive: true });
  await mkdir(workerCwd, { recursive: true });
  await mkdir(reviewerCwd, { recursive: true });
  await writeFile(join(envDir, 'pr-worker.magpie.json'), JSON.stringify({
    kind: 'magpie-project',
    version: 1,
    need: { skills: ['pr-three-green-delivery'] },
  }, null, 2));
  await writeFile(join(envDir, 'pr-reviewer.magpie.json'), JSON.stringify({
    kind: 'magpie-project',
    version: 1,
    need: { skills: ['cr-audit'] },
  }, null, 2));
  return { root, workerCwd, reviewerCwd };
}

test('readEnvironmentManifest and listEnvironmentManifests validate schema, digest and security boundaries', async t => {
  const { root } = await setupProjectFixture(t);

  const list = await listEnvironmentManifests(root);
  assert.deepEqual(list.map(item => item.environmentId), ['pr-reviewer', 'pr-worker']);
  assert.match(list[0]!.manifestDigest, /^[a-f0-9]{64}$/);

  const worker = await readEnvironmentManifest(root, 'pr-worker');
  assert.equal(worker.relativePath, '.1agents/environments/pr-worker.magpie.json');
  assert.equal(worker.manifest.kind, 'magpie-project');
  assert.equal(worker.manifest.version, 1);

  await assert.rejects(
    readEnvironmentManifest(root, '../escape'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_ENVIRONMENT_ID',
  );
  await assert.rejects(
    readEnvironmentManifest(root, 'missing-env'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'MANIFEST_UNAVAILABLE',
  );

  // Symlinked manifest must be refused.
  const outside = join(root, 'outside.json');
  await writeFile(outside, JSON.stringify({ kind: 'magpie-project', version: 1, need: {} }));
  await symlink(outside, join(root, '.1agents', 'environments', 'linked.magpie.json'));
  await assert.rejects(
    readEnvironmentManifest(root, 'linked'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_MANIFEST',
  );

  // Wrong kind must be refused.
  await writeFile(join(root, '.1agents', 'environments', 'bad.magpie.json'), JSON.stringify({ kind: 'other', version: 1, need: {} }));
  await assert.rejects(
    readEnvironmentManifest(root, 'bad'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_MANIFEST',
  );

  // Manifests declaring instr / instrAgents must be refused so Magpie never mutates tracked AGENTS.md / CLAUDE.md.
  await writeFile(join(root, '.1agents', 'environments', 'with-instr.magpie.json'), JSON.stringify({
    kind: 'magpie-project',
    version: 1,
    instr: 'do not mutate AGENTS.md',
    need: {},
  }));
  await assert.rejects(
    readEnvironmentManifest(root, 'with-instr'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_MANIFEST' && /AGENTS\.md/.test(error.message),
  );
  await writeFile(join(root, '.1agents', 'environments', 'with-instr-agents.magpie.json'), JSON.stringify({
    kind: 'magpie-project',
    version: 1,
    instrAgents: ['claude', 'codex'],
    need: {},
  }));
  await assert.rejects(
    readEnvironmentManifest(root, 'with-instr-agents'),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_MANIFEST' && /instrAgents/.test(error.message),
  );
});

test('assertDistinctSessionEnvironmentCwds rejects different environments sharing one cwd', async t => {
  const { workerCwd, reviewerCwd } = await setupProjectFixture(t);

  // Same environment on same cwd is fine.
  await assertDistinctSessionEnvironmentCwds([
    { role: 'executor', environmentId: 'pr-worker', cwd: workerCwd },
    { role: 'checker', environmentId: 'pr-worker', cwd: workerCwd },
  ]);

  // Different environments on distinct cwds are fine.
  await assertDistinctSessionEnvironmentCwds([
    { role: 'executor', environmentId: 'pr-worker', cwd: workerCwd },
    { role: 'checker', environmentId: 'pr-reviewer', cwd: reviewerCwd },
  ]);

  // Different environments on the same cwd must fail closed.
  await assert.rejects(
    assertDistinctSessionEnvironmentCwds([
      { role: 'executor', environmentId: 'pr-worker', cwd: workerCwd },
      { role: 'checker', environmentId: 'pr-reviewer', cwd: workerCwd },
    ]),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'SESSION_ENV_CONFLICT',
  );
});

test('MagpieWorkspaceProvisioner invokes magpie library project apply/rm and handles failures', async t => {
  const { root, workerCwd } = await setupProjectFixture(t);
  const calls: Array<{ file: string; args: string[] }> = [];
  const provisioner = new MagpieWorkspaceProvisioner({
    magpieBin: '/usr/local/bin/magpie-stub',
    now: () => '2026-12-06T01:00:00.000Z',
    exec: async (file, args) => {
      calls.push({ file, args });
      return { stdout: 'ok\n', stderr: '' };
    },
  });

  // requireGitAnchor rejects a bare directory without .git
  await assert.rejects(
    provisioner.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker', requireGitAnchor: true }),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'INVALID_WORKSPACE',
  );
  assert.equal(calls.length, 0);

  await writeFile(join(workerCwd, '.git'), 'gitdir: /tmp/fake\n');
  const receipt = await provisioner.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker', requireGitAnchor: true });
  assert.equal(receipt.environmentId, 'pr-worker');
  assert.equal(receipt.provider, 'magpie');
  assert.equal(receipt.cwd, workerCwd);
  assert.equal(receipt.appliedAt, '2026-12-06T01:00:00.000Z');
  assert.match(receipt.manifestDigest, /^[a-f0-9]{64}$/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.args, ['library', 'project', 'apply', join(root, '.1agents/environments/pr-worker.magpie.json'), workerCwd]);

  await provisioner.cleanup({ cwd: workerCwd, keepFiles: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]!.args, ['library', 'project', 'rm', workerCwd, '--keep-files']);

  // Missing magpie binary reports MAGPIE_UNAVAILABLE
  const missingBin = new MagpieWorkspaceProvisioner({
    magpieBin: 'magpie',
    exec: async () => {
      const err = new Error('spawn magpie ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
  });
  await assert.rejects(
    missingBin.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker' }),
    (error: unknown) => error instanceof WorkspaceProvisionError && error.code === 'MAGPIE_UNAVAILABLE',
  );
});

test('StepDriver provisions per-session Magpie environments, prepends entryCommand, and records digest in ledger', async t => {
  const { root, workerCwd, reviewerCwd } = await setupProjectFixture(t);
  const ledger = new JobLedger(undefined, () => {});
  const origin = 'origin-session-env';
  const preparedWorkflow = prepareStepWorkflow({
    projectRoot: root,
    cwd: workerCwd,
    sessionCwds: { executor: workerCwd, checker: reviewerCwd },
    basePrompt: '实现功能并自测',
    stepWorkflow: {
      schemaVersion: 2,
      id: 'env-demo',
      sessions: {
        executor: { roleId: 'pr-delivery', environment: 'pr-worker', entryCommand: '/pr-three-green' },
        checker: { roleId: 'pr-delivery', environment: 'pr-reviewer', entryCommand: '/cr-audit', blind: true },
      },
      steps: [{
        id: 'step-1',
        title: '实现并评审',
        submitMode: 'turn_end',
        gates: {
          checklist: { checklistRefs: ['C1'], maxRevisions: 1 },
          humanGate: false,
        },
      }],
    },
  });

  const { job } = ledger.prepare({
    originSessionId: origin,
    targetId: 'target-env',
    targetSnapshot: { targetId: 'target-env', kind: 'agent_host', title: 'Env Host', cwd: workerCwd },
    prompt: preparedWorkflow.step1Prompt,
    stepWorkflow: preparedWorkflow.workflow,
    stepRuntime: preparedWorkflow.runtime,
    stepDefinitions: preparedWorkflow.definitions,
    sessions: preparedWorkflow.sessions,
  });

  const provisioned: Array<{ cwd: string; manifest: string }> = [];
  const provisioner = new MagpieWorkspaceProvisioner({
    magpieBin: 'magpie',
    exec: async (_file, args) => {
      provisioned.push({ manifest: args[3]!, cwd: args[4]! });
      return { stdout: 'ok', stderr: '' };
    },
  });

  const turnInputs: StepRoleTurnInput[] = [];
  await advanceStepJob(ledger, {
    projectRoot: root,
    provisioner,
    runRoleTurn: async input => {
      turnInputs.push(input);
      if (input.role === 'executor') {
        return { status: 'completed', sessionId: 'sess-exec-1', outputText: 'done' };
      }
      return { status: 'completed', sessionId: 'sess-check-1', outputText: 'VERDICT: PASS' };
    },
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
  }, origin, job.jobId);

  // Executor and checker each got provisioned on their own cwd with their own manifest.
  assert.equal(provisioned.length, 2);
  assert.equal(provisioned[0]!.cwd, workerCwd);
  assert.ok(provisioned[0]!.manifest.endsWith('pr-worker.magpie.json'));
  assert.equal(provisioned[1]!.cwd, reviewerCwd);
  assert.ok(provisioned[1]!.manifest.endsWith('pr-reviewer.magpie.json'));

  // Entry slash commands were prepended on each session's initial turn.
  assert.equal(turnInputs.length, 2);
  assert.ok(turnInputs[0]!.prompt.startsWith('/pr-three-green\n\n'));
  assert.equal(turnInputs[0]!.cwd, workerCwd);
  assert.equal(turnInputs[0]!.environment, 'pr-worker');
  assert.ok(turnInputs[1]!.prompt.startsWith('/cr-audit\n\n'));
  assert.equal(turnInputs[1]!.cwd, reviewerCwd);
  assert.equal(turnInputs[1]!.environment, 'pr-reviewer');

  // Ledger recorded environment receipts + digests on companion sessions and events.
  const finalJob = ledger.get(origin, job.jobId);
  assert.equal(finalJob.sessions?.executor?.environment?.environmentId, 'pr-worker');
  assert.match(finalJob.sessions?.executor?.environment?.manifestDigest ?? '', /^[a-f0-9]{64}$/);
  assert.equal(finalJob.sessions?.checker?.environment?.environmentId, 'pr-reviewer');
  assert.match(finalJob.sessions?.checker?.environment?.manifestDigest ?? '', /^[a-f0-9]{64}$/);
  const envEvents = ledger.snapshot().events.filter(e => e.jobId === job.jobId && e.type === 'session.updated' && e.data?.environmentId);
  assert.deepEqual([...new Set(envEvents.map(e => e.data?.environmentId))].sort(), ['pr-reviewer', 'pr-worker']);
});

test('roleSkillProfileSchema allows skill-less profiles with environment and rejects unknown keys', async t => {
  const dir = await mkdtemp(join(tmpdir(), '1acp-role-profile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'ROLE.md'), '# Pure Contract Role\n');
  await writeFile(join(dir, 'profile.json'), JSON.stringify({
    id: 'pure-role',
    version: '1.0.0',
    instructionsPath: 'ROLE.md',
    environment: 'pr-worker',
    entryCommand: '/pr-three-green',
  }));

  const loaded = await loadRoleProfile({ profilePath: join(dir, 'profile.json') });
  assert.equal(loaded.roleId, 'pure-role');
  assert.equal(loaded.environment, 'pr-worker');
  assert.equal(loaded.entryCommand, '/pr-three-green');
  assert.match(loaded.instructions, /Pure Contract Role/);

  assert.equal(roleSkillProfileSchema.safeParse({ id: 'x', version: '1.0.0', roleId: 'x' }).success, false);
  assert.equal(roleSkillProfileSchema.safeParse({ id: 'x', version: '1.0.0', lifecycle: 'trial' }).success, false);
});

test('NoopWorkspaceProvisioner and AutoWorkspaceProvisioner degrade cleanly when Magpie is unavailable', async t => {
  const { root, workerCwd } = await setupProjectFixture(t);

  const noop = new NoopWorkspaceProvisioner({ now: () => '2026-12-06T06:00:00.000Z' });
  const noopReceipt = await noop.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker' });
  assert.equal(noopReceipt.provider, 'noop');
  assert.equal(noopReceipt.degradedReason, undefined);
  assert.match(noopReceipt.manifestDigest, /^[a-f0-9]{64}$/);
  await noop.cleanup({ cwd: workerCwd });

  // Auto mode degrades to noop when Magpie CLI is missing (ENOENT) while preserving manifest digest.
  const auto = new AutoWorkspaceProvisioner({
    magpieBin: 'magpie',
    now: () => '2026-12-06T06:01:00.000Z',
    exec: async () => {
      const err = new Error('spawn magpie ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
  });
  const degraded = await auto.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker' });
  assert.equal(degraded.provider, 'noop');
  assert.equal(degraded.degradedReason, 'magpie_unavailable');
  assert.equal(degraded.manifestDigest, noopReceipt.manifestDigest);
  await auto.cleanup({ cwd: workerCwd });

  // Factory respects explicit noop mode.
  const viaFactory = createWorkspaceProvisioner({ mode: 'noop' });
  const r = await viaFactory.prepare({ projectRoot: root, cwd: workerCwd, environmentId: 'pr-worker' });
  assert.equal(r.provider, 'noop');
});

test('StepDriver tracks per-step model telemetry and model switches in companion sessions and ledger events', async t => {
  const { root, workerCwd } = await setupProjectFixture(t);
  const ledger = new JobLedger(undefined, () => {});
  const origin = 'origin-model-telemetry';
  const plan = prepareStepWorkflow({
    projectRoot: root,
    cwd: workerCwd,
    basePrompt: '两步验证模型切换埋点',
    stepWorkflow: {
      schemaVersion: 2,
      id: 'model-switch-demo',
      sessions: {
        executor: { roleId: 'pr-delivery', provider: 'anthropic', model: 'claude-sonnet', environment: 'pr-worker' },
      },
      steps: [
        { id: 'step-1', title: '第一步', submitMode: 'turn_end', gates: { humanGate: false } },
        { id: 'step-2', title: '第二步', dependsOn: ['step-1'], submitMode: 'turn_end', gates: { humanGate: false } },
      ],
    },
  });
  const { job } = ledger.prepare({
    originSessionId: origin,
    targetId: 'target-model',
    targetSnapshot: { targetId: 'target-model', kind: 'agent_host', title: 'Model Host', cwd: workerCwd },
    prompt: plan.step1Prompt,
    stepWorkflow: plan.workflow,
    stepRuntime: plan.runtime,
    stepDefinitions: plan.definitions,
    sessions: plan.sessions,
  });

  const seenModels: Array<{ stepId: string; provider?: string; model?: string }> = [];
  await advanceStepJob(ledger, {
    projectRoot: root,
    provisioner: new NoopWorkspaceProvisioner(),
    runRoleTurn: async input => {
      seenModels.push({ stepId: input.stepId, provider: input.provider, model: input.model });
      if (input.stepId === 'step-1') {
        return { status: 'completed', sessionId: 'sess-m1', provider: 'anthropic', model: 'claude-sonnet', outputText: 's1 ok' };
      }
      // Step 2 switches model at runtime (e.g. via router/fallback)
      return { status: 'completed', sessionId: 'sess-m1', provider: 'deepseek', model: 'deepseek-v4.1', outputText: 's2 ok' };
    },
    runScriptGate: async () => ({ passed: true, artifacts: [] }),
  }, origin, job.jobId);

  assert.equal(seenModels.length, 2);
  assert.equal(seenModels[0]!.model, 'claude-sonnet');

  const finalJob = ledger.get(origin, job.jobId);
  const exec = finalJob.sessions?.executor;
  assert.equal(exec?.environment?.provider, 'noop');
  assert.equal(exec?.provider, 'deepseek');
  assert.equal(exec?.model, 'deepseek-v4.1');
  assert.equal(exec?.modelHistory?.length, 2);
  assert.equal(exec?.modelHistory?.[0]?.stepId, 'step-1');
  assert.equal(exec?.modelHistory?.[0]?.model, 'claude-sonnet');
  assert.equal(exec?.modelHistory?.[0]?.switchedFrom, undefined);
  assert.equal(exec?.modelHistory?.[1]?.stepId, 'step-2');
  assert.equal(exec?.modelHistory?.[1]?.model, 'deepseek-v4.1');
  assert.deepEqual(exec?.modelHistory?.[1]?.switchedFrom, { provider: 'anthropic', model: 'claude-sonnet' });

  const switchEvents = ledger.snapshot().events.filter(e => e.jobId === job.jobId && e.type === 'session.updated' && e.data?.modelSwitchedFrom);
  assert.equal(switchEvents.length, 1);
  assert.equal(switchEvents[0]!.data?.model, 'deepseek-v4.1');
});
