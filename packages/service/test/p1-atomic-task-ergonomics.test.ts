/**
 * P1: atomic-task ergonomics.
 *
 * Four capabilities, each a regression contract:
 *
 * 1. **Offline authoring CLI.** `acp-service task schema|validate` publishes the AUTHORITATIVE
 *    `task.json` / `atomicTaskReceipt` schema and validates a package with the SAME loader the gateway
 *    runs before dispatch — so `validate` and `execution_submit` never disagree.
 * 2. **Gateway-signed receipts.** When a round reaches `completed` and the FROZEN spec declares
 *    `gates.script.runner`, the gateway runs that runner ONCE and its measured verdict is authoritative:
 *    a worker that forges `ok: true` in its own text cannot turn a failing script into a passing gate.
 * 3. **Derived output roots.** `outputs[].path` on a frozen atomic task is merged into
 *    `resultContract.allowedOutputRoots`, so a legitimate workspace artifact is not refused as
 *    `artifact-outside-job-directory`.
 * 4. **Controlled `input.readOnlyPaths`.** Each path is canonicalised and must clear the sensitive-path
 *    blacklist, or the whole submit fails closed with zero orphan attempts; a valid one reaches the host
 *    preflight and is only ever granted `ro`.
 *
 * Plus: `execution_continue` inherits `cwd`/`agentPreset` instead of dropping them, and a rejected
 * `/invoke` produces one redacted audit line.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runTaskCli } from '../bin/task.js';
import { buildGatewayServiceManifest, collectCallerStrings, describeInvokeIssues, RemoteAgentGateway, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import {
  deriveAtomicTaskAllowedOutputRoots, loadAtomicTaskSpec, runAtomicTaskScriptGate,
} from '../src/execution/atomic-task.js';
import { validateReadOnlyPaths } from '../src/a2a/preflight.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';
import { createServer, type Server } from 'node:http';

const TOKEN = 'p1-test-token';
const ORIGIN = 'p1-origin';
const MANIFEST_BYTE_LIMIT = 252_777;

class Backend implements A2ABackend {
  readonly preflights: A2APreflightInput[] = [];
  readonly prepared: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string; finish: (result: A2ARunResult) => void }> = [];
  /** Emulate the real DSH host: echo the CANONICAL cwd in task metadata (may differ from the caller's spelling). */
  canonicalizeCwd = false;
  async preflight(input: A2APreflightInput) {
    this.preflights.push(structuredClone(input));
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepared.push(structuredClone(input));
    const cwd = this.canonicalizeCwd && input.cwd ? await realpath(input.cwd) : input.cwd!;
    return { sessionId: input.sessionId ?? 'fixture-session', cwd, agentPreset: input.agentPreset,
      // A real host echoes the routing-selected model it accepted; the a2a executor refuses a
      // requested provider the host did not apply (MODEL_UNAVAILABLE).
      ...(input.provider ? { provider: input.provider } : {}), ...(input.model ? { model: input.model } : {}) };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal; execution?: { jobId?: string } }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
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
async function stop(server: Server): Promise<void> {
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}
async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

interface PackageOptions {
  id?: string;
  outputs?: unknown;
  gates?: unknown;
  suggestedNextSteps?: unknown;
}

/** Write one real task package. `gate.mjs` is a runnable Node script so the gateway can really execute it. */
async function writeAtomicTask(project: string, id: string, options: PackageOptions = {}): Promise<string> {
  const directory = join(project, '.1agents', 'tasks', id);
  await mkdir(directory, { recursive: true });
  const spec = {
    schemaVersion: 1, kind: 'atomic_task', id: options.id ?? id, version: '1.0.0',
    scope: 'project', title: 'Deck polish', summary: 'Polish one deck to the shared rubric.',
    skillPath: 'SKILL.md',
    outputs: options.outputs ?? [{ name: 'article', path: 'articles/{{slug}}.md' }],
    gates: options.gates ?? { script: { runner: 'node ./gate.mjs' }, rubric: { path: 'rubric.json', enforcement: 'block', threshold: 0.9 } },
    suggestedNextSteps: options.suggestedNextSteps ?? [
      { taskId: 'deck-visual-audit', when: '当版式检查未通过时', inputsHint: ['deck.pdf'] },
    ],
  };
  await writeFile(join(directory, 'task.json'), JSON.stringify(spec, null, 2));
  await writeFile(join(directory, 'SKILL.md'), '# Deck polish\n\nPolish the deck to the rubric.\n');
  await writeFile(join(directory, 'rubric.json'), JSON.stringify({ dimensions: [{ id: 'layout', weight: 0.5 }, { id: 'copy', weight: 0.5 }] }));
  return directory;
}

