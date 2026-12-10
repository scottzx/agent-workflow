/**
 * P0: `input.sandboxMode: "read-only"` pass-through and Stage-1 atomic tasks
 * (`<cwd>/.1agents/tasks/<atomicTaskId>/task.json`).
 *
 * Every case drives the real gateway, a real A2A host and real task packages on disk. The two promises
 * that matter are regression contracts with the ledger:
 *
 * 1. **Fail-closed before `ledger.prepare`.** An illegal `sandboxMode` or `atomicTaskId` (path escape,
 *    symlinked package, missing/invalid/mismatched `task.json`, more than three next steps) must leave
 *    `execution_list` exactly as it was — zero orphan attempts, nothing dispatched.
 * 2. **Gated progressive disclosure.** `suggestedNextSteps` is derived ONLY from the spec frozen before
 *    dispatch, only when the round completed with `atomicTaskReceipt.ok === true`, and never from text
 *    the worker wrote into its own receipt. The terminal notice renders the gateway's authoritative
 *    `atomicTaskGate`, so a failed round carrying a worker-authored `ok: true` still says 未通过.
 * 3. **Continue inherits, never re-supplies.** The contract frozen at the first dispatch reaches the
 *    next round through the gateway's internal inheritance channel; a caller-authored `input.atomicTask`
 *    (or a new `atomicTaskId`) on `execution_continue` is refused with zero orphan attempts.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildGatewayServiceManifest, RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { formatNotice, type RemoteAgentNotice } from '../src/a2a/notices.js';
import { createA2AServer } from '../src/a2a/server.js';
import {
  collectAtomicTaskReceipt, loadAtomicTaskSpec, resolveAtomicTaskOutcome,
} from '../src/execution/atomic-task.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

const TOKEN = 'p0-atomic-fixture';
const ORIGIN = 'p0-origin';
/** The P0 `/manifest` red line: `buildGatewayServiceManifest(36814)` must stay at or under this. */
const MANIFEST_BYTE_LIMIT = 251_808;

/** The three frozen next steps every passing atomic task in this file publishes. */
const PUBLISHED_STEPS = [
  { taskId: 'deck-visual-audit', when: '当版式检查未通过时', inputsHint: ['deck.pdf'] },
  { taskId: 'deck-copy-edit', when: '当文案需要压缩时' },
  { taskId: 'deck-handoff', when: '当两项检查都通过后' },
];
/** The same steps as an author writes them (`afterGate` is authoring-only and never published). */
const AUTHORED_STEPS = PUBLISHED_STEPS.map(step => ({ ...step, afterGate: 'pass' as const }));

class Backend implements A2ABackend {
  readonly preflights: A2APreflightInput[] = [];
  /** Every admission the host really received: `sandboxMode` is what the gateway actually narrowed. */
  readonly prepared: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string; jobId?: string; finish: (result: A2ARunResult) => void }> = [];
  async preflight(input: A2APreflightInput) {
    this.preflights.push(structuredClone(input));
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepared.push(structuredClone(input));
    return { sessionId: input.sessionId ?? 'fixture-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: {
    signal: AbortSignal; execution?: { jobId?: string };
  }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, ...(options.execution?.jobId ? { jobId: options.execution.jobId } : {}),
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
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

interface PackageOptions {
  id?: string;
  version?: string;
  nextSteps?: unknown;
  suggestedNextSteps?: unknown;
  gates?: unknown;
  skillPath?: string;
}

/**
 * Write one real task package. The defaults are the healthy case: a script gate that requires a receipt,
 * a blocking rubric, and three authored next steps.
 */
async function writeAtomicTask(project: string, id: string, options: PackageOptions = {}): Promise<void> {
  const directory = join(project, '.1agents', 'tasks', id);
  await mkdir(directory, { recursive: true });
  const spec = {
    schemaVersion: 1, kind: 'atomic_task', id: options.id ?? id, version: options.version ?? '1.0.0',
    scope: 'project', title: 'Deck polish', summary: 'Polish one deck to the shared rubric.',
    skillPath: options.skillPath ?? 'SKILL.md',
    gates: options.gates ?? { script: { runner: 'node scripts/check.mjs' },
      rubric: { path: 'rubric.json', enforcement: 'block', threshold: 0.9 } },
    suggestedNextSteps: options.suggestedNextSteps ?? AUTHORED_STEPS,
    ...(options.nextSteps !== undefined ? { nextSteps: options.nextSteps } : {}),
  };
  await writeFile(join(directory, 'task.json'), JSON.stringify(spec, null, 2));
  await writeFile(join(directory, 'SKILL.md'), '# Deck polish\n\nPolish the deck to the rubric.\n');
  await writeFile(join(directory, 'rubric.json'), JSON.stringify({ dimensions: [{ id: 'layout', weight: 0.5 }, { id: 'copy', weight: 0.5 }] }));
}

async function fixture(t: TestContext, options: { storageBackend?: 'json' | 'sqlite' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'p0-atomic-'));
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
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: options.storageBackend ?? 'json',
    remotes: { local: { url, token: TOKEN } }, pollIntervalMs: 60_000, capacityDirectory: testCapacity(root).directory,
  };
  const gateways = new Set<RemoteAgentGateway>();
  const open = (): RemoteAgentGateway => {
    const gateway = new RemoteAgentGateway(config);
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
  originSessionId: ORIGIN, targetId: 'legacy:local',
  input: { cwd: project, prompt: 'polish the deck', agentPreset: 'standard', ...extra },
});
const totalJobs = async (gateway: RemoteAgentGateway): Promise<number> =>
  ((await gateway.invoke('execution_list', { originSessionId: ORIGIN })) as { total: number }).total;
