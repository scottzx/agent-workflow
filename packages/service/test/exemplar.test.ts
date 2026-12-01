import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  EXEMPLAR_METHODS,
  ExemplarError,
  ExemplarStore,
  type JobLookupContext,
} from '../src/execution/exemplar.js';
import type { LedgerJobView } from '../src/execution/ledger.js';
import { agentsLocalGeneratedHeader, projectRoleToWorktree } from '../src/roles/worktree-projection.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function cleanupDir(dir: string): Promise<void> {
  // Make any frozen 0o444 files removable inside writable parent dirs, then remove recursively.
  const walk = async (current: string) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await chmod(full, 0o700).catch(() => {});
        await walk(full);
      } else if (entry.isFile()) {
        await chmod(full, 0o600).catch(() => {});
      }
    }
  };
  await walk(dir);
  await rm(dir, { recursive: true, force: true });
}

function fakeJobContext(options: {
  jobId: string;
  originSessionId: string;
  cwd: string;
  jobDirectory: string;
  registeredPaths: string[];
}): JobLookupContext {
  const job: LedgerJobView = {
    sourceId: 'src-1',
    jobId: options.jobId,
    title: 'Mac storage audit dry-run',
    originSessionId: options.originSessionId,
    accessScopeRef: options.originSessionId,
    originKind: 'session',
    originRef: options.originSessionId,
    targetId: 'role:mac-storage-slim',
    roleId: 'mac-storage-slim',
    currentAttemptId: 'att-1',
    executionStatus: 'completed',
    inFlightAttemptIds: [],
    unresolvedAttemptIds: [],
    resultRevision: 'r1',
    jobVersion: 2,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:01:40.000Z',
    provenance: 'native',
    attempts: [{
      attemptId: 'att-1',
      jobId: options.jobId,
      operation: 'submit',
      requestDigest: sha256('req'),
      targetId: 'role:mac-storage-slim',
      provider: 'a2a',
      targetSnapshot: { targetId: 'role:mac-storage-slim', provider: 'a2a', cwd: options.cwd, agentPreset: 'standard', roleId: 'mac-storage-slim' },
      input: { prompt: 'run dry-run audit' },
      backendRunRef: { provider: 'a2a', remote: 'local', taskId: 'task-1', sessionId: 'session-worker-1' },
      submissionStatus: 'accepted',
      executionStatus: 'completed',
      stale: false,
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:01:40.000Z',
      routing: {
        selected: { provider: 'magpie', model: 'group/deepseek-v4.1', deliveryMode: 'artifacts', readOnly: false, family: 'deepseek' },
        fallbacks: [],
        elapsedMs: 120,
      },
      result: {
        attemptId: 'att-1',
        resultSummary: 'dry-run report generated',
        resultRevision: 'r1',
        resultDigest: sha256('result-1'),
        artifactLinks: [],
        resultArtifacts: options.registeredPaths.map(p => ({ path: p, size: 10, sha256: sha256(p) })),
        resultAvailable: true,
        observedAt: '2026-11-30T10:01:40.000Z',
      },
    }],
    children: [],
    result: {
      attemptId: 'att-1',
      resultSummary: 'dry-run report generated',
      resultRevision: 'r1',
      resultDigest: sha256('result-1'),
      artifactLinks: [],
      resultArtifacts: options.registeredPaths.map(p => ({ path: p, size: 10, sha256: sha256(p) })),
      resultAvailable: true,
      observedAt: '2026-11-30T10:01:40.000Z',
    },
    resultHistory: [],
    acceptanceHistory: [],
  };
  return { job, cwd: options.cwd, jobDirectory: options.jobDirectory };
}