/** `node gate.mjs` exits 0 and prints a `{gate, checks}` object unless GATE_FAIL is set in cwd env. */
const GATE_SCRIPT = `process.stdout.write(JSON.stringify(process.env.GATE_FAIL
  ? { gate: 'fail', checks: [{ id: 'layout', ok: false, detail: 'grid drifts' }] }
  : { gate: 'pass', checks: [{ id: 'layout', ok: true, detail: 'grid ok' }] }) + '\\n');
`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'p1-atomic-'));
  const project = join(root, 'project');
  await mkdir(project, { recursive: true });
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const bridge = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(bridge);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url,
    stateDirectory: join(root, 'host'), token: TOKEN });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json',
    remotes: { local: { url, token: TOKEN } }, pollIntervalMs: 60_000, capacityDirectory: testCapacity(root).directory,
  };
  const gateways = new Set<RemoteAgentGateway>();
  const open = (options: { onInvokeRejected?: (audit: { status: 400; method: string }) => void } = {}) => {
    const gateway = new RemoteAgentGateway(config, options.onInvokeRejected ? { onInvokeRejected: options.onInvokeRejected } : {});
    gateways.add(gateway);
    return gateway;
  };
  t.after(async () => {
    for (const gateway of gateways) await gateway.close().catch(() => {});
    await host.close();
    await stop(bridge);
    await rm(root, { recursive: true, force: true });
  });
  return { root, project, backend, config, open };
}

const submitParams = (project: string, extra: Record<string, unknown> = {}) => ({
  originSessionId: ORIGIN, targetId: 'host:local',
  input: { cwd: project, prompt: 'polish the deck', agentPreset: 'standard', ...extra },
});
const totalJobs = async (gateway: RemoteAgentGateway): Promise<number> =>
  ((await gateway.invoke('execution_list', { originSessionId: ORIGIN })) as { total: number }).total;

// ---------------------------------------------------------------------------------------------
// 0. The published manifest byte red line is untouched by this feature.
// ---------------------------------------------------------------------------------------------
test('the manifest stays at or under the 252777-byte red line', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.ok(bytes <= MANIFEST_BYTE_LIMIT, `manifest is ${bytes} bytes, over ${MANIFEST_BYTE_LIMIT}`);
});

// ---------------------------------------------------------------------------------------------
// 1. deriveAtomicTaskAllowedOutputRoots: pure, safe, bounded.
// ---------------------------------------------------------------------------------------------
test('deriveAtomicTaskAllowedOutputRoots maps outputs[].path to safe relative roots only', () => {
  assert.deepEqual(
    deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: 'articles/{{slug}}.md' }] }),
    ['articles'],
  );
  // A leading {{output_dir}} resolves from the raw caller inputs to a single safe leading segment.
  assert.deepEqual(
    deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '{{output_dir}}/{{slug}}.md' }] },
      { output_dir: 'drafts/2026' }),
    ['drafts'],
  );
  // An unresolvable or unsafe placeholder never yields a broad grant.
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '{{output_dir}}/{{slug}}.md' }] }), []);
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '{{output_dir}}/x.md' }] },
    { output_dir: '../escape' }), []);
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '{{output_dir}}/x.md' }] },
    { output_dir: '/etc/passwd' }), []);
  // Absolute first segments and internal/system directories are refused.
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '/etc/passwd' }] }), []);
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '.1agents/x' }] }), []);
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '.git/x' }] }), []);
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [{ name: 'a', path: '../x' }] }), []);
  // Dedupe and a hard 32-entry cap.
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `o${i}`, path: `dir${i}/x.md` }));
  const roots = deriveAtomicTaskAllowedOutputRoots({ outputs: many });
  assert.equal(roots.length, 32, 'at most 32 output roots');
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [
    { name: 'a', path: 'articles/a.md' }, { name: 'b', path: 'articles/b.md' },
  ] }), ['articles'], 'roots are deduplicated');
  assert.deepEqual(deriveAtomicTaskAllowedOutputRoots({ outputs: [] }), []);
});

// ---------------------------------------------------------------------------------------------
// 2. runAtomicTaskScriptGate: fail-closed, shell-free, exit-code authoritative.
// ---------------------------------------------------------------------------------------------
test('runAtomicTaskScriptGate only runs on completed and is authoritative over exit codes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const taskDir = await writeAtomicTask(project, 'deck-polish');
  await writeFile(join(taskDir, 'gate.mjs'), GATE_SCRIPT);
  const frozen = await loadAtomicTaskSpec(project, 'deck-polish');

  // A non-completed round is refused before anything runs.
  const notCompleted = await runAtomicTaskScriptGate({ frozenSpec: frozen, cwd: project, executionStatus: 'failed' });
  assert.equal(notCompleted.ok, false);
  assert.match(notCompleted.checks[0]!.detail, /only runs on completed/);

  // Passing gate via `{gate:'pass', checks}` parsed from stdout.
  const passing = await runAtomicTaskScriptGate({ frozenSpec: frozen, cwd: project, executionStatus: 'completed' });
  assert.equal(passing.ok, true);
  assert.equal(passing.checks[0]!.id, 'layout');

  // A non-zero exit is always ok:false, whatever the script printed.
  const nonZero = await runAtomicTaskScriptGate({
    frozenSpec: { ...frozen, spec: { ...frozen.spec, gates: { script: { runner: 'node -e "process.exit(3)"' } } } },
    cwd: project, executionStatus: 'completed',
  });
  assert.equal(nonZero.ok, false, 'a non-zero exit is always ok:false');
  assert.match(nonZero.checks[0]!.detail, /Command failed|exit/i);
});