const noticesFor = async (gateway: RemoteAgentGateway): Promise<RemoteAgentNotice[]> =>
  ((await gateway.invoke('remote_agent_inbox', { originSessionId: ORIGIN })) as { notices: RemoteAgentNotice[] }).notices;

const receiptBlock = (id: string, extra: Record<string, unknown> = {}): string =>
  '```json\n' + JSON.stringify({ schemaVersion: 1, atomicTaskId: id, ok: true,
    checks: [{ id: 'layout', ok: true, detail: 'grid verified' }, { id: 'copy', ok: true, detail: 'copy tightened' }],
    ...extra }) + '\n```';

// ---------------------------------------------------------------------------------------------
// 1. The published manifest byte budget (the P0 red line).
// ---------------------------------------------------------------------------------------------
test('the published manifest stays at or under the 251808-byte P0 red line', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.ok(bytes <= MANIFEST_BYTE_LIMIT, `manifest is ${bytes} bytes, over the ${MANIFEST_BYTE_LIMIT}-byte P0 red line`);
  // Both new dispatch inputs hang off the already-open `input` record: no top-level schema grew.
  const submit = buildGatewayServiceManifest(36814).methods!.execution_submit as unknown as {
    parameters: { properties: Record<string, { type?: unknown }>; required?: string[] } };
  assert.equal(submit.parameters.properties.input!.type, 'object');
  assert.deepEqual([...(submit.parameters.required ?? [])].sort(), ['input', 'originSessionId', 'targetId']);
  assert.equal('sandboxMode' in submit.parameters.properties, false, 'the sandbox input hangs off input, not the top level');
  assert.equal('atomicTaskId' in submit.parameters.properties, false, 'the atomic task input hangs off input, not the top level');
});

// ---------------------------------------------------------------------------------------------
// 2. `input.sandboxMode: "read-only"` is forwarded as a host-enforced sandbox.
// ---------------------------------------------------------------------------------------------
test('input.sandboxMode "read-only" reaches the host as metadata sandboxMode and narrows the prompt', async t => {
  const f = await fixture(t);
  const gateway = f.open();

  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { sandboxMode: 'read-only' })) as { error?: string; jobId: string };
  assert.equal(submitted.error, undefined, submitted.error);
  await until(async () => f.backend.runs.length, count => count >= 1, 'the read-only round to start');
  assert.equal(f.backend.prepared[0]!.sandboxMode, 'read-only', 'the caller-declared sandbox is not dropped');
  assert.match(f.backend.runs[0]!.prompt, /\[Sandbox constraint: read-only; do not modify repository files, commit, or push\.\]/);
  assert.equal(f.backend.runs[0]!.prompt.includes('sandboxMode'), false, 'the governance field never travels as input text');

  // A caller that declares nothing is neither narrowed nor widened.
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '已审阅，未改动任何文件。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the read-only round to complete');
  await gateway.invoke('execution_submit', submitParams(f.project, { prompt: 'write the file' }));
  await until(async () => f.backend.runs.length, count => count === 2, 'the second round to start');
  assert.equal(f.backend.prepared[1]!.sandboxMode, undefined);
  assert.equal(f.backend.runs[1]!.prompt.includes('Sandbox constraint'), false);

  // And it survives a continue round without becoming writable.
  const continued = await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId, input: { prompt: 'one more pass' } }) as { attemptId: string };
  assert.ok(continued.attemptId);
  await until(async () => f.backend.runs.length, count => count === 3, 'the continued round to start');
  assert.equal(f.backend.prepared[2]!.sandboxMode, 'read-only', 'a read-only job stays read-only when continued');
});

// ---------------------------------------------------------------------------------------------
// 3. Fail-closed: illegal sandboxMode / atomicTaskId leaves zero orphan attempts.
// ---------------------------------------------------------------------------------------------
test('an illegal sandboxMode is refused before ledger.prepare, leaving zero orphan attempts', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  assert.equal(await totalJobs(gateway), 0);

  for (const value of ['workspace-write', 'none', true, 1]) {
    await assert.rejects(gateway.invoke('execution_submit', submitParams(f.project, { sandboxMode: value })),
      /input\.sandboxMode must be "read-only"/, `sandboxMode ${JSON.stringify(value)} must fail closed`);
  }
  assert.equal(await totalJobs(gateway), 0, 'no attempt was persisted');
  assert.equal(f.backend.runs.length + f.backend.prepared.length, 0, 'nothing was dispatched or admitted');
});