test('job capture auto-includes registered artifacts, merges caller paths, strips noise, freezes 0o444, and replays idempotently', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-job-'));
  t.after(() => cleanupDir(root));

  const stateDir = join(root, 'state');
  const jobDir = join(root, 'workspace', '.1agents', 'jobs', 'job-mac-1');
  const extraDir = join(root, 'extra-reports');
  await mkdir(jobDir, { recursive: true });
  await mkdir(extraDir, { recursive: true });

  const regReport = join(jobDir, 'report.md');
  const regNoise = join(jobDir, 'audit_a.sh');
  const extraReport = join(extraDir, 'summary.json');
  const extraNoise = join(extraDir, 'mole-tui.expect');
  const extraOut = join(extraDir, 'out_a.txt');
  const largeBin = join(extraDir, 'snapshot.bin');
  await writeFile(regReport, '# Audit Report\nClean dry-run.\n');
  await writeFile(regNoise, '#!/bin/sh\necho scratch\n');
  await writeFile(extraReport, '{"reclaimableGb":29}\n');
  await writeFile(extraNoise, 'spawn mo slim\n');
  await writeFile(extraOut, 'raw scratch dump\n');
  await writeFile(largeBin, Buffer.from([0x00, 0x01, 0x02, 0x03]));

  const store = new ExemplarStore({
    stateDirectory: stateDir,
    config: { allowedArtifactRoots: [extraDir] },
    now: () => new Date('2026-11-30T14:00:00.000Z'),
  });

  const lookup = (origin: string, jobId: string) => {
    assert.equal(origin, 'session-pm');
    assert.equal(jobId, 'job-mac-1');
    return fakeJobContext({
      jobId,
      originSessionId: origin,
      cwd: join(root, 'workspace'),
      jobDirectory: jobDir,
      registeredPaths: [regReport, regNoise],
    });
  };

  const captured = await store.capture({
    originSessionId: 'session-pm',
    source: { kind: 'job', jobId: 'job-mac-1' },
    artifactPaths: [regReport, extraReport, extraNoise, extraOut, largeBin],
    annotation: {
      whyWorthDistilling: '4.0x token compression with zero write redline violations',
      humanRedlines: ['Default to --dry-run', 'Never fight TUI with expect'],
    },
    businessLine: 'ops-mac-storage',
    targetRoleId: 'mac-storage-slim',
  }, lookup);

  assert.equal(captured.exemplarId, 'mac-storage-slim-20261130-job-mac-1');
  assert.equal(captured.lifecycle, 'frozen_readonly');
  assert.equal(captured.idempotentReplay, false);
  assert.equal(captured.source.kind, 'job');
  assert.equal(captured.source.provider, 'magpie');
  assert.equal(captured.source.model, 'group/deepseek-v4.1');
  assert.equal(captured.observedCost.attempts, 1);
  assert.equal(captured.observedCost.durationMs, 100_000);
  // Deduplicated regReport + extraReport + largeBin = 3 signals; audit_a.sh + mole-tui.expect + out_a.txt = 3 noise files.
  assert.equal(captured.signalArtifactCount, 3);
  assert.equal(captured.discardedNoiseCount, 3);
  assert.deepEqual(captured.discardedNoise.files, ['audit_a.sh', 'mole-tui.expect', 'out_a.txt']);

  const regEntry = captured.signalArtifacts.find(a => a.name === 'report.md');
  assert.equal(regEntry?.origin, 'job_registered');
  assert.equal(regEntry?.copiedSnapshot, 'artifacts/report.md');
  const binEntry = captured.signalArtifacts.find(a => a.name === 'snapshot.bin');
  assert.equal(binEntry?.origin, 'caller');
  assert.equal(binEntry?.copiedSnapshot, null);

  // Frozen files must be 0o444 read-only on disk and digest must match exemplar.json bytes.
  const manifestMode = (await stat(captured.manifestPath)).mode & 0o777;
  assert.equal(manifestMode, 0o444);
  const snapMode = (await stat(join(captured.exemplarDir, 'artifacts', 'report.md'))).mode & 0o777;
  assert.equal(snapMode, 0o444);
  const diskManifestBytes = await readFile(captured.manifestPath);
  assert.equal(captured.digest, sha256(diskManifestBytes));

  // Idempotent replay with same source + annotation returns existing frozen exemplar with ZERO writes.
  const replayed = await store.capture({
    originSessionId: 'session-pm',
    source: { kind: 'job', jobId: 'job-mac-1' },
    artifactPaths: [regReport, extraReport, extraNoise, extraOut, largeBin],
    annotation: {
      whyWorthDistilling: '4.0x token compression with zero write redline violations',
      humanRedlines: ['Default to --dry-run', 'Never fight TUI with expect'],
    },
    businessLine: 'ops-mac-storage',
    targetRoleId: 'mac-storage-slim',
  }, lookup);
  assert.equal(replayed.idempotentReplay, true);
  assert.equal(replayed.digest, captured.digest);

  // Conflicting capture with same exemplarId fails closed without modifying disk.
  await assert.rejects(
    store.capture({
      originSessionId: 'session-pm',
      exemplarId: captured.exemplarId,
      source: { kind: 'job', jobId: 'job-mac-1' },
      artifactPaths: [extraReport],
      annotation: { whyWorthDistilling: 'Different conflicting reason' },
      businessLine: 'ops-mac-storage',
      targetRoleId: 'mac-storage-slim',
    }, lookup),
    (err: unknown) => err instanceof ExemplarError && err.code === 'conflict',
  );
  assert.equal(sha256(await readFile(captured.manifestPath)), captured.digest);

  // exemplar_get and exemplar_list read back the same record.
  const fetched = await store.get({ exemplarId: captured.exemplarId });
  assert.equal(fetched.digest, captured.digest);
  assert.equal(fetched.idempotentReplay, false);

  const listed = await store.list({ businessLine: 'ops-mac-storage', sourceKind: 'job' });
  assert.equal(listed.total, 1);
  assert.equal(listed.exemplars[0]?.exemplarId, captured.exemplarId);
});