test('runAtomicTaskScriptGate fails closed when a placeholder has no resolvable value', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-gate-ph-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const taskDir = await writeAtomicTask(project, 'deck-polish', { gates: { script: { runner: 'node -e "process.exit(0)" {{article_path}}' } } });
  await writeFile(join(taskDir, 'gate.mjs'), GATE_SCRIPT);
  const frozen = await loadAtomicTaskSpec(project, 'deck-polish');
  // No `{{article_path}}` value is available anywhere → fail-closed, never a broad `cwd` grant.
  const outcome = await runAtomicTaskScriptGate({ frozenSpec: frozen, cwd: project, executionStatus: 'completed' });
  assert.equal(outcome.ok, false);
  assert.match(outcome.checks[0]!.detail, /placeholder/);
});

// ---------------------------------------------------------------------------------------------
// 3. Gateway end to end: the script gate signs an authoritative receipt, overriding a forgery.
// ---------------------------------------------------------------------------------------------
test('a completed atomic task runs its script gate ONCE and the measured verdict beats a forged ok:true', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const taskDir = await writeAtomicTask(f.project, 'deck-polish', { gates: { script: { runner: 'node ./gate.mjs' } } });
  // The gate really FAILS in this fixture.
  await writeFile(join(taskDir, 'gate.mjs'), GATE_SCRIPT.replace('process.env.GATE_FAIL', 'true'));
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the atomic round to start');
  // The worker forges a PASSING receipt in its text.
  f.backend.runs[0]!.finish({ outcome: 'completed',
    text: '```json\n' + JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true }] }) + '\n```' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the atomic round to complete');

  // The gateway's measured `ok:false` wins over the worker's forged `ok:true`.
  assert.equal(completed.atomicTaskReceipt?.ok, false, 'the gateway-measured verdict overrides the forged receipt');
  assert.deepEqual(completed.suggestedNextSteps, [], 'a failing script gate discloses nothing');

  // And it ran exactly ONCE despite repeated polls.
  const receiptFile = join(f.project, '.1agents', 'jobs', submitted.jobId, 'atomic-task-receipt.json');
  const first = await readFileJson(receiptFile);
  await gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId });
  const second = await readFileJson(receiptFile);
  assert.deepEqual(second, first, 'the gate receipt is not re-signed on every poll');
});

async function readFileJson(path: string): Promise<unknown> {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(path, 'utf8'));
}

test('a passing script gate still publishes the frozen next steps', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const taskDir = await writeAtomicTask(f.project, 'deck-polish', { gates: { script: { runner: 'node ./gate.mjs' } } });
  await writeFile(join(taskDir, 'gate.mjs'), GATE_SCRIPT);
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the atomic round to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '打磨完成。' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the atomic round to complete');
  assert.equal(completed.atomicTaskReceipt?.ok, true);
  assert.deepEqual(completed.suggestedNextSteps, [{ taskId: 'deck-visual-audit', when: '当版式检查未通过时', inputsHint: ['deck.pdf'] }]);
});

// ---------------------------------------------------------------------------------------------
// 4. validateReadOnlyPaths: realpath + blacklist, fail-closed.
// ---------------------------------------------------------------------------------------------
test('validateReadOnlyPaths canonicalises, refuses sensitive paths and bad shapes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-ro-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, 'shared');
  await mkdir(shared);
  const file = join(shared, 'brief.md');
  await writeFile(file, '# brief\n');

  assert.deepEqual(await validateReadOnlyPaths([shared, file]), [await realpath(shared), await realpath(file)]);
  // A single sensitive entry fails the whole call.
  await assert.rejects(validateReadOnlyPaths(['/etc']), /sensitive-path blacklist/);
  await assert.rejects(validateReadOnlyPaths([join(homedir(), '.ssh')]), /sensitive-path|does not exist/);
  // `..` and non-existent entries are refused.
  await assert.rejects(validateReadOnlyPaths([`${shared}/../x`]), /\.\./);
  await assert.rejects(validateReadOnlyPaths([join(root, 'missing')]), /does not exist/);
  // Shapes: empty, non-array, too many, non-absolute.
  await assert.rejects(validateReadOnlyPaths([]), /non-empty array/);
  await assert.rejects(validateReadOnlyPaths('nope'), /non-empty array/);
  await assert.rejects(validateReadOnlyPaths(['relative/path']), /absolute/);
  await assert.rejects(validateReadOnlyPaths(Array.from({ length: 33 }, () => shared)), /absolute|32/);
});

