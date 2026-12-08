/**
 * Batch 3B: `exemplar_capture` consumes `1session trajectory --view brief` and freezes a redacted
 * brief into the exemplar pack so `role-distiller` can cold-start from a historical session.
 *
 * The reader is always a synthesized `.mjs` stub: no real session store, no network, no shell.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { METHOD_RETURNS } from '../src/a2a/method-returns.js';
import {
  EXEMPLAR_METHODS,
  ExemplarError,
  ExemplarStore,
  exemplarCaptureSchema,
  exemplarConfigSchema,
} from '../src/execution/exemplar.js';
import { loadChecklist } from '../src/rsi/checklist.js';
import { projectRoleToWorktree, validateSkillFrontmatter } from '../src/roles/worktree-projection.js';
import type { LedgerJobView } from '../src/execution/ledger.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const sessionId = 'session-rescue-1a8bba4d-0387';
const markdownBody = '# 脱敏精简轨迹\n\n- 目标：把历史自由探索会话压成高信号脉络\n- 关键决策：只读优先\n';
const unredactedMarker = 'UNREDACTED-RAW-TRANSCRIPT-MARKER-do-not-freeze';

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function cleanupDir(dir: string): Promise<void> {
  // Frozen 0o444 files inside writable parents still block unlink on some paths; relax first.
  const walk = async (current: string) => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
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

/** A project/session layout the deterministic locator accepts (`sessions/<project>/<sessionId>/`). */
async function makeDshHome(root: string): Promise<string> {
  const dshHome = join(root, 'dsh-home');
  const sessionDir = join(dshHome, 'sessions', '--proj--', sessionId);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, 'session.v4.jsonl'), '{"type":"raw-jsonl-noise"}\n');
  return dshHome;
}

/** Contract-shaped `trajectory --view brief` payload. */
function briefPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: '1.0.0',
    view: 'brief',
    redacted: true,
    redactionCount: 3,
    session: { sessionId, provider: 'dsh', project: '--proj--' },
    stats: {
      totalTurns: 12,
      includedTurns: 9,
      totalEvents: 240,
      droppedNoiseEvents: 180,
      filesChanged: 4,
      commands: 26,
      errors: 1,
      models: ['group/deepseek-v4.1'],
    },
    goal: '把历史自由探索会话抢救成可复用角色包',
    turns: [{ index: 1, role: 'user', summary: '列举历史会话与产物' }],
    deliverables: ['artifacts/report.md'],
    pitfalls: ['原始会话过长，必须先脱敏精简'],
    truncated: false,
    charBudget: 24_000,
    charCount: markdownBody.length,
    markdown: markdownBody,
    ...overrides,
  };
}

/**
 * Synthesize an executable-node reader stub. `argvFile`, when given, makes the stub persist its own
 * argv so the test can prove the exact `execFile` argument vector (and that no shell intervened).
 */