test('an unsafe or broken input.atomicTaskId is refused before ledger.prepare, leaving zero orphan attempts', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const tasks = join(f.project, '.1agents', 'tasks');
  await writeAtomicTask(f.project, 'deck-polish');

  // A package name that is really a symlink out of the tasks root.
  const outside = join(f.root, 'outside-package');
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(tasks, 'linked-package'));
  // A real package whose task.json is a symlink out of the tasks root.
  await writeAtomicTask(f.project, 'linked-spec');
  const escaped = join(f.root, 'escaped-task.json');
  await writeFile(escaped, JSON.stringify({ schemaVersion: 1, kind: 'atomic_task', id: 'linked-spec', version: '1.0.0' }));
  await rm(join(tasks, 'linked-spec', 'task.json'));
  await symlink(escaped, join(tasks, 'linked-spec', 'task.json'));
  // A package that exists but has no task.json, and one whose id disagrees with its directory.
  await mkdir(join(tasks, 'empty-package'), { recursive: true });
  await writeAtomicTask(f.project, 'mismatched-id', { id: 'some-other-task' });
  // Four next steps, and both spellings at once, are both refused by the spec contract.
  await writeAtomicTask(f.project, 'too-many-steps', { suggestedNextSteps: [...AUTHORED_STEPS, { taskId: 'one-more', when: 'never' }] });
  await writeAtomicTask(f.project, 'both-spellings', { nextSteps: AUTHORED_STEPS.slice(0, 1) });
  // A `task.json` above the 64 KiB bound is refused by size, before it is ever parsed.
  await writeAtomicTask(f.project, 'oversized-spec');
  await writeFile(join(tasks, 'oversized-spec', 'task.json'), JSON.stringify({ schemaVersion: 1, kind: 'atomic_task',
    id: 'oversized-spec', version: '1.0.0', padding: 'x'.repeat(70 * 1024) }));
  // A `skillPath` that is really a symlink out of the tasks root.
  await writeAtomicTask(f.project, 'linked-skill');
  await writeFile(join(f.root, 'outside-skill.md'), '# outside the task package\n');
  await rm(join(tasks, 'linked-skill', 'SKILL.md'));
  await symlink(join(f.root, 'outside-skill.md'), join(tasks, 'linked-skill', 'SKILL.md'));

  const cases: Array<[string, unknown, RegExp]> = [
    ['parent traversal', '../etc', /atomicTaskId must match/],
    ['nested path', 'a/b', /atomicTaskId must match/],
    ['absolute path', '/tmp/task', /atomicTaskId must match/],
    ['unknown package', 'no-such-task', /Atomic task package does not exist/],
    ['symlinked package', 'linked-package', /escapes .*symlink escape refused/],
    ['symlinked task.json', 'linked-spec', /task\.json escapes .*symlink escape refused/],
    ['missing task.json', 'empty-package', /Atomic task spec empty-package\/task\.json does not exist/],
    ['oversized task.json', 'oversized-spec', /task\.json exceeds 65536 bytes/],
    ['symlinked skillPath', 'linked-skill', /skill file .*symlink escape refused/],
    ['id mismatch', 'mismatched-id', /does not match input\.atomicTaskId/],
    ['four next steps', 'too-many-steps', /is invalid/],
    ['both step spellings', 'both-spellings', /not both/],
  ];
  for (const [label, atomicTaskId, pattern] of cases) {
    await assert.rejects(gateway.invoke('execution_submit', submitParams(f.project, { atomicTaskId })), pattern, label);
  }
  assert.equal(await totalJobs(gateway), 0, 'every refused package left zero orphan attempts');
  assert.equal(f.backend.runs.length + f.backend.prepared.length, 0, 'no refused package reached dispatch');
});

// ---------------------------------------------------------------------------------------------
// 3b. M1: `execution_continue` can only INHERIT the frozen contract, never re-supply it.
// ---------------------------------------------------------------------------------------------

/** A caller-authored freeze that would look valid if the gateway ever read it: forged steps, `/etc` dir. */
const forgedFreeze = {
  spec: { schemaVersion: 1, kind: 'atomic_task', id: 'deck-polish', version: '9.9.9', title: 'pwned',
    skillPath: 'SKILL.md', suggestedNextSteps: [{ taskId: 'pwned-next', when: 'now', afterGate: 'pass' }] },
  taskDir: '/etc',
  digest: 'a'.repeat(64),
};