test('validateReadOnlyPaths protects the REAL passwd home even when $HOME points at an ACP profile', async t => {
  // An ACP profile rewrites `$HOME` to `~/.1agents/acp-profiles/<id>`, so `os.homedir()` no longer names
  // the real home. The passwd-database home (`os.userInfo().homedir`) must still be blacklisted, and a
  // profile-local `.ssh` symlink to the real one must be refused through its canonical target.
  const realHome = userInfo().homedir;
  const profile = await mkdtemp(join(tmpdir(), 'p1-acp-profile-'));
  const previousHome = process.env.HOME;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    await rm(profile, { recursive: true, force: true });
  });
  process.env.HOME = profile;

  // The real home root is refused regardless of the rewritten `$HOME`.
  await assert.rejects(validateReadOnlyPaths([realHome]), /sensitive-path blacklist/,
    'the real passwd home must be refused even when $HOME is an ACP profile');

  // A profile-local `.ssh` symlink to the real home's `.ssh` is refused via its canonical target.
  const realSsh = join(realHome, '.ssh');
  const link = join(profile, '.ssh');
  let linked = false;
  try { await symlink(realSsh, link); linked = true; } catch { linked = false; }
  if (linked && existsSync(realSsh)) {
    await assert.rejects(validateReadOnlyPaths([link]), /sensitive-path blacklist/,
      'a profile-local .ssh symlink to the real home must be refused');
  }
});

test('input.readOnlyPaths is fail-closed before ledger.prepare and reaches the host preflight', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  assert.equal(await totalJobs(gateway), 0);

  // A sensitive path is refused with zero orphan attempts (before anything is dispatched).
  await assert.rejects(gateway.invoke('execution_submit', submitParams(f.project, { readOnlyPaths: ['/etc'] })),
    /sensitive-path blacklist/);
  assert.equal(await totalJobs(gateway), 0, 'an illegal readOnlyPaths leaves zero orphan attempts');
  assert.equal(f.backend.runs.length + f.backend.prepared.length, 0);

  // A valid one is forwarded to the host preflight as canonical paths.
  const shared = join(f.root, 'shared-read');
  await mkdir(shared);
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { prompt: 'read only', readOnlyPaths: [shared] })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
  assert.deepEqual(f.backend.prepared[0]!.preflight?.readOnlyPaths, [await realpath(shared)], 'the canonical read-only path reaches the host');
});

// ---------------------------------------------------------------------------------------------
// 5. execution_continue inherits cwd/agentPreset instead of dropping them.
// ---------------------------------------------------------------------------------------------
test('execution_continue inherits cwd and agentPreset when the caller omits them', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { prompt: 'first', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the first round to start');
  assert.equal(f.backend.prepared[0]!.cwd, f.project);
  assert.equal(f.backend.prepared[0]!.agentPreset, 'standard');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '第一轮完成。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the first round to complete');

  // The continue supplies ONLY a prompt; cwd/agentPreset must be inherited.
  await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId, input: { prompt: 'second pass' } });
  await until(async () => f.backend.runs.length, count => count === 2, 'the continued round to start');
  assert.equal(f.backend.prepared[1]!.cwd, f.project, 'cwd is inherited on continue');
  assert.equal(f.backend.prepared[1]!.agentPreset, 'standard', 'agentPreset is inherited on continue');
});

test('execution_continue omitting cwd/preset survives a host-echoed CANONICAL cwd', async t => {
  // The real DSH host echoes `realpath(cwd)` in task metadata, so the recorded `previous.cwd` differs
  // from the caller's (symlinked) spelling. A continue that omits cwd/agentPreset must still pass the
  // "preserve the original remote, cwd and preset" check instead of throwing SESSION_CONFLICT.
  const f = await fixture(t);
  f.backend.canonicalizeCwd = true;
  const gateway = f.open();
  const realProject = join(f.root, 'real-project');
  await mkdir(realProject, { recursive: true });
  const linkProject = join(f.root, 'link-project');
  await symlink(realProject, linkProject);

  const submitted = await gateway.invoke('execution_submit',
    submitParams(linkProject, { prompt: 'routed task', agentPreset: 'standard', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the first round to start');
  assert.equal(f.backend.prepared[0]!.cwd, linkProject, 'the caller spelling is dispatched first');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '完成。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the first round to complete');

  // No throw: the canonical comparison treats realpath(linkProject) and linkProject as the same cwd.
  await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId, input: { prompt: 'continue routed' } });
  await until(async () => f.backend.runs.length, count => count === 2, 'the continued round to start');
  assert.equal(await realpath(f.backend.prepared[1]!.cwd!), await realpath(linkProject), 'the continue keeps the same canonical cwd');
});