test('dsh_session capture parses projcache metrics without leaking transcript text and refuses when dshHome is omitted', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-dsh-'));
  t.after(() => cleanupDir(root));

  const stateDir = join(root, 'state');
  const dshHome = join(root, 'dsh-home');
  const sessionId = 'session-1a8bba4d-0387-469c-b995-3d6c24a01f78';
  const sessionDir = join(dshHome, 'sessions', '--Users-demo-Desktop--', sessionId);
  const projcacheDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
  const artifactsRoot = join(root, 'library', '.1agents', 'artifacts-box');
  await mkdir(sessionDir, { recursive: true });
  await mkdir(projcacheDir, { recursive: true });
  await mkdir(artifactsRoot, { recursive: true });

  const secretTranscriptMarker = 'RAW_410K_TRANSCRIPT_MUST_NEVER_APPEAR_IN_RPC_RESPONSE';
  const sessionFile = join(sessionDir, 'session.v4.jsonl.zstd');
  await writeFile(sessionFile, secretTranscriptMarker);
  await writeFile(join(projcacheDir, `${sessionId}.json`), JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, cwd: '/Users/demo/Desktop' },
      rows: {
        sessionStats: { val: { turns: 7, steps: 246, llmMs: 12000, toolMs: 34000, decodeTokens: 55000 } },
        tokenUsage: {
          val: {
            totals: { uncachedInputTokens: 20000, outputTokens: 55000, cacheReadTokens: 900000, cacheWriteTokens: 0 },
            last: { buckets: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 400000, cacheWriteTokens: 0 } },
          },
        },
        modelSelection: { val: { lastUsed: { provider: 'magpie', model: 'group/daily-choice' } } },
        agentPreset: { val: 'standard' },
        title: { val: 'Mac storage audit' },
      },
    },
  }));

  // Artifact sits inside a root whose own path contains `.1agents` — must NOT false-positive (QA Redline #5).
  const okArtifact = join(artifactsRoot, 'plan.md');
  await writeFile(okArtifact, '# Slim Plan\n');

  // Disabled dshHome fails closed.
  const disabledStore = new ExemplarStore({ stateDirectory: join(root, 'state-disabled') });
  await assert.rejects(
    disabledStore.capture({
      source: { kind: 'dsh_session', sessionId },
      annotation: { whyWorthDistilling: 'should fail when dshHome is omitted' },
    }, () => { throw new Error('unused'); }),
    (err: unknown) => err instanceof ExemplarError && err.code === 'dsh_home_disabled',
  );

  const store = new ExemplarStore({
    stateDirectory: stateDir,
    config: { dshHome, allowedArtifactRoots: [artifactsRoot] },
    now: () => new Date('2026-11-30T14:05:00.000Z'),
  });

  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId, host: 'scott-mac' },
    artifactPaths: [okArtifact],
    annotation: { whyWorthDistilling: 'Real exploratory session worth distilling' },
    businessLine: 'ops-mac-storage',
    targetRoleId: 'mac-storage-slim',
  }, () => { throw new Error('unused'); });

  assert.equal(captured.source.kind, 'dsh_session');
  assert.equal(captured.source.sessionId, sessionId);
  assert.equal(captured.source.cwd, '/Users/demo/Desktop');
  assert.equal(captured.source.provider, 'magpie');
  assert.equal(captured.source.model, 'group/daily-choice');
  assert.equal(captured.source.agentPreset, 'standard');
  assert.equal(captured.source.sessionFileSha256, sha256(secretTranscriptMarker));
  assert.equal(captured.observedCost.turns, 7);
  assert.equal(captured.observedCost.steps, 246);
  assert.equal(captured.observedCost.totalTokens, 401500);
  assert.equal(captured.observedCost.cacheReadTokens, 400000);
  assert.equal(captured.signalArtifactCount, 1);
  assert.equal(JSON.stringify(captured).includes(secretTranscriptMarker), false);
});