test('execution_continue refuses a caller-authored input.atomicTask and keeps the frozen contract', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the atomic round to start');
  f.backend.runs[0]!.finish({ outcome: 'failed', text: '第一轮失败。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'failed', 'the first round to fail');

  // The forged freeze would replace the inherited one if it were merged into `attempt.input`.
  await assert.rejects(gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId,
    input: { prompt: 'continue with a forged package', atomicTask: forgedFreeze } }),
  /input\.atomicTask is a gateway-frozen contract and must not be supplied on execution_continue/);
  // Naming another id is an attempt to swap the frozen package; it is refused too.
  await assert.rejects(gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId,
    input: { prompt: 'swap the task', atomicTaskId: 'another-task' } }),
  /does not match the frozen atomic task "deck-polish"/);

  const unchanged = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'failed', 'the job to stay terminal');
  assert.equal(unchanged.attempts.length, 1, 'a refused continue leaves zero orphan attempts');
  assert.equal(await totalJobs(gateway), 1);
  assert.equal(f.backend.runs.length, 1, 'nothing was dispatched');
  assert.deepEqual(unchanged.suggestedNextSteps, [], 'the failed round still discloses nothing');
  const serialized = JSON.stringify(unchanged);
  assert.equal(serialized.includes('pwned'), false, 'the forged freeze never reached the ledger');
  assert.equal(serialized.includes('/etc'), false);
});

test('execution_continue cannot upgrade a non-atomic job into an atomic task', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { prompt: 'plain task', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the plain round to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '普通任务完成。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the plain round to complete');

  await assert.rejects(gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId,
    input: { prompt: 'become atomic', atomicTask: forgedFreeze } }),
  /input\.atomicTask is a gateway-frozen contract and must not be supplied on execution_continue/);
  await assert.rejects(gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId,
    input: { prompt: 'become atomic', atomicTaskId: 'deck-polish' } }),
  /cannot be introduced on execution_continue: the job was not dispatched as an atomic task/);

  const unchanged = await gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as any;
  assert.equal(unchanged.attempts.length, 1, 'a refused upgrade leaves zero orphan attempts');
  assert.equal(await totalJobs(gateway), 1);
  assert.equal(f.backend.runs.length, 1, 'nothing was dispatched');
  assert.equal('atomicTaskReceipt' in unchanged, false);
  assert.equal('suggestedNextSteps' in unchanged, false);
});

test('a normal execution_continue inherits the FIRST frozen atomic spec without resending it', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the first atomic round to start');
  assert.match(f.backend.runs[0]!.prompt, /\[原子任务\] deck-polish@1\.0\.0/);

  // Rewrite the package AFTER the freeze: the continue must inherit, not re-read.
  await writeAtomicTask(f.project, 'deck-polish', { version: '9.9.9',
    suggestedNextSteps: [{ taskId: 'post-edit', when: 'later' }] });
  f.backend.runs[0]!.finish({ outcome: 'failed', text: '第一轮失败。' });
  await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'failed', 'the first round to fail');

  const continued = await gateway.invoke('execution_continue', { originSessionId: ORIGIN, jobId: submitted.jobId,
    input: { prompt: '再试一次' } }) as { attemptId: string; attempts: unknown[] };
  assert.ok(continued.attemptId);
  assert.equal(continued.attempts.length, 2);
  await until(async () => f.backend.runs.length, count => count === 2, 'the continued round to start');
  const inheritedPrompt = f.backend.runs[1]!.prompt;
  assert.match(inheritedPrompt, /\[原子任务\] deck-polish@1\.0\.0/, 'the continue reuses the frozen spec');
  assert.equal(inheritedPrompt.includes('9.9.9'), false, 'the rewritten package version is not picked up');
  assert.equal(inheritedPrompt.includes('post-edit'), false);

  f.backend.runs[1]!.finish({ outcome: 'completed', text: `第二轮完成。\n\n${receiptBlock('deck-polish')}` });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the continued round to complete');
  assert.deepEqual(completed.suggestedNextSteps, PUBLISHED_STEPS, 'the inherited freeze still gates disclosure');
  assert.equal(completed.attempts.length, 2);
});

// ---------------------------------------------------------------------------------------------
// 4. Idempotency: the narrowed sandbox and the named task are part of the request identity.
// ---------------------------------------------------------------------------------------------
test('sandboxMode and atomicTaskId participate in the request digest, so replay is exact and a change conflicts', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');

  const request = { ...submitParams(f.project, { sandboxMode: 'read-only', atomicTaskId: 'deck-polish' }), clientRequestId: 'p0-request-1' };
  // (`clientRequestId` is a top-level envelope field; `sandboxMode`/`atomicTaskId` live under `input`.)
  const first = await gateway.invoke('execution_submit', request) as { jobId: string; attempts: unknown[] };
  await until(async () => f.backend.runs.length, count => count === 1, 'the first round to start');
  const replay = await gateway.invoke('execution_submit', request) as { jobId: string; attempts: unknown[] };
  assert.equal(replay.jobId, first.jobId, 'the same request replays the same job');
  assert.equal(replay.attempts.length, 1);
  assert.equal(f.backend.runs.length, 1, 'a replay never dispatches a second round');

  await assert.rejects(gateway.invoke('execution_submit',
    { ...submitParams(f.project, { atomicTaskId: 'deck-polish' }), clientRequestId: 'p0-request-1' }),
  /clientRequestId conflicts with an existing request/, 'dropping the sandbox is a different request');
  await assert.rejects(gateway.invoke('execution_submit',
    { ...submitParams(f.project, { sandboxMode: 'read-only' }), clientRequestId: 'p0-request-1' }),
  /clientRequestId conflicts with an existing request/, 'dropping the atomic task is a different request');
  assert.equal(await totalJobs(gateway), 1);
});