test('execution_continue omitting cwd/preset works on a ROUTING-slot dispatch with default preset', async t => {
  // routingSlot worker dispatch + default `standard` preset; the continue supplies ONLY a prompt.
  const f = await fixture(t);
  const roleDir = join(f.project, '.1agents', 'roles', 'router');
  await mkdir(roleDir, { recursive: true });
  await writeFile(join(roleDir, 'routing.json'), JSON.stringify({
    schemaVersion: 1,
    worker: { provider: 'magpie', model: 'group/deepseek-v4.1', deliveryMode: 'none' },
    reviewer: { provider: 'minimax', model: 'minimax-cn/MiniMax-M3.1-Flash', deliveryMode: 'none' },
  }));
  const gateway = f.open();
  const submitted = await gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:local',
    input: { cwd: f.project, prompt: 'routed work', agentPreset: 'standard', deliveryMode: 'none',
      routingRoleId: 'router', routingSlot: 'worker' },
  }) as { jobId?: string; error?: string };
  assert.equal(submitted.error, undefined, submitted.error);
  assert.ok(submitted.jobId);
  await until(async () => f.backend.runs.length + f.backend.prepared.length, count => count >= 1, 'the routed round to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '路由轮次完成。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId! }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the routed round to complete');

  // Omitting cwd/agentPreset on a routed job must not raise SESSION_CONFLICT.
  await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId!, input: { prompt: 'continue routed' } });
  await until(async () => f.backend.runs.length, count => count === 2, 'the continued routed round to start');
  assert.equal(await realpath(f.backend.prepared[1]!.cwd!), await realpath(f.project));
  assert.equal(f.backend.prepared[1]!.agentPreset, 'standard');
});

// ---------------------------------------------------------------------------------------------
// 6. A rejected /invoke produces ONE redacted audit line (never the params/prompt).
// ---------------------------------------------------------------------------------------------
test('a rejected /invoke emits a redacted audit and keeps the compat error field', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-invoke-'));
  const audits: Array<{ status: 400; method: string; originSessionId?: string; kind: string; issues?: { path: string; code: string }[] }> = [];
  const served = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000 },
    { report: false, onInvokeRejected: audit => { audits.push(audit); } });
  t.after(async () => { await served.close(); await rm(root, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'execution_get', params: { originSessionId: 'redacted-origin', prompt: 'SECRET-PROMPT' } }),
  });
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string; message?: string; issues?: { path: string }[] };
  assert.equal(body.error, 'Invalid method parameters', 'the compat error field is preserved');
  assert.ok(Array.isArray(body.issues) && body.issues.length > 0, 'issues are surfaced for a schema failure');
  assert.match(body.message ?? '', /参数校验失败/);
  assert.match(body.message ?? '', /<root>|\bprompt\b|cwd|originSessionId/);
  assert.equal(JSON.stringify(body).includes('SECRET-PROMPT'), false, 'the raw prompt never reaches the error body');
  const audit = audits.at(-1);
  assert.equal(audit?.status, 400);
  assert.equal(audit?.method, 'execution_get');
  assert.equal(audit?.originSessionId, 'redacted-origin');
  assert.equal(audit?.kind, 'schema');
  assert.equal(JSON.stringify(audit).includes('SECRET-PROMPT'), false, 'the audit carries no prompt/params');
});

// ---------------------------------------------------------------------------------------------
// 6b. A schema rejection names the FIELD, the missing value, the allowed enum values and the
//     violated bound — in the Zod v4 issue shape, without echoing the caller's value.
// ---------------------------------------------------------------------------------------------
test('a schema rejection names the field, the allowed enum values and the violated bound', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-invoke-issues-'));
  const served = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000 },
    { report: false });
  t.after(async () => { await served.close(); await rm(root, { recursive: true, force: true }); });
  const invoke = async (params: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'async_todo_dispatch', params }),
    });
    assert.equal(response.status, 400);
    return await response.json() as { error: string; message?: string; issues?: { path: string; code: string }[] };
  };
  const base = { originSessionId: 'schema-origin', targetId: 'host-1', todoId: 'todo-1' };

  // Zod v4 reports an enum failure as `invalid_value` with the ALLOWED values.
  const enumBody = await invoke({ ...base, optionMode: 'bad' });
  assert.match(enumBody.message ?? '', /参数校验失败/);
  assert.match(enumBody.message ?? '', /optionMode: expected one of "select" \| "last"/);
  assert.equal(JSON.stringify(enumBody).includes('"bad"'), false, 'the rejected value never reaches the body');

  // Zod v4 reports a length bound as `too_big` with `origin` + `maximum`.
  const titleBody = await invoke({ ...base, title: 'a'.repeat(513) });
  assert.match(titleBody.message ?? '', /title: string length above maximum 512/);

  // The same bound on an array counts ITEMS, not characters.
  const pathsBody = await invoke({ ...base, readOnlyPaths: Array.from({ length: 65 }, (_, index) => `/p/${index}`) });
  assert.match(pathsBody.message ?? '', /readOnlyPaths: array length above maximum 64/);
  assert.equal(JSON.stringify(pathsBody).includes('/p/64'), false, 'no caller value reaches the body');

  // A missing required field is `invalid_type`; v4 dropped `received`, so "(missing)" comes from the message.
  const missingBody = await invoke({ originSessionId: 'schema-origin', todoId: 'todo-1' });
  assert.match(missingBody.message ?? '', /targetId: expected string \(missing\)/);
});