test('pre-validation rejects outside paths, symlinks, and sensitive files with ZERO orphan directories', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-sec-'));
  t.after(() => cleanupDir(root));

  const stateDir = join(root, 'state');
  const admitted = join(root, 'admitted');
  const outside = join(root, 'outside');
  const dshHome = join(root, 'dsh-home');
  const sessionId = 'session-sec-1';
  const sessionDir = join(dshHome, 'sessions', '--proj--', sessionId);
  await mkdir(admitted, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, 'session.v4.jsonl'), '{}\n');

  const okFile = join(admitted, 'ok.md');
  const envFile = join(admitted, '.env');
  const envExample = join(admitted, '.env.example');
  const keyFile = join(admitted, 'private.key');
  const outsideFile = join(outside, 'secret.md');
  const escapeLink = join(admitted, 'escape.md');
  await writeFile(okFile, 'ok\n');
  await writeFile(envFile, 'API_KEY=fake-placeholder\n');
  await writeFile(envExample, 'API_KEY=example\n');
  await writeFile(keyFile, 'fake-key-placeholder\n');
  await writeFile(outsideFile, 'outside\n');
  await symlink(outsideFile, escapeLink);

  const store = new ExemplarStore({
    stateDirectory: stateDir,
    config: { dshHome, allowedArtifactRoots: [admitted] },
  });

  // 1. Outside path refused
  await assert.rejects(
    store.capture({
      source: { kind: 'dsh_session', sessionId },
      artifactPaths: [okFile, outsideFile],
      annotation: { whyWorthDistilling: 'test' },
    }, () => { throw new Error('unused'); }),
    (err: unknown) => err instanceof ExemplarError && err.code === 'artifact_not_admitted',
  );

  // 2. Symlink escape refused
  await assert.rejects(
    store.capture({
      source: { kind: 'dsh_session', sessionId },
      artifactPaths: [okFile, escapeLink],
      annotation: { whyWorthDistilling: 'test' },
    }, () => { throw new Error('unused'); }),
    (err: unknown) => err instanceof ExemplarError && (err.code === 'artifact_not_admitted' || err.code === 'artifact_symlink'),
  );

  // 3. .env and .key refused
  for (const bad of [envFile, keyFile]) {
    await assert.rejects(
      store.capture({
        source: { kind: 'dsh_session', sessionId },
        artifactPaths: [okFile, bad],
        annotation: { whyWorthDistilling: 'test' },
      }, () => { throw new Error('unused'); }),
      (err: unknown) => err instanceof ExemplarError && err.code === 'sensitive_artifact',
    );
  }

  // Zero orphan directories or staging leftovers in exemplars directory!
  const remaining = await readdir(store.directory);
  assert.deepEqual(remaining, [], 'pre-validation failures must leave zero orphan directories');

  // .env.example template is allowed
  const ok = await store.capture({
    source: { kind: 'dsh_session', sessionId },
    artifactPaths: [okFile, envExample],
    annotation: { whyWorthDistilling: 'safe template only' },
  }, () => { throw new Error('unused'); });
  assert.equal(ok.signalArtifactCount, 2);

  // Job-registered artifact in an external artifactSpace must NOT widen caller artifactPaths to sibling files,
  // and `<cwd>/.1agents/config/*` must be refused as sensitive while `<cwd>/.1agents/jobs/<id>/*` is allowed.
  const spaceDir = join(root, 'artifact-space');
  const wsDir = join(root, 'ws');
  const wsJobDir = join(wsDir, '.1agents', 'jobs', 'job-scope-1');
  const wsSecretDir = join(wsDir, '.1agents', 'config');
  await mkdir(spaceDir, { recursive: true });
  await mkdir(wsJobDir, { recursive: true });
  await mkdir(wsSecretDir, { recursive: true });
  const spaceArtifact = join(spaceDir, 'registered.md');
  const spaceSibling = join(spaceDir, 'unregistered-sibling.md');
  const wsSecret = join(wsSecretDir, 'local.json');
  await writeFile(spaceArtifact, '# Registered\n');
  await writeFile(spaceSibling, '# Sibling\n');
  await writeFile(wsSecret, '{"secret":true}\n');

  const jobStore = new ExemplarStore({ stateDirectory: join(root, 'state-job-scope') });
  const jobLookup = (origin: string, jobId: string) => fakeJobContext({
    jobId, originSessionId: origin, cwd: wsDir, jobDirectory: wsJobDir, registeredPaths: [spaceArtifact],
  });
  await assert.rejects(
    jobStore.capture({
      originSessionId: 'session-pm',
      source: { kind: 'job', jobId: 'job-scope-1' },
      artifactPaths: [spaceSibling],
      annotation: { whyWorthDistilling: 'sibling should not be admitted' },
    }, jobLookup),
    (err: unknown) => err instanceof ExemplarError && err.code === 'artifact_not_admitted',
  );
  await assert.rejects(
    jobStore.capture({
      originSessionId: 'session-pm',
      source: { kind: 'job', jobId: 'job-scope-1' },
      artifactPaths: [wsSecret],
      annotation: { whyWorthDistilling: 'workspace .1agents config must be refused' },
    }, jobLookup),
    (err: unknown) => err instanceof ExemplarError && err.code === 'sensitive_artifact',
  );
  // M1 regression: a job_registered artifact sitting under `<cwd>/.1agents/config/*` or external `.aws/*`
  // must STILL be refused as `sensitive_artifact` (never hidden by a deeper dirname fallback).
  const awsDir = join(root, 'external', '.aws');
  await mkdir(awsDir, { recursive: true });
  const awsConfig = join(awsDir, 'config');
  await writeFile(awsConfig, '[default]\nregion=us-east-1\n');
  for (const sensitiveRegistered of [wsSecret, awsConfig]) {
    await assert.rejects(
      jobStore.capture({
        originSessionId: 'session-pm',
        source: { kind: 'job', jobId: 'job-scope-1' },
        annotation: { whyWorthDistilling: 'registered sensitive file must be refused' },
      }, (origin, jobId) => fakeJobContext({
        jobId, originSessionId: origin, cwd: wsDir, jobDirectory: wsJobDir, registeredPaths: [sensitiveRegistered],
      })),
      (err: unknown) => err instanceof ExemplarError && err.code === 'sensitive_artifact',
    );
  }
  assert.deepEqual(await readdir(jobStore.directory), []);

  // S2 regression: noise files with the same basename in different subdirectories are counted separately.
  const subA = join(admitted, 'sub-a'), subB = join(admitted, 'sub-b');
  await mkdir(subA, { recursive: true });
  await mkdir(subB, { recursive: true });
  const noiseA = join(subA, 'out_run.txt'), noiseB = join(subB, 'out_run.txt');
  await writeFile(noiseA, 'a\n');
  await writeFile(noiseB, 'b\n');
  const noiseCaptured = await store.capture({
    exemplarId: 'noise-subdirs-test',
    source: { kind: 'dsh_session', sessionId },
    artifactPaths: [okFile, noiseA, noiseB],
    annotation: { whyWorthDistilling: 'verify distinct subdir noise paths' },
  }, () => { throw new Error('unused'); });
  assert.equal(noiseCaptured.discardedNoiseCount, 2);
  assert.deepEqual(noiseCaptured.discardedNoise.files, ['sub-a/out_run.txt', 'sub-b/out_run.txt']);
});