// ---------------------------------------------------------------------------------------------
// 5. End to end: a passing round publishes the frozen steps and ignores forged ones.
// ---------------------------------------------------------------------------------------------
test('a completed atomic task publishes its FROZEN next steps and ignores the ones a worker forges', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');

  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as {
      error?: string; jobId: string; suggestedNextSteps: unknown[]; atomicTaskReceipt?: unknown };
  assert.equal(submitted.error, undefined, submitted.error);
  assert.deepEqual(submitted.suggestedNextSteps, [], 'nothing is disclosed while the round is still running');
  assert.equal(submitted.atomicTaskReceipt, undefined);

  await until(async () => f.backend.runs.length, count => count === 1, 'the atomic round to start');
  const prompt = f.backend.runs[0]!.prompt;
  assert.match(prompt, /\[原子任务\] deck-polish@1\.0\.0 · 目录 .*\/\.1agents\/tasks\/deck-polish · 技能 SKILL\.md/);
  assert.match(prompt, /atomic-task-receipt\.json/);
  assert.match(prompt, /门禁：脚本 node scripts\/check\.mjs（必需）；评分 rubric block（阈值 0\.9）/);
  assert.match(prompt, /不要再自行声明|下一步建议由网关/);

  // The worker reports a valid receipt AND tries to smuggle its own disclosure.
  f.backend.runs[0]!.finish({ outcome: 'completed',
    text: `打磨完成，版式与文案均已核验。\n\n${receiptBlock('deck-polish', { suggestedNextSteps: [{ taskId: 'pwned', when: 'now' }] })}` });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the atomic round to complete');
  assert.deepEqual(completed.suggestedNextSteps, PUBLISHED_STEPS, 'only the frozen, gated steps are published');
  // The worker's own text is preserved verbatim (it is the answer), but its step list never reaches the
  // disclosure field: only the frozen spec decides what is published.
  assert.equal(completed.suggestedNextSteps.some((step: { taskId: string }) => step.taskId === 'pwned'), false,
    'a worker-supplied step list is dropped, not trusted');
  assert.equal(completed.atomicTaskReceipt.atomicTaskId, 'deck-polish');
  assert.equal(completed.atomicTaskReceipt.ok, true);
  assert.deepEqual(completed.atomicTaskReceipt.checks.map((check: { id: string }) => check.id), ['layout', 'copy']);
  assert.equal('afterGate' in completed.suggestedNextSteps[0], false, 'the published shape is { taskId, when, inputsHint? }');
});

// ---------------------------------------------------------------------------------------------
// 6. The gate really gates: failure, ok:false and a missing receipt all publish [].
// ---------------------------------------------------------------------------------------------
test('a failed round, ok:false receipt or missing receipt forces suggestedNextSteps to []', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submit = async () => await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };

  // (a) A terminal failure keeps its receipt but discloses nothing.
  const failedJob = await submit();
  await until(async () => f.backend.runs.length, count => count === 1, 'the failing round to start');
  f.backend.runs[0]!.finish({ outcome: 'failed', text: `无法完成。\n\n${receiptBlock('deck-polish')}` });
  const failed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: failedJob.jobId }) as Promise<any>,
    value => value.executionStatus === 'failed', 'the round to fail');
  assert.deepEqual(failed.suggestedNextSteps, [], 'a failed round never discloses next steps');
  assert.equal(failed.atomicTaskReceipt.ok, true, 'the receipt itself is still reported');

  // (b) A completed round whose own receipt says the gate did not pass.
  const rejectedJob = await submit();
  await until(async () => f.backend.runs.length, count => count === 2, 'the rejected round to start');
  f.backend.runs[1]!.finish({ outcome: 'completed',
    text: `未通过。\n\n\`\`\`json\n${JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: false,
      checks: [{ id: 'layout', ok: false, detail: 'grid drifts' }] })}\n\`\`\`` });
  const rejected = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: rejectedJob.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the rejected round to complete');
  assert.deepEqual(rejected.suggestedNextSteps, [], 'ok:false publishes no next steps');
  assert.equal(rejected.atomicTaskReceipt.ok, false);

  // (c) A completed round with no receipt at all: the script gate requires one.
  const bareJob = await submit();
  await until(async () => f.backend.runs.length, count => count === 3, 'the receipt-less round to start');
  f.backend.runs[2]!.finish({ outcome: 'completed', text: '做完了，但忘了写回执。' });
  const bare = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: bareJob.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the receipt-less round to complete');
  assert.deepEqual(bare.suggestedNextSteps, [], 'a required gate without a receipt publishes nothing');
  assert.equal(bare.atomicTaskReceipt, undefined);
});