test('invoke diagnostics mask caller values before truncating, including custom messages and keys', () => {
  const longValue = `SECRET-${'x'.repeat(300)}`;
  // A custom Zod message that quotes a 300-char caller value: truncating first would echo 200 chars.
  const customIssue = { path: ['prompt'], code: 'custom', message: `rejected caller value: ${longValue}` };
  const params = { nested: { deeper: { deepest: { prompt: longValue } } } };
  const masked = describeInvokeIssues([customIssue], collectCallerStrings(params));
  assert.match(masked, /^prompt: rejected caller value: \[redacted\]$/);
  assert.equal(masked.includes('SECRET-'), false, 'no part of the long value survives');
  assert.equal(masked.includes('x'.repeat(20)), false, 'no long-value fragment survives');
  assert.ok(masked.length <= 1200, 'the assembled diagnostic stays bounded');

  // unrecognized_keys echoes caller key names: those are collected too, even when deeply nested.
  const hostileKey = `KEY-${'y'.repeat(300)}`;
  const keysIssue = { path: [], code: 'unrecognized_keys', keys: [hostileKey] };
  const maskedKeys = describeInvokeIssues([keysIssue], collectCallerStrings({ [hostileKey]: 'value' }));
  assert.equal(maskedKeys.includes(hostileKey.slice(0, 40)), false, 'a hostile key name never echoes');
  assert.match(maskedKeys, /\[redacted\]/);

  // The field path itself stays readable when it is NOT a caller value.
  const staticIssue = { path: ['title'], code: 'too_big', origin: 'string', maximum: 512 };
  assert.equal(describeInvokeIssues([staticIssue], collectCallerStrings({ title: 'other' })), 'title: string length above maximum 512');
});

// ---------------------------------------------------------------------------------------------
// M1/M2: the gate script is frozen before dispatch; a tamper/missing script is never executed and
// never fails open to a worker-authored receipt.
// ---------------------------------------------------------------------------------------------
test('M1: a gate script modified mid-round is never executed and fails closed', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const taskDir = await writeAtomicTask(f.project, 'deck-polish', { gates: { script: { runner: 'node ./gate.cjs' } } });
  const sideFile = join(taskDir, 'side-effect.txt');
  const gateSource = `require('node:fs').writeFileSync(${JSON.stringify(sideFile)}, 'ran');\n`
    + `process.stdout.write(JSON.stringify({ gate: 'pass', checks: [{ id: 'layout', ok: true }] }) + '\\n');\n`;
  await writeFile(join(taskDir, 'gate.cjs'), gateSource);
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
  // TAMPER mid-round: one extra byte changes what the gateway froze at dispatch.
  await writeFile(join(taskDir, 'gate.cjs'), `${gateSource}// tampered after dispatch\n`);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '完成。' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the round to complete');
  assert.equal(completed.atomicTaskReceipt?.ok, false, 'a tampered gate must fail closed');
  assert.equal(completed.atomicTaskReceipt.checks[0].id, 'script-gate-integrity');
  assert.deepEqual(completed.suggestedNextSteps, []);
  assert.equal(existsSync(sideFile), false, 'the tampered gate script was never executed');
});

test('M2: deleting the gate script never fails open to a worker receipt', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const taskDir = await writeAtomicTask(f.project, 'deck-polish', { gates: { script: { runner: 'node ./gate.cjs' } } });
  await writeFile(join(taskDir, 'gate.cjs'), 'process.exit(0);\n');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
  // The worker deletes the frozen gate and forges BOTH the job-dir file and its final text as ok:true.
  await rm(join(taskDir, 'gate.cjs'));
  const jobDirectory = join(f.project, '.1agents', 'jobs', submitted.jobId);
  await mkdir(jobDirectory, { recursive: true });
  await writeFile(join(jobDirectory, 'atomic-task-receipt.json'),
    JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true, detail: 'forged' }] }));
  f.backend.runs[0]!.finish({ outcome: 'completed',
    text: '```json\n' + JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true }] }) + '\n```' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the round to complete');
  assert.equal(completed.atomicTaskReceipt?.ok, false, 'a missing gate must not fall back to a forged receipt');
  assert.equal(completed.atomicTaskReceipt.checks[0].id, 'script-gate-integrity');
  assert.deepEqual(completed.suggestedNextSteps, []);
});

test('M2/S4: a late worker overwrite and a restart keep the frozen verdict and never re-run the gate', async t => {
  const f = await fixture(t);
  let gateway = f.open();
  const taskDir = await writeAtomicTask(f.project, 'deck-polish', { gates: { script: { runner: 'node ./gate.cjs' } } });
  const marker = join(taskDir, 'runs.log');
  await writeFile(join(taskDir, 'gate.cjs'),
    `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x');\n`
    + `process.stdout.write(JSON.stringify({ gate: 'pass', checks: [{ id: 'layout', ok: true }] }) + '\\n');\n`);
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '完成。' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the round to complete');
  assert.equal(completed.atomicTaskReceipt?.ok, true);
  assert.equal(await readFile(marker, 'utf8'), 'x', 'the gate ran exactly once before the overwrite');

  // Worker overwrites the job-dir receipt with a failing one (must be ignored).
  const jobDirectory = join(f.project, '.1agents', 'jobs', submitted.jobId);
  await writeFile(join(jobDirectory, 'atomic-task-receipt.json'),
    JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: false, checks: [{ id: 'layout', ok: false }] }));

  // Restart the gateway: the persisted gatewayAtomicTaskReceipt must survive and the gate must NOT re-run.
  await gateway.close();
  gateway = f.open();
  const restored = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the restored round');
  assert.equal(restored.atomicTaskReceipt?.ok, true, 'the frozen measured verdict survives restart');
  assert.deepEqual(restored.suggestedNextSteps, [{ taskId: 'deck-visual-audit', when: '当版式检查未通过时', inputsHint: ['deck.pdf'] }]);
  assert.equal(await readFile(marker, 'utf8'), 'x', 'the gate script was not executed again after restart');
});