test('exemplar_get and exemplar_list remain backwards compatible with Phase 0 0.1.0-phase0 frozen packs', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-p0-'));
  t.after(() => cleanupDir(root));

  const exemplarsDir = join(root, 'exemplars');
  const packDir = join(exemplarsDir, 'mac-storage-slim-20261130-1a8bba4d');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, 'exemplar.json'), JSON.stringify({
    schemaVersion: '0.1.0-phase0',
    exemplarId: 'mac-storage-slim-20261130-1a8bba4d',
    capturedAt: '2026-11-30T11:56:18.455Z',
    businessLine: 'ops-mac-storage',
    targetRoleId: 'mac-storage-slim',
    lifecycle: 'frozen_readonly',
    source: { kind: 'dsh_session', sessionId: 'session-1a8bba4d-0387-469c-b995-3d6c24a01f78' },
    observedCost: { turns: 7, steps: 246, totalTokens: 411110 },
    annotation: { whyWorthDistilling: 'Phase 0 baseline', humanRedlines: ['Read-only default'] },
    signalArtifacts: [{ name: 'plan.md', sourcePath: '/tmp/plan.md', bytes: 100, sha256: 'a'.repeat(64), copiedSnapshot: null }],
    discardedNoise: { filesCount: 30, files: ['audit_a.sh'] },
  }, null, 2));

  const store = new ExemplarStore({ stateDirectory: join(root, 'state'), config: { directory: exemplarsDir } });
  const got = await store.get({ exemplarId: 'mac-storage-slim-20261130-1a8bba4d' });
  assert.equal(got.schemaVersion, '0.1.0-phase0');
  assert.equal(got.signalArtifactCount, 1);
  assert.equal(got.discardedNoiseCount, 30);

  const list = await store.list({ targetRoleId: 'mac-storage-slim' });
  assert.equal(list.total, 1);
  assert.equal(list.exemplars[0]?.exemplarId, 'mac-storage-slim-20261130-1a8bba4d');

  // exemplar_list parameters schema must keep `limit` optional so strict manifest validators accept `{}`.
  const listParams = EXEMPLAR_METHODS.exemplar_list.parameters as { required?: string[] };
  assert.equal((listParams.required ?? []).includes('limit'), false, 'exemplar_list.limit must be optional in JSON Schema');
  const emptyList = await store.list({});
  assert.equal(emptyList.total, 1);
});

test('role-distiller role package projects cleanly into an isolated git worktree', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q'], { cwd: root });
  const roleDir = join(repoRoot, '.1agents', 'roles', 'role-distiller');
  const result = await projectRoleToWorktree({ roleDir, worktreeDir: root });
  assert.equal(result.roleId, 'role-distiller');
  assert.deepEqual(result.skills.map(s => s.name), ['role-distiller']);
  const agentsLocal = await readFile(join(root, 'AGENTS.local.md'), 'utf8');
  assert.ok(agentsLocal.startsWith(agentsLocalGeneratedHeader('role-distiller')));
  const skillText = await readFile(join(root, '.agents', 'skills', 'role-distiller', 'SKILL.md'), 'utf8');
  assert.ok(skillText.includes('name: role-distiller'));
  // Ensure parent dir of role-distiller is inside repo
  assert.equal(dirname(roleDir), join(repoRoot, '.1agents', 'roles'));
});