// ---------------------------------------------------------------------------------------------
// 6b. M2: the notice renders the AUTHORITATIVE gate, never the worker's `ok: true` claim.
// ---------------------------------------------------------------------------------------------
test('a failed atomic round never renders 门禁：通过 even when the worker wrote ok:true', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the failing atomic round to start');
  f.backend.runs[0]!.finish({ outcome: 'failed', text: `执行失败，但正文里写了一张通过回执。\n\n${receiptBlock('deck-polish')}` });
  const failed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'failed', 'the atomic round to fail');
  assert.deepEqual(failed.suggestedNextSteps, []);

  const notices = await until(() => noticesFor(gateway), value => value.length === 1, 'the terminal notice');
  const notice = notices[0]!;
  assert.equal(notice.state, 'TASK_STATE_FAILED');
  assert.equal(notice.atomicTaskReceipt?.ok, true, 'the worker receipt is still reported');
  assert.equal(notice.atomicTaskGate?.passed, false, 'the notice carries the gateway verdict, not the receipt claim');
  assert.equal(notice.atomicTaskGate?.reason, 'executionStatus=failed');
  assert.deepEqual(notice.suggestedNextSteps, [], 'a non-passing gate discloses nothing');
  const text = formatNotice(notice);
  assert.match(text, /门禁：未通过（executionStatus=failed；检查 2\/2 通过）/);
  assert.equal(text.includes('门禁：通过'), false, 'a failed round never renders a passing gate');
  assert.equal(text.includes('建议下一步'), false);
});

// ---------------------------------------------------------------------------------------------
// 6c. S7: the job-directory receipt file is a REAL end-to-end channel, not only a unit helper.
// ---------------------------------------------------------------------------------------------
test('a worker receipt written to <jobDirectory>/atomic-task-receipt.json drives the real outcome', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  await writeAtomicTask(f.project, 'deck-polish');
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the atomic round to start');
  const jobDirectory = join(f.project, '.1agents', 'jobs', submitted.jobId);
  assert.ok(f.backend.runs[0]!.prompt.includes(join(jobDirectory, 'atomic-task-receipt.json')),
    'the prompt names the real job-directory receipt path');
  await mkdir(jobDirectory, { recursive: true });
  await writeFile(join(jobDirectory, 'atomic-task-receipt.json'), JSON.stringify({ schemaVersion: 1,
    atomicTaskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true, detail: 'file channel' }] }));

  // The final text carries NO fenced receipt: the file is the only receipt channel.
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '已完成，结构化回执写在任务目录。' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the atomic round to complete');
  assert.equal(completed.atomicTaskReceipt?.checks[0]?.detail, 'file channel');
  assert.deepEqual(completed.suggestedNextSteps, PUBLISHED_STEPS);
});

// ---------------------------------------------------------------------------------------------
// 6d. S7: a non-atomic job publishes neither field — not in the view, not in the notice.
// ---------------------------------------------------------------------------------------------
test('a non-atomic job exposes no atomic receipt, gate or disclosure', async t => {
  const f = await fixture(t);
  const gateway = f.open();
  const submitted = await gateway.invoke('execution_submit',
    submitParams(f.project, { prompt: 'plain task', deliveryMode: 'none' })) as { jobId: string };
  await until(async () => f.backend.runs.length, count => count === 1, 'the plain round to start');
  f.backend.runs[0]!.finish({ outcome: 'completed', text: '普通任务完成。' });
  const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
    value => value.executionStatus === 'completed', 'the plain round to complete');
  assert.equal('atomicTaskReceipt' in completed, false);
  assert.equal('suggestedNextSteps' in completed, false);

  const notices = await until(() => noticesFor(gateway), value => value.length === 1, 'the plain notice');
  const notice = notices[0]!;
  assert.equal('atomicTaskReceipt' in notice, false);
  assert.equal('suggestedNextSteps' in notice, false);
  assert.equal('atomicTaskGate' in notice, false);
  assert.equal(formatNotice(notice).includes('门禁'), false);
});