async function writeStubReader(root: string, options: {
  name: string;
  payload?: unknown;
  stdout?: string;
  exitCode?: number;
  argvFile?: string;
}): Promise<string> {
  const file = join(root, `${options.name}.mjs`);
  const stdout = options.stdout ?? `${JSON.stringify(options.payload ?? null, null, 2)}\n`;
  const lines = [
    ...(options.argvFile
      ? ['import { writeFileSync } from \'node:fs\';',
        `writeFileSync(${JSON.stringify(options.argvFile)}, JSON.stringify(process.argv.slice(2)));`]
      : []),
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exitCode = ${options.exitCode ?? 0};`,
    '',
  ];
  await writeFile(file, lines.join('\n'), { mode: 0o644 });
  return file;
}

/** Concatenate every regular file under `dir` so a leak assertion cannot miss a nested file. */
async function readTreeText(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) parts.push(await readTreeText(full));
    else if (entry.isFile()) parts.push(await readFile(full, 'utf8'));
  }
  return parts.join('\n');
}

function isTrajectoryUnavailable(error: unknown): boolean {
  return error instanceof ExemplarError && error.code === 'trajectory_unavailable';
}

test('config and capture schemas stay strict and backward compatible', () => {
  const defaults = exemplarConfigSchema.parse({});
  assert.equal(defaults.readerExecutable, undefined, 'no reader => capture must never spawn an external command');
  assert.equal(defaults.trajectoryMaxChars, 24_000);
  assert.equal(defaults.trajectoryTimeoutMs, 15_000);
  assert.equal(exemplarConfigSchema.safeParse({}).success, true);
  assert.equal(exemplarConfigSchema.safeParse({ directory: '/tmp/x', dshHome: '/tmp/y' }).success, true);
  assert.equal(exemplarConfigSchema.safeParse({ readerExecutable: '' }).success, false);
  assert.equal(exemplarConfigSchema.safeParse({ readerExecutable: 'bad\0path' }).success, false);
  assert.equal(exemplarConfigSchema.safeParse({ trajectoryMaxChars: 1999 }).success, false);
  assert.equal(exemplarConfigSchema.safeParse({ trajectoryTimeoutMs: 499 }).success, false);
  assert.equal(exemplarConfigSchema.safeParse({ unknownKey: true }).success, false, '.strict() must still reject unknown keys');

  const captureParams = EXEMPLAR_METHODS.exemplar_capture.parameters as {
    properties?: Record<string, { type?: string }>;
    required?: string[];
  };
  assert.equal(captureParams.properties?.requireTrajectory?.type, 'boolean');
  assert.equal((captureParams.required ?? []).includes('requireTrajectory'), false);
  // Existing callers omit it entirely.
  assert.equal(exemplarCaptureSchema.safeParse({
    source: { kind: 'dsh_session', sessionId },
    annotation: { whyWorthDistilling: 'legacy caller' },
  }).success, true);

  const returns = METHOD_RETURNS.exemplar_capture as {
    properties?: Record<string, { properties?: Record<string, unknown> }>;
    required?: string[];
  };
  assert.ok(returns.properties?.trajectoryBrief, 'exemplarRecord returns schema must describe trajectoryBrief');
  assert.deepEqual(returns.properties?.trajectoryBrief?.properties?.status, {
    type: 'string',
    enum: ['captured', 'unavailable'],
  });
  assert.equal((returns.required ?? []).includes('trajectoryBrief'), false, 'old packs have no trajectoryBrief');

  // PR-D1: two opt-in additions, both defaulting to the pre-PR-D1 behaviour.
  assert.equal(defaults.inProcessTrajectory, undefined, 'in-process reading is opt-in, so the CLI contract is unchanged');
  assert.equal(exemplarConfigSchema.safeParse({ inProcessTrajectory: true }).success, true);
  assert.equal(exemplarConfigSchema.safeParse({ inProcessTrajectory: 'yes' }).success, false);
  assert.deepEqual(captureParams.properties?.trajectoryView, { type: 'string', enum: ['brief', 'full'] });
  assert.equal((captureParams.required ?? []).includes('trajectoryView'), false);
  assert.ok(returns.properties?.gateEvidence, 'exemplarRecord returns schema must describe gateEvidence');
  assert.deepEqual(returns.properties?.gateEvidence?.properties?.status, {
    type: 'string',
    enum: ['captured', 'unavailable'],
  });
  assert.equal((returns.required ?? []).includes('gateEvidence'), false, 'PR-D1 packs are optional too');
});

test('PR-D1: trajectoryView is forwarded to the reader CLI and the frozen summary reports it', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-trajectory-full-'));
  t.after(() => cleanupDir(root));
  const dshHome = await makeDshHome(root);
  const argvFile = join(root, 'reader-argv-full.json');
  const readerExecutable = await writeStubReader(root, {
    name: 'reader-full',
    payload: briefPayload({ view: 'full', charBudget: 120_000 }),
    argvFile,
  });
  const store = new ExemplarStore({
    stateDirectory: join(root, 'state'),
    config: { dshHome, readerExecutable },
    now: () => new Date('2026-12-01T02:00:00.000Z'),
  });
  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId },
    annotation: { whyWorthDistilling: '需要更完整的轨迹' },
    trajectoryView: 'full',
  }, () => { throw new Error('unused'); });
  assert.deepEqual(JSON.parse(await readFile(argvFile, 'utf8')), [
    'trajectory', sessionId, '--view', 'full', '--max-chars', '24000', '--no-index', '--json',
  ]);
  assert.equal(captured.trajectoryBrief?.status, 'captured');
  assert.equal(captured.trajectoryBrief?.view, 'full');
  assert.equal(captured.trajectoryBrief?.redacted, true);
});

test('dsh_session capture freezes a redacted brief trajectory and exposes only a compact summary', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-trajectory-ok-'));
  t.after(() => cleanupDir(root));

  const stateDir = join(root, 'state');
  const dshHome = await makeDshHome(root);
  const admitted = join(root, 'admitted');
  await mkdir(admitted, { recursive: true });
  await writeFile(join(admitted, 'notes.md'), '# notes\n');
  // A caller artifact colliding with the reserved brief name must be suffixed, never overwrite the brief.
  await writeFile(join(admitted, 'trajectory-brief.md'), '# caller artifact, not the real brief\n');
  const argvFile = join(root, 'reader-argv.json');
  const readerExecutable = await writeStubReader(root, { name: 'reader-ok', payload: briefPayload(), argvFile });

  const store = new ExemplarStore({
    stateDirectory: stateDir,
    config: { dshHome, allowedArtifactRoots: [admitted], readerExecutable },
    now: () => new Date('2026-12-01T02:00:00.000Z'),
  });

  const captured = await store.capture({
    source: { kind: 'dsh_session', sessionId },
    artifactPaths: [join(admitted, 'notes.md'), join(admitted, 'trajectory-brief.md')],
    annotation: { whyWorthDistilling: '历史探索会话，值得冷启动提炼', humanRedlines: ['只读优先'] },
    businessLine: 'ops-session-rescue',
    targetRoleId: 'session-rescuer',
  }, () => { throw new Error('unused'); });

  // 1. Exact reader invocation: the `.mjs` goes through process.execPath and argv is never shell-parsed.
  assert.deepEqual(JSON.parse(await readFile(argvFile, 'utf8')), [
    'trajectory', sessionId, '--view', 'brief', '--max-chars', '24000', '--no-index', '--json',
  ]);

  // 2. Compact summary only — the markdown body never rides along in the RPC value.
  assert.equal(JSON.stringify(captured).includes('脱敏精简轨迹'), false);
  assert.equal(JSON.stringify(captured).includes(markdownBody), false);
  assert.equal(captured.trajectoryBrief?.status, 'captured');
  assert.equal(captured.trajectoryBrief?.schemaVersion, '1.0.0');
  assert.equal(captured.trajectoryBrief?.view, 'brief');
  assert.equal(captured.trajectoryBrief?.redacted, true);
  assert.equal(captured.trajectoryBrief?.redactionCount, 3);
  assert.equal(captured.trajectoryBrief?.totalTurns, 12);
  assert.equal(captured.trajectoryBrief?.includedTurns, 9);
  assert.equal(captured.trajectoryBrief?.droppedNoiseEvents, 180);
  assert.equal(captured.trajectoryBrief?.truncated, false);
  assert.equal(captured.trajectoryBrief?.markdownFile, 'artifacts/trajectory-brief.md');
  assert.equal(captured.trajectoryBrief?.jsonFile, 'trajectory-brief.json');
  assert.equal(captured.trajectoryBrief?.reason, undefined);

  // 3. No projcache here, so `observedCost.turns` is backfilled from the brief's own turn count.
  assert.equal(captured.observedCost.turns, 12);

  // 4. Frozen files, correct bytes, correct modes, and the manifest points at them.
  const packDir = captured.exemplarDir;
  const jsonPath = join(packDir, 'trajectory-brief.json');
  const markdownPath = join(packDir, 'artifacts', 'trajectory-brief.md');
  const jsonBytes = await readFile(jsonPath);
  const markdownBytes = await readFile(markdownPath);
  assert.equal((await stat(jsonPath)).mode & 0o777, 0o444, 'trajectory-brief.json must be frozen read-only');
  assert.equal((await stat(markdownPath)).mode & 0o777, 0o444, 'trajectory-brief.md must be frozen read-only');
  assert.equal(captured.trajectoryBrief?.sha256, sha256(jsonBytes));
  assert.equal(markdownBytes.toString('utf8'), markdownBody);

  const frozenBrief = JSON.parse(jsonBytes.toString('utf8')) as {
    redacted: boolean; view: string; markdown: string; stats: { totalTurns: number; droppedNoiseEvents: number };
  };
  assert.equal(frozenBrief.redacted, true);
  assert.equal(frozenBrief.view, 'brief');
  assert.equal(frozenBrief.markdown, markdownBody);
  assert.equal(frozenBrief.stats.totalTurns, 12);
  assert.equal(frozenBrief.stats.droppedNoiseEvents, 180);

  // The reserved name wins: the caller's same-named artifact is suffixed.
  const collided = captured.signalArtifacts.find(artifact => artifact.name === 'trajectory-brief.md');
  assert.equal(collided?.copiedSnapshot, 'artifacts/trajectory-brief-2.md');
  assert.ok((await readFile(join(packDir, 'artifacts', 'trajectory-brief-2.md'), 'utf8')).includes('caller artifact'));

  const manifestText = await readFile(join(packDir, 'exemplar.json'), 'utf8');
  assert.equal(manifestText.includes('脱敏精简轨迹'), false, 'exemplar.json must not inline the markdown body');
  const manifest = JSON.parse(manifestText) as { trajectoryBrief?: { status: string; markdown?: unknown } };
  assert.equal(manifest.trajectoryBrief?.status, 'captured');
  assert.equal(manifest.trajectoryBrief?.markdown, undefined);

  // 5. exemplar_get returns the same compact summary and still never the body.
  const got = await store.get({ exemplarId: captured.exemplarId });
  assert.deepEqual(got.trajectoryBrief, captured.trajectoryBrief);
  assert.equal(JSON.stringify(got).includes('脱敏精简轨迹'), false);
  assert.equal(got.observedCost.turns, 12);
  assert.equal(got.source.kind, 'dsh_session');

  // 6. Replaying the same capture stays idempotent and keeps the frozen brief.
  const replay = await store.capture({
    source: { kind: 'dsh_session', sessionId },
    artifactPaths: [join(admitted, 'notes.md'), join(admitted, 'trajectory-brief.md')],
    annotation: { whyWorthDistilling: '历史探索会话，值得冷启动提炼', humanRedlines: ['只读优先'] },
    businessLine: 'ops-session-rescue',
    targetRoleId: 'session-rescuer',
  }, () => { throw new Error('unused'); });
  assert.equal(replay.idempotentReplay, true);
  assert.deepEqual(replay.trajectoryBrief, captured.trajectoryBrief);
});

test('an unredacted reader payload fails closed and never lands on disk', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-trajectory-unredacted-'));
  t.after(() => cleanupDir(root));

  const dshHome = await makeDshHome(root);
  const readerExecutable = await writeStubReader(root, {
    name: 'reader-unredacted',
    payload: briefPayload({ redacted: false, redactionCount: 0, markdown: `${unredactedMarker}\n` }),
  });

  // Default mode: degrade to `unavailable` but still freeze the rest of the pack.
  const permissive = new ExemplarStore({
    stateDirectory: join(root, 'state-permissive'),
    config: { dshHome, readerExecutable },
  });
  const degraded = await permissive.capture({
    source: { kind: 'dsh_session', sessionId },
    annotation: { whyWorthDistilling: 'unredacted payload must be refused' },
  }, () => { throw new Error('unused'); });
  assert.deepEqual(degraded.trajectoryBrief, { status: 'unavailable', reason: 'not_redacted' });
  const packEntries = await readdir(degraded.exemplarDir);
  assert.equal(packEntries.includes('trajectory-brief.json'), false);
  assert.equal(packEntries.includes('artifacts'), false);
  assert.equal((await readTreeText(degraded.exemplarDir)).includes(unredactedMarker), false);

  // Strict mode: refuse the whole capture with a typed error.
  const strict = new ExemplarStore({
    stateDirectory: join(root, 'state-strict'),
    config: { dshHome, readerExecutable },
  });
  await assert.rejects(
    strict.capture({
      source: { kind: 'dsh_session', sessionId },
      annotation: { whyWorthDistilling: 'strict mode must fail closed' },
      requireTrajectory: true,
    }, () => { throw new Error('unused'); }),
    (error: unknown) => isTrajectoryUnavailable(error) && /not_redacted/.test((error as Error).message),
  );
  assert.deepEqual(await readdir(strict.directory), [], 'fail-closed capture must leave no pack or staging leftover');
});

test('reader failures and a missing reader degrade gracefully, or throw when requireTrajectory is set', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-trajectory-degrade-'));
  t.after(() => cleanupDir(root));
  const dshHome = await makeDshHome(root);

  const cases: Array<{ label: string; readerExecutable?: string; reason: string }> = [
    {
      label: 'reader exit 7',
      readerExecutable: await writeStubReader(root, { name: 'reader-fail', payload: briefPayload(), exitCode: 7 }),
      reason: 'reader_exit_7',
    },
    {
      label: 'reader not configured',
      reason: 'reader_not_configured',
    },
    {
      label: 'reader not JSON',
      readerExecutable: await writeStubReader(root, { name: 'reader-garbage', stdout: 'not json at all\n' }),
      reason: 'invalid_json',
    },
    {
      label: 'reader violates the brief schema',
      readerExecutable: await writeStubReader(root, { name: 'reader-shape', payload: { view: 'brief', markdown: markdownBody } }),
      reason: 'schema_invalid',
    },
  ];

  for (const [index, current] of cases.entries()) {
    const permissive = new ExemplarStore({
      stateDirectory: join(root, `state-${index}`),
      config: { dshHome, ...(current.readerExecutable ? { readerExecutable: current.readerExecutable } : {}) },
    });
    const degraded = await permissive.capture({
      exemplarId: `degraded-${index}`,
      source: { kind: 'dsh_session', sessionId },
      annotation: { whyWorthDistilling: current.label },
    }, () => { throw new Error('unused'); });
    assert.deepEqual(degraded.trajectoryBrief, { status: 'unavailable', reason: current.reason }, current.label);
    assert.equal((await readdir(degraded.exemplarDir)).includes('trajectory-brief.json'), false, current.label);
    assert.equal(JSON.stringify(degraded).includes(markdownBody), false, `${current.label}: no body may leak`);

    const strict = new ExemplarStore({
      stateDirectory: join(root, `state-strict-${index}`),
      config: { dshHome, ...(current.readerExecutable ? { readerExecutable: current.readerExecutable } : {}) },
    });
    await assert.rejects(
      strict.capture({
        exemplarId: `strict-${index}`,
        source: { kind: 'dsh_session', sessionId },
        annotation: { whyWorthDistilling: `${current.label} (strict)` },
        requireTrajectory: true,
      }, () => { throw new Error('unused'); }),
      (error: unknown) => isTrajectoryUnavailable(error) && (error as Error).message.includes(current.reason),
      `${current.label}: requireTrajectory must surface trajectory_unavailable`,
    );
    assert.deepEqual(await readdir(strict.directory), [], `${current.label}: strict failure must write nothing`);
  }
});

test('a job source reuses backendRunRef.sessionId while legacy packs without trajectoryBrief keep loading', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-exemplar-trajectory-legacy-'));
  t.after(() => cleanupDir(root));

  // 1. Legacy 0.1.0-phase0 pack (no trajectoryBrief) and a 1.0.0 pack (also without it).
  const exemplarsDir = join(root, 'exemplars');
  const legacyDir = join(exemplarsDir, 'session-rescuer-20261130-deadbeef');
  const currentDir = join(exemplarsDir, 'session-rescuer-20261130-feedface');
  await mkdir(legacyDir, { recursive: true });
  await mkdir(currentDir, { recursive: true });
  const basePack = {
    exemplarId: 'session-rescuer-20261130-deadbeef',
    capturedAt: '2026-11-30T11:56:18.455Z',
    businessLine: 'ops-session-rescue',
    targetRoleId: 'session-rescuer',
    lifecycle: 'frozen_readonly',
    source: { kind: 'dsh_session', sessionId },
    observedCost: { turns: 7, steps: 246, totalTokens: 411_110 },
    annotation: { whyWorthDistilling: 'Phase 0 baseline', humanRedlines: ['Read-only default'] },
    signalArtifacts: [{ name: 'plan.md', sourcePath: '/tmp/plan.md', bytes: 100, sha256: 'a'.repeat(64), copiedSnapshot: null }],
    discardedNoise: { filesCount: 30, files: ['audit_a.sh'] },
  };
  await writeFile(join(legacyDir, 'exemplar.json'), JSON.stringify({ ...basePack, schemaVersion: '0.1.0-phase0' }, null, 2));
  await writeFile(join(currentDir, 'exemplar.json'), JSON.stringify({
    ...basePack,
    schemaVersion: '1.0.0',
    exemplarId: 'session-rescuer-20261130-feedface',
    // A malformed / future-shaped value must be dropped, not crash the read path.
    trajectoryBrief: { status: 'weird-status', markdown: markdownBody },
  }, null, 2));

  const store = new ExemplarStore({ stateDirectory: join(root, 'state'), config: { directory: exemplarsDir } });
  const legacy = await store.get({ exemplarId: 'session-rescuer-20261130-deadbeef' });
  assert.equal(legacy.trajectoryBrief, undefined);
  assert.equal('trajectoryBrief' in legacy, false);
  assert.equal(legacy.observedCost.turns, 7);
  assert.equal(legacy.signalArtifactCount, 1);

  const current = await store.get({ exemplarId: 'session-rescuer-20261130-feedface' });
  assert.equal(current.trajectoryBrief, undefined);
  assert.equal(JSON.stringify(current).includes(markdownBody), false);

  const list = await store.list({ targetRoleId: 'session-rescuer' });
  assert.equal(list.total, 2);
  for (const summary of list.exemplars) {
    assert.equal('trajectoryBrief' in summary, false, 'exemplar_list stays compact and轨迹-free');
  }

  // 2. A job source with a worker session id also captures a brief.
  const jobDir = join(root, 'workspace', '.1agents', 'jobs', 'job-rescue-1');
  await mkdir(jobDir, { recursive: true });
  const argvFile = join(root, 'job-reader-argv.json');
  const readerExecutable = await writeStubReader(root, { name: 'job-reader', payload: briefPayload(), argvFile });
  const jobStore = new ExemplarStore({
    stateDirectory: join(root, 'state-job'),
    config: { dshHome: join(root, 'unused-dsh-home'), readerExecutable },
  });
  const jobCapture = await jobStore.capture({
    originSessionId: 'session-pm-1',
    source: { kind: 'job', jobId: 'job-rescue-1' },
    annotation: { whyWorthDistilling: 'job capture also gets the process outline' },
  }, (_origin, jobId) => ({
    job: fakeJob(jobId, sessionId),
    cwd: jobDir,
    jobDirectory: jobDir,
  }));
  assert.deepEqual(JSON.parse(await readFile(argvFile, 'utf8')), [
    'trajectory', sessionId, '--view', 'brief', '--max-chars', '24000', '--no-index', '--json',
  ]);
  assert.equal(jobCapture.trajectoryBrief?.status, 'captured');
  assert.equal(jobCapture.source.sessionId, sessionId);
  assert.equal(jobCapture.observedCost.turns, 12, 'job capture backfills turns from the brief');
});

function fakeJob(jobId: string, workerSessionId: string): LedgerJobView {
  const result = {
    attemptId: 'att-1',
    resultSummary: 'distilled',
    resultRevision: 'r1',
    resultDigest: sha256('result'),
    artifactLinks: [],
    resultArtifacts: [],
    resultAvailable: true,
    observedAt: '2026-12-01T01:00:10.000Z',
  };
  return {
    sourceId: 'src-1',
    jobId,
    title: 'Session rescue',
    originSessionId: 'session-pm-1',
    accessScopeRef: 'session-pm-1',
    originKind: 'session' as const,
    originRef: 'session-pm-1',
    targetId: 'role:session-rescuer',
    roleId: 'session-rescuer',
    currentAttemptId: 'att-1',
    executionStatus: 'completed' as const,
    inFlightAttemptIds: [],
    unresolvedAttemptIds: [],
    resultRevision: 'r1',
    jobVersion: 2,
    createdAt: '2026-12-01T01:00:00.000Z',
    updatedAt: '2026-12-01T01:00:10.000Z',
    provenance: 'native' as const,
    attempts: [{
      attemptId: 'att-1',
      jobId,
      operation: 'submit',
      requestDigest: sha256('req'),
      targetId: 'role:session-rescuer',
      provider: 'a2a',
      targetSnapshot: { targetId: 'role:session-rescuer', provider: 'a2a', roleId: 'session-rescuer' },
      input: { prompt: 'distill' },
      backendRunRef: { provider: 'a2a', remote: 'local', taskId: 'task-1', sessionId: workerSessionId },
      submissionStatus: 'accepted' as const,
      executionStatus: 'completed' as const,
      stale: false,
      createdAt: '2026-12-01T01:00:00.000Z',
      updatedAt: '2026-12-01T01:00:10.000Z',
      result,
    }],
    children: [],
    result,
    resultHistory: [],
    acceptanceHistory: [],
  };
}

test('role-distiller package projects cleanly and keeps the five hard checks', async t => {
  const root = await mkdtemp(join(tmpdir(), '1acp-role-distiller-trajectory-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q'], { cwd: root });
  const roleDir = join(repoRoot, '.1agents', 'roles', 'role-distiller');
  const projected = await projectRoleToWorktree({ roleDir, worktreeDir: root });
  assert.equal(projected.roleId, 'role-distiller');
  assert.deepEqual(projected.skills.map(skill => skill.name), ['role-distiller']);

  // SKILL.md frontmatter: no BOM, kebab name, non-empty description (projection already validates).
  const skillText = await readFile(join(root, '.agents', 'skills', 'role-distiller', 'SKILL.md'), 'utf8');
  assert.notEqual(skillText.charCodeAt(0), 0xfeff, 'SKILL.md must not start with a BOM');
  const frontmatter = validateSkillFrontmatter(skillText, 'role-distiller');
  assert.equal(frontmatter.name, 'role-distiller');
  assert.ok(frontmatter.description.trim().length > 0, 'SKILL.md description must stay non-empty');
  assert.ok(skillText.includes('artifacts/trajectory-brief.md'), 'the skill must read the frozen brief directly');
  assert.ok(skillText.includes('improvement-backlog.md'), 'the skill must emit the improvement backlog');

  // profile.json stays loadable and points at the one skill.
  const profile = JSON.parse(await readFile(join(roleDir, 'profile.json'), 'utf8')) as {
    id: string; instructionsPath: string; skills: Array<{ key: string; name: string }>; entrySkill: string;
  };
  assert.equal(profile.id, 'role-distiller');
  assert.equal(profile.instructionsPath, 'ROLE.md');
  assert.deepEqual(profile.skills, [{ key: 'role-distiller', name: 'role-distiller' }]);
  assert.equal(profile.entrySkill, 'role-distiller');

  // checklist.json is canonical v2 and keeps the five original hard checks verbatim.
  const checklist = await loadChecklist(roleDir);
  assert.equal(checklist.schemaVersion, 2);
  assert.equal(checklist.roleId, 'role-distiller');
  assert.ok(checklist.artifacts.includes('improvement_backlog'));
  const originalIds = ['exemplar_readonly', 'env_parameterized', 'skill_frontmatter_valid', 'business_card_compact', 'golden_baseline_ready'];
  for (const id of originalIds) {
    const item = checklist.items.find(entry => entry.id === id);
    assert.ok(item, `original hard check ${id} must survive`);
    assert.equal(item.severity, 'must', `${id} stays a must`);
    assert.equal(item.locked, true, `${id} stays locked`);
    assert.equal(item.selfCheck, true, `${id} stays self-checked`);
  }
  for (const id of ['trajectory_brief_consumed', 'improvement_backlog_ready']) {
    const item = checklist.items.find(entry => entry.id === id);
    assert.ok(item, `Batch 3B check ${id} must exist`);
    assert.equal(item.kind, 'self_and_qa');
    assert.equal(item.severity, 'must');
    assert.ok(item.rule.includes('trajectory') || item.rule.includes('改进'), `${id} rule must describe the new duty`);
    assert.ok(item.source, `${id} needs provenance so the checklist audit can keep it blocking`);
  }

  // Role prose must name the Skill-First cold start, the brief artifacts and the new backlog.
  const roleText = await readFile(join(roleDir, 'ROLE.md'), 'utf8');
  for (const needle of ['Skill-First', 'artifacts/trajectory-brief.md', 'trajectory-brief.json', 'improvement-backlog.md', 'business-card-draft.md', 'golden-baseline.md']) {
    assert.ok(roleText.includes(needle), `ROLE.md must mention ${needle}`);
  }
  const qaText = await readFile(join(roleDir, 'QA.md'), 'utf8');
  assert.ok(qaText.includes('trajectory-brief.md'), 'QA.md must gate on the frozen brief');
  assert.ok(qaText.includes('improvement-backlog.md'), 'QA.md must gate on the improvement backlog');

  // PR-D2: the same package now consumes the second evidence source, the 1ACP gate evidence.
  // Both the projected skill and the role prose must name the files, the degraded marker and the
  // backflow keys, so a half-migrated package (trajectory only) cannot pass.
  for (const needle of ['gate-evidence.json', 'artifacts/gate-evidence.md', 'DEGRADED: gate-evidence unavailable', 'distillSignals']) {
    assert.ok(skillText.includes(needle), `SKILL.md must mention ${needle} after PR-D2`);
    assert.ok(roleText.includes(needle), `ROLE.md must mention ${needle} after PR-D2`);
    assert.ok(qaText.includes(needle), `QA.md must mention ${needle} after PR-D2`);
  }
  for (const needle of ['sourceRef', 'solution-card', 'docs/solutions']) {
    assert.ok(skillText.includes(needle), `SKILL.md must name the backflow key ${needle}`);
    assert.ok(roleText.includes(needle), `ROLE.md must name the backflow key ${needle}`);
    assert.ok(qaText.includes(needle), `QA.md must name the backflow key ${needle}`);
  }
  assert.ok(roleText.includes('DEGRADED: trajectory-brief unavailable'), 'the trajectory degradation rule must survive');
  assert.ok(checklist.artifacts.includes('solution_cards_draft'), 'the optional fifth artifact must be declared');

  // The nine pre-existing hard checks all survive byte-for-byte as blocking, locked self checks.
  const survivorIds = [
    'exemplar_readonly', 'env_parameterized', 'skill_frontmatter_valid', 'business_card_compact',
    'golden_baseline_ready', 'trajectory_brief_consumed', 'improvement_backlog_ready',
    'profile_schema_strict', 'business_card_exemplar_digest',
  ];
  assert.equal(checklist.items.length, 11, 'PR-D2 adds exactly two checks to the existing nine');
  for (const id of survivorIds) {
    const item = checklist.items.find(entry => entry.id === id);
    assert.ok(item, `pre-existing hard check ${id} must survive PR-D2`);
    assert.equal(item.severity, 'must', `${id} stays a must`);
    assert.equal(item.locked, true, `${id} stays locked`);
    assert.equal(item.selfCheck, true, `${id} stays self-checked`);
  }
  // The two new dual-source checks block in both modes and carry provenance for the audit.
  for (const id of ['gate_evidence_consumed', 'distill_backflow_grounded']) {
    const item = checklist.items.find(entry => entry.id === id);
    assert.ok(item, `PR-D2 check ${id} must exist`);
    assert.equal(item.kind, 'self_and_qa', `${id} must be reviewed by both the role and QA`);
    assert.equal(item.severity, 'must', `${id} must block`);
    assert.equal(item.locked, true, `${id} must be locked`);
    assert.equal(item.selfCheck, true, `${id} must be self-checked`);
    assert.ok((item.source ?? '').includes('PR-D2'), `${id} needs PR-D2 provenance`);
  }
  const gateCheck = checklist.items.find(entry => entry.id === 'gate_evidence_consumed')!;
  assert.ok(gateCheck.rule.includes('DEGRADED: gate-evidence unavailable'), 'the gate check must name the degraded marker');
  assert.ok(gateCheck.rule.includes('reviewChains') && gateCheck.rule.includes('escalations') && gateCheck.rule.includes('orphans'),
    'the gate check must enumerate the review chains, escalations and orphans it reads');
  const backflowCheck = checklist.items.find(entry => entry.id === 'distill_backflow_grounded')!;
  for (const key of ['kind', 'layer', 'sourceRef', 'docs/solutions/README.md', 'golden-baseline.md']) {
    assert.ok(backflowCheck.rule.includes(key), `the backflow check must demand ${key}`);
  }
});