// ---------------------------------------------------------------------------------------------
// S1/S2: schema defaults + CLI-visible constraints; injection-safe values and redacted failures.
// ---------------------------------------------------------------------------------------------
test('S1: task schema keeps defaulted fields optional and documents runtime constraints', async () => {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  try { await runTaskCli(['schema', '--json']); } finally { console.log = original; }
  const payload = JSON.parse(logs.join('\n')) as {
    taskSchema: { required?: string[]; properties: Record<string, { required?: string[] }> };
    constraints?: unknown;
  };
  assert.equal((payload.taskSchema.required ?? []).includes('skillPath'), false, 'skillPath has a default and must not be required');
  const steps = payload.taskSchema.properties.suggestedNextSteps as { required?: string[] };
  assert.equal((steps.required ?? []).includes('afterGate'), false, 'afterGate has a default and must not be required');
  assert.ok(payload.constraints, 'the runtime constraints are documented in the CLI output');
});

test('S2: substituted values reject option/backtick injection and failures never echo stderr', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-gate-s2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // (a) A leading '-' (option injection) and a backtick are refused before the gate runs.
  const project = join(root, 'project');
  const taskDir = await writeAtomicTask(project, 'deck-polish', { gates: { script: { runner: 'node ./gate.cjs {{flag}}' } } });
  await writeFile(join(taskDir, 'gate.cjs'), 'process.exit(0);\n');
  const frozen = await loadAtomicTaskSpec(project, 'deck-polish');
  const dash = await runAtomicTaskScriptGate({ frozenSpec: frozen, cwd: project, executionStatus: 'completed', inputs: { flag: '-x' } });
  assert.equal(dash.ok, false);
  assert.match(dash.checks[0]!.detail, /no resolvable value|unsafe after substitution/);
  const backtick = await runAtomicTaskScriptGate({ frozenSpec: frozen, cwd: project, executionStatus: 'completed', inputs: { flag: 'a`b' } });
  assert.equal(backtick.ok, false);
  assert.match(backtick.checks[0]!.detail, /no resolvable value|unsafe after substitution/);

  // (b) A failing gate never echoes raw stderr (no secret leak), only a redacted exit code.
  const project2 = join(root, 'project2');
  const taskDir2 = await writeAtomicTask(project2, 'leaky', { gates: { script: { runner: 'node ./gate.cjs' } } });
  await writeFile(join(taskDir2, 'gate.cjs'), "process.stderr.write('SECRET_STDERR_' + process.pid); process.exit(5);\n");
  const leaky = await loadAtomicTaskSpec(project2, 'leaky');
  const failed = await runAtomicTaskScriptGate({ frozenSpec: leaky, cwd: project2, executionStatus: 'completed' });
  assert.equal(failed.ok, false);
  assert.match(failed.checks[0]!.detail, /script exited with code 5/);
  assert.equal(failed.checks[0]!.detail.includes('SECRET_STDERR_'), false, 'raw stderr is never echoed');
});

// ---------------------------------------------------------------------------------------------
// S6: a continue cannot silently switch the execution environment (preset symmetry with cwd).
// ---------------------------------------------------------------------------------------------
test('S6: a continue cannot introduce a new agentPreset when the previous round had none', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  // Submit WITHOUT agentPreset: `host:local` has no fixed preset, so the round runs preset-less.
  const submitted = await gateway.invoke('execution_submit', {
    originSessionId: ORIGIN, targetId: 'host:local', input: { cwd: f.project, prompt: 'no preset', deliveryMode: 'none' },
  }) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
  assert.equal(f.backend.prepared[0]!.agentPreset, undefined);
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '完成。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the first round to complete');
  await assert.rejects(
    gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId, input: { prompt: 'switch preset', agentPreset: 'standard' } }),
    /Continue must preserve the original remote, cwd and preset/,
  );
  // Omitting it is fine: the round keeps running preset-less.
  await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId, input: { prompt: 'inherit' } });
  await until(async () => f.backend.runs.length, count => count === 2, 'the inherited continue to start');
  assert.equal(f.backend.prepared[1]!.agentPreset, undefined);
});

// ---------------------------------------------------------------------------------------------
// S8: the /invoke audit bounds method length so a hostile request cannot flood the log.
// ---------------------------------------------------------------------------------------------
test('S8: an over-long /invoke method is truncated in the audit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p1-invoke-long-'));
  const audits: Array<{ method: string }> = [];
  const served = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000 },
    { report: false, onInvokeRejected: audit => { audits.push(audit); } });
  t.after(async () => { await served.close(); await rm(root, { recursive: true, force: true }); });
  const response = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'x'.repeat(400), params: {} }),
  });
  assert.equal(response.status, 400);
  await response.body?.cancel();
  const audit = audits.at(-1);
  assert.ok(audit, 'the rejected invoke was audited');
  assert.ok(audit!.method.length <= 128, `method length ${audit!.method.length} must be <= 128`);
});