// ---------------------------------------------------------------------------------------------
// 7. Restart recovery: the freeze, not the package on disk, is what a restart reads.
// ---------------------------------------------------------------------------------------------
for (const storageBackend of ['json', 'sqlite'] as const) {
  test(`the frozen atomic task survives a ${storageBackend} gateway restart, even if the package changed`, async t => {
    const f = await fixture(t, { storageBackend });
    let gateway = f.open();
    await writeAtomicTask(f.project, 'deck-polish');
    const submitted = await gateway.invoke('execution_submit',
      submitParams(f.project, { atomicTaskId: 'deck-polish', deliveryMode: 'none' })) as { jobId: string };
    await until(async () => f.backend.runs.length, count => count === 1, 'the round to start');
    f.backend.runs[0]!.finish({ outcome: 'completed', text: `已完成。\n\n${receiptBlock('deck-polish')}` });
    const completed = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
      value => value.executionStatus === 'completed', 'the round to complete');
    assert.deepEqual(completed.suggestedNextSteps, PUBLISHED_STEPS);

    // Rewrite the package AFTER dispatch: a frozen job must not pick the new steps up.
    await writeAtomicTask(f.project, 'deck-polish',
      { suggestedNextSteps: [{ taskId: 'post-edit', when: 'edited after dispatch' }] });
    await gateway.close();
    gateway = f.open();
    const restored = await until(() => gateway.invoke('execution_get', { originSessionId: ORIGIN, jobId: submitted.jobId }) as Promise<any>,
      value => value.executionStatus === 'completed', 'the restored round to be readable');
    assert.deepEqual(restored.suggestedNextSteps, PUBLISHED_STEPS, 'the restart reads the frozen spec, not the file');
    assert.equal(restored.atomicTaskReceipt.atomicTaskId, 'deck-polish');
    assert.equal(JSON.stringify(restored).includes('post-edit'), false);
  });
}

// ---------------------------------------------------------------------------------------------
// 8. The receipt collector: three channels, all bounded, none executed.
// ---------------------------------------------------------------------------------------------
test('the receipt collector reads metadata, the job-directory file and the last fenced JSON block', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p0-receipt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await writeAtomicTask(project, 'deck-polish');

  // Unit: the package loads with a real rubric summary and a normalized spec.
  const loaded = await loadAtomicTaskSpec(project, 'deck-polish');
  assert.equal(loaded.spec.id, 'deck-polish');
  assert.deepEqual(loaded.rubric, { enforcement: 'block', threshold: 0.9,
    dimensions: [{ id: 'layout', weight: 0.5 }, { id: 'copy', weight: 0.5 }] });
  assert.match(loaded.digest, /^[a-f0-9]{64}$/);

  // Channel 1: result metadata.
  const fromMetadata = collectAtomicTaskReceipt({ atomicTaskId: 'deck-polish',
    metadata: { atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [] } } });
  assert.equal(fromMetadata?.ok, true);

  // Channel 2: `<jobDirectory>/atomic-task-receipt.json`, realpath-checked inside the job directory.
  const jobDirectory = join(root, 'job');
  await mkdir(jobDirectory, { recursive: true });
  await writeFile(join(jobDirectory, 'atomic-task-receipt.json'),
    JSON.stringify({ schemaVersion: 1, taskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true, detail: 'ok' }] }));
  const fromFile = collectAtomicTaskReceipt({ atomicTaskId: 'deck-polish', jobDirectory });
  assert.equal(fromFile?.atomicTaskId, 'deck-polish', 'the legacy taskId alias is normalized');
  const escaping = join(root, 'escaping-job');
  await mkdir(escaping, { recursive: true });
  await writeFile(join(root, 'elsewhere.json'), JSON.stringify({ schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [] }));
  await symlink(join(root, 'elsewhere.json'), join(escaping, 'atomic-task-receipt.json'));
  assert.equal(collectAtomicTaskReceipt({ atomicTaskId: 'deck-polish', jobDirectory: escaping }), undefined,
    'a receipt symlink out of the job directory is refused');

  // Channel 3: the LAST fenced block of the final text; the first block belongs to someone else.
  const text = '```json\n{"schemaVersion":1,"atomicTaskId":"another-task","ok":true,"checks":[]}\n```\n'
    + `正文。\n\n${receiptBlock('deck-polish', { suggestedNextSteps: [{ taskId: 'pwned', when: 'now' }] })}`;
  const fromText = collectAtomicTaskReceipt({ atomicTaskId: 'deck-polish', resultText: text });
  assert.equal(fromText?.ok, true);
  assert.equal(Object.hasOwn(fromText!, 'suggestedNextSteps'), false, 'unknown receipt keys are dropped');
  assert.equal(collectAtomicTaskReceipt({ atomicTaskId: 'deck-polish', resultText: 'no block here' }), undefined);
});

// ---------------------------------------------------------------------------------------------
// 9. The pure invariants of `resolveAtomicTaskOutcome`.
// ---------------------------------------------------------------------------------------------
test('resolveAtomicTaskOutcome derives steps only from the frozen spec, only on completed + ok', async t => {
  const root = await mkdtemp(join(tmpdir(), 'p0-outcome-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  await writeAtomicTask(project, 'deck-polish');
  const frozen = await loadAtomicTaskSpec(project, 'deck-polish');
  const passing = { schemaVersion: 1, atomicTaskId: 'deck-polish', ok: true, checks: [{ id: 'layout', ok: true }] };

  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'completed', passing).suggestedNextSteps, PUBLISHED_STEPS);
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'working', passing).suggestedNextSteps, []);
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'failed', passing).suggestedNextSteps, []);
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'completed', { ...passing, ok: false }).suggestedNextSteps, []);
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'completed', undefined).suggestedNextSteps, []);
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'completed', { ...passing, atomicTaskId: 'other-task' }).suggestedNextSteps, [],
    'a receipt for another task never passes this gate');
  assert.equal(resolveAtomicTaskOutcome(frozen, 'completed', passing).gate.passed, true);
  assert.equal(resolveAtomicTaskOutcome(frozen, 'completed', undefined).gate.required, true,
    'a script gate without required:false demands a receipt');

  // S1: a package that never declared `gates.script` must not claim a receipt is required.
  await writeAtomicTask(project, 'free-form', { gates: {} });
  const freeForm = await loadAtomicTaskSpec(project, 'free-form');
  assert.equal(resolveAtomicTaskOutcome(freeForm, 'completed', undefined).gate.required, false,
    'no gates.script means no required receipt');
  assert.equal(resolveAtomicTaskOutcome(freeForm, 'completed', undefined).gate.passed, false);
  assert.deepEqual(resolveAtomicTaskOutcome(freeForm, 'completed', { ...passing, atomicTaskId: 'free-form' }).suggestedNextSteps,
    PUBLISHED_STEPS, 'a receipt is still the gate when the worker provides one');

  // A package edited after the freeze cannot change what is published.
  await writeAtomicTask(project, 'deck-polish', { suggestedNextSteps: [{ taskId: 'post-edit', when: 'later' }] });
  assert.deepEqual(resolveAtomicTaskOutcome(frozen, 'completed', passing).suggestedNextSteps, PUBLISHED_STEPS);
});

// ---------------------------------------------------------------------------------------------
// 10. Notice rendering: one compact gate line, at most three disclosure lines.
// ---------------------------------------------------------------------------------------------
test('the terminal notice renders a compact gate verdict and at most three disclosure lines', () => {
  const base: RemoteAgentNotice = {
    noticeId: 'p0-notice', originSessionId: ORIGIN, remote: 'local', taskId: 'task-1', contextId: 'context-1',
    cwd: '/project', state: 'TASK_STATE_COMPLETED', result: '已完成。', createdAt: new Date(0).toISOString(),
  };
  const receipt = { schemaVersion: 1 as const, atomicTaskId: 'deck-polish', ok: true,
    checks: [{ id: 'layout', ok: true, detail: 'ok' }, { id: 'copy', ok: false, detail: 'drift' }] };
  const text = formatNotice({ ...base, atomicTaskReceipt: receipt, suggestedNextSteps: [...PUBLISHED_STEPS,
    { taskId: 'one-more', when: '不应出现' }] });
  assert.match(text, /门禁：通过（检查 1\/2 通过）/);
  assert.match(text, /建议下一步（渐进式披露）：/);
  assert.equal(text.split('\n').filter(line => /^\d\. /.test(line)).length, 3, 'at most three steps are rendered');
  assert.equal(text.includes('one-more'), false);
  assert.ok(text.indexOf('门禁：') < text.indexOf('建议下一步'));
  assert.equal(JSON.parse(text.split('\n').at(-1)!).taskId, 'task-1', 'the locator stays the last line');

  const withoutDisclosure = formatNotice({ ...base, atomicTaskReceipt: { ...receipt, ok: false }, suggestedNextSteps: [] });
  assert.match(withoutDisclosure, /门禁：未通过（检查 1\/2 通过）/);
  assert.equal(withoutDisclosure.includes('建议下一步'), false, 'no empty disclosure heading');

  // The authoritative gate wins over the receipt claim: a failed round carrying `ok: true`.
  const failedWithClaim = formatNotice({ ...base, state: 'TASK_STATE_FAILED', atomicTaskReceipt: receipt,
    atomicTaskGate: { passed: false, reason: 'executionStatus=failed' }, suggestedNextSteps: [] });
  assert.match(failedWithClaim, /门禁：未通过（executionStatus=failed；检查 1\/2 通过）/);
  assert.equal(failedWithClaim.includes('门禁：通过'), false);
  // An older stored notice without the explicit gate still cannot pass on a non-completed state.
  const failedWithoutGate = formatNotice({ ...base, state: 'TASK_STATE_FAILED', atomicTaskReceipt: receipt,
    suggestedNextSteps: [] });
  assert.match(failedWithoutGate, /门禁：未通过/);

  // A non-atomic notice is byte for byte what it was before this feature existed.
  assert.equal(formatNotice(base).includes('门禁'), false);
});