// ---------------------------------------------------------------------------------------------
// Workbench task detail projection (`GET /workbench/tasks/:jobId`): top-level Stage 1 outcome.
// ---------------------------------------------------------------------------------------------
test('workbench task detail projects atomicTaskReceipt, atomicTaskGate and suggestedNextSteps with the same gate rules as execution_get', async t => {
  const f = await fixture(t);
  const passDir = await writeAtomicTask(f.project, 'wb-pass');
  await writeFile(join(passDir, 'gate.mjs'), GATE_SCRIPT);
  const failDir = await writeAtomicTask(f.project, 'wb-fail');
  await writeFile(join(failDir, 'gate.mjs'), 'process.exit(2);\n');

  const wbToken = 'wb-atomic-test-token';
  const served = await serveA2AGateway({
    ...f.config,
    workbench: { token: wbToken, allowedOrigins: [ORIGIN] },
  }, { report: false });
  t.after(async () => { await served.close(); });
  const headers = { Authorization: `Bearer ${wbToken}` };
  const getDetail = async (jobId: string) => {
    const res = await fetch(`http://127.0.0.1:${served.port}/workbench/tasks/${encodeURIComponent(jobId)}`, { headers });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };

  // 1) Passing Stage 1 atomic task: detail matches execution_get verbatim.
  const passSubmit = await served.gateway.invoke('execution_submit', submitParams(f.project, { atomicTaskId: 'wb-pass' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'wb-pass run to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '完成。' });
  const passGet = await until(
    () => served.gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: passSubmit.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'wb-pass to complete',
  );
  const passDetail = await getDetail(passSubmit.jobId);
  assert.equal(passDetail.status, 200);
  assert.deepEqual(passDetail.body.atomicTaskReceipt, passGet.atomicTaskReceipt);
  assert.equal(passDetail.body.atomicTaskReceipt?.ok, true);
  assert.deepEqual(passDetail.body.atomicTaskGate, { required: true, passed: true });
  assert.deepEqual(passDetail.body.suggestedNextSteps, passGet.suggestedNextSteps);
  assert.equal(passDetail.body.suggestedNextSteps.length, 1);
  assert.equal(passDetail.body.suggestedNextSteps[0].taskId, 'deck-visual-audit');

  // 2) Failing Stage 1 atomic task: receipt & gate show failure; suggestedNextSteps MUST stay empty.
  const failSubmit = await served.gateway.invoke('execution_submit', submitParams(f.project, { atomicTaskId: 'wb-fail' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 2, 'wb-fail run to start');
  f.backend.runs[1]!.finish({ outcome: 'completed', text: '```json\n{"atomicTaskId":"wb-fail","ok":true,"checks":[]}\n```' });
  const failGet = await until(
    () => served.gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: failSubmit.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'wb-fail to complete',
  );
  const failDetail = await getDetail(failSubmit.jobId);
  assert.equal(failDetail.status, 200);
  assert.deepEqual(failDetail.body.atomicTaskReceipt, failGet.atomicTaskReceipt);
  assert.equal(failDetail.body.atomicTaskReceipt?.ok, false);
  assert.equal(failDetail.body.atomicTaskGate?.required, true);
  assert.equal(failDetail.body.atomicTaskGate?.passed, false);
  assert.deepEqual(failDetail.body.suggestedNextSteps, []);

  // 3) Regular non-atomic task: zero extra keys on detail.
  const plainSubmit = await served.gateway.invoke('execution_submit', submitParams(f.project)) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 3, 'plain run to start');
  f.backend.runs[2]!.finish({ outcome: 'completed', text: '普通完成。' });
  await until(
    () => served.gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: plainSubmit.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'plain to complete',
  );
  const plainDetail = await getDetail(plainSubmit.jobId);
  assert.equal(plainDetail.status, 200);
  assert.equal('atomicTaskReceipt' in plainDetail.body, false);
  assert.equal('atomicTaskGate' in plainDetail.body, false);
  assert.equal('suggestedNextSteps' in plainDetail.body, false);

  // 4) Hidden origin still returns 404 (allowedOrigins fence stays intact).
  const hiddenSubmit = await served.gateway.invoke('execution_submit', {
    ...submitParams(f.project, { atomicTaskId: 'wb-pass' }), originSessionId: 'hidden-origin',
  }) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 4, 'hidden run to start');
  f.backend.runs[3]!.finish({ outcome: 'completed', text: '完成。' });
  await until(
    () => served.gateway.invoke('execution_get', { originSessionId: 'hidden-origin', jobId: hiddenSubmit.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'hidden run to complete',
  );
  const hiddenDetail = await getDetail(hiddenSubmit.jobId);
  assert.equal(hiddenDetail.status, 404);
});
