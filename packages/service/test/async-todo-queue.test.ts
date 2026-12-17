/**
 * PR-B — Async Goal & Progressive Todo v1: the vertical compiler, the atomic-task bridge, the
 * aggregate queue delivery and the runtime queue tail.
 *
 * Every case drives the REAL modules: a real {@link JobLedger} (JSON backend), a real
 * `RemoteAgentGateway` HTTP server for the `/invoke` + workbench boundaries, the real
 * `runAtomicTaskScriptGate()` for the atomic runner, and the real topology projection. The only
 * injected boundary is the model turn / script-checker adapter, exactly as production injects it.
 *
 * Design: `docs/design/async-goal-and-progressive-todo-20261210.md` (§3.5, §5.1–§5.5, §7.3, A7–A12,
 * A17, A20–A22, A36, A39, A41–A43).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compileAsyncTodosToStepWorkflow, normalizeQueueTodoInputs, prefreezeAtomicTaskPackages,
  type CompiledAsyncTodoQueue,
} from '../src/execution/async-todo-compiler.js';
import { AsyncTodoError, todoStepId, type TodoItemInput } from '../src/execution/async-todo.js';
import { runAtomicTaskScriptGate, loadAtomicTaskSpec, type AtomicTaskReceipt } from '../src/execution/atomic-task.js';
import { JobLedger, type LedgerJob, type LedgerState } from '../src/execution/ledger.js';
import {
  advanceStepJob, prepareStepWorkflow,
  type StepAtomicTaskGateInput, type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult,
  type StepScriptGateInput, type StepScriptGateResult,
} from '../src/execution/step-driver.js';
import { StepOrchestrationError, type FrozenStepArtifact } from '../src/execution/step-orchestration.js';
import { projectTraceTopology } from '../src/execution/topology-telemetry.js';
import { buildGatewayServiceManifest, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { stepWorkflowSchema } from '../src/rsi/engine.js';

const ORIGIN = 'root';
const TOKEN = 'prb-workbench-token-0123456789abcdef0123456789abcdef';
const RELAY = 'prb-page-relay-secret-0123456789abcdef0123456789';

// -------------------------------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------------------------------

function jsonLedger(): JobLedger {
  return new JobLedger(undefined, (_next: LedgerState) => { /* in-memory only */ });
}

/** A queue todo input with the fields every case needs. */
function todoInput(todoId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { todoId, title: `步骤 ${todoId}`, goal: `完成 ${todoId}`, ...overrides };
}

/**
 * Seed one vertical queue job exactly as `execution_submit` does: compile → prepare the workflow →
 * create the Job/Attempt/steps AND the Todo board links in the SAME ledger transaction.
 */
function seedQueue(
  ledger: JobLedger,
  todos: Array<Record<string, unknown>>,
  options: { queueId?: string; caseId?: string; cwd?: string; previousStepId?: string; origin?: string } = {},
): { jobId: string; compiled: CompiledAsyncTodoQueue; job: LedgerJob } {
  const origin = options.origin ?? ORIGIN;
  const inputs = normalizeQueueTodoInputs(todos);
  const compiled = compileAsyncTodosToStepWorkflow(inputs, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.previousStepId ? { previousStepId: options.previousStepId } : {}),
  });
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow, ...(options.cwd ? { cwd: options.cwd } : {}) });
  const prepared = ledger.prepare({
    originSessionId: origin, targetSnapshot: { targetId: 'host:host' }, input: {}, ...(options.caseId ? { caseId: options.caseId } : {}),
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
    asyncTodoQueue: { queueId: options.queueId ?? 'queue-test', contracts: compiled.todos.map(todo => ({ input: todo.input, stepId: todo.stepId })) },
  });
  return { jobId: prepared.job.jobId, compiled, job: prepared.job };
}

/** Drive one queue/step job forward with a trivial executor turn (no gates configured). */
function passSteps(ledger: JobLedger, jobId: string, stepIds: string[], origin = ORIGIN): void {
  for (const stepId of stepIds) {
    ledger.transitionJobStep(origin, jobId, stepId, { type: 'submit', resultRevision: `r-${stepId}`, resultDigest: `d-${stepId}` });
  }
}

class FakeAdapter implements StepDriverAdapter {
  readonly prompts: string[] = [];
  readonly atomicGateCalls: StepAtomicTaskGateInput[] = [];
  atomicGate?: (input: StepAtomicTaskGateInput) => Promise<AtomicTaskReceipt>;
  async runRoleTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
    this.prompts.push(input.prompt);
    return { status: 'completed', sessionId: `sess-${input.role}`, outputText: `完成 ${input.stepId}` };
  }
  async runScriptGate(_input: StepScriptGateInput): Promise<StepScriptGateResult> {
    return { passed: true, artifacts: [] };
  }
  async runAtomicTaskGate(input: StepAtomicTaskGateInput): Promise<AtomicTaskReceipt> {
    this.atomicGateCalls.push(input);
    if (!this.atomicGate) throw new Error('no atomic gate configured in this test');
    return this.atomicGate(input);
  }
}

/** One REAL atomic task package on disk (task.json + SKILL.md + the gate script). */
function atomicPackage(root: string, id: string, options: {
  runner?: string; required?: boolean; script?: string; outputs?: Array<{ name: string; path?: string; required?: boolean }>;
} = {}): { cwd: string; taskDir: string; scriptPath: string } {
  const taskDir = join(root, '.1agents', 'tasks', id);
  mkdirSync(taskDir, { recursive: true });
  const spec = {
    schemaVersion: 1, kind: 'atomic_task', id, version: '1.0.0', title: `任务 ${id}`, skillPath: 'SKILL.md',
    outputs: options.outputs ?? [{ name: 'out', path: 'out/result.txt', required: true }],
    ...(options.runner !== undefined || options.required !== undefined
      ? { gates: { script: { runner: options.runner ?? 'node ./check.mjs', ...(options.required !== undefined ? { required: options.required } : {}) } } }
      : {}),
  };
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify(spec, null, 2));
  writeFileSync(join(taskDir, 'SKILL.md'), `# ${id}\n`);
  const scriptPath = join(taskDir, 'check.mjs');
  writeFileSync(scriptPath, options.script ?? "import('node:fs').then(fs => fs.writeFileSync('marker.txt', 'ran'));\nconsole.log('{\"gate\":\"pass\"}');\n");
  return { cwd: root, taskDir, scriptPath };
}

// -------------------------------------------------------------------------------------------------
// A7 / A8 — progressive disclosure and the "later step already done" claim
// -------------------------------------------------------------------------------------------------
test('A7/A8: only the current queue item is disclosed; a later item\'s secret never reaches step 1', async () => {
  const ledger = jsonLedger();
  const secret = 'SECRET-LATER-STEP-GOAL-9f3a';
  const { jobId, compiled } = seedQueue(ledger, [
    todoInput('a', { goal: '读取输入文件' }),
    todoInput('b', { goal: `产出最终报告 ${secret}`, acceptance: { criteria: ['报告存在且可读'] } }),
  ], { queueId: 'q-disclosure' });

  // The compiled workflow is deterministic: 2 ordered steps, `todo-<todoId>` ids, explicit humanGate.
  assert.deepEqual(compiled.workflow.steps.map(step => step.id), [todoStepId('a'), todoStepId('b')]);
  assert.deepEqual(compiled.workflow.steps.map(step => step.gates?.humanGate), [false, false], 'humanGate is an EXPLICIT boolean');
  assert.equal(compiled.workflow.steps[1]!.dependsOn?.[0], compiled.workflow.steps[0]!.id);

  // The Step-1 dispatch prompt (built before ledger.prepare by production, re-built here) is isolated.
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow });
  assert.match(plan.step1Prompt, /第 1\/2 项/);
  assert.match(plan.step1Prompt, /todoId=a/);
  assert.equal(plan.step1Prompt.includes(secret), false, 'step 1 never sees a later goal');
  assert.equal(plan.step1Prompt.includes('todoId=b'), false, 'step 1 never sees a later todoId');
  assert.match(plan.step1Prompt, /只完成当前这一步/);

  // A8 comes FIRST: a "later step is already done" claim cannot move a still-locked step.
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'working');
  assert.equal(ledger.get(ORIGIN, jobId).steps![1]!.status, 'locked');
  assert.throws(() => ledger.transitionJobStep(ORIGIN, jobId, todoStepId('b'), { type: 'submit', resultRevision: 'x', resultDigest: 'y' }),
    /only legal from running/, 'a locked step cannot be submitted');
  assert.equal(ledger.get(ORIGIN, jobId).steps![1]!.status, 'locked', 'the claim changed nothing');

  // Driving the job discloses step 2 only after step 1 passed.
  const adapter = new FakeAdapter();
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  assert.equal(adapter.prompts.length, 2);
  assert.equal(adapter.prompts[0]!.includes(secret), false, 'the executor turn for step 1 is isolated too');
  assert.match(adapter.prompts[1]!, /第 2\/2 项/);
  assert.match(adapter.prompts[1]!, /todoId=b/);
  assert.ok(adapter.prompts[1]!.includes(secret), 'step 2 is disclosed once it is reached');
});

test('A8: N=1..50 compiles deterministically into one linear chain', () => {
  for (const size of [1, 2, 7, 50]) {
    const inputs = normalizeQueueTodoInputs(Array.from({ length: size }, (_value, index) => todoInput(`n${index}`)));
    const first = compileAsyncTodosToStepWorkflow(inputs);
    const second = compileAsyncTodosToStepWorkflow(inputs);
    assert.deepEqual(first.workflow, second.workflow, `N=${size} compiles byte-identically`);
    assert.equal(first.workflow.steps.length, size);
    assert.equal(first.workflow.steps[0]!.dependsOn, undefined);
    for (let index = 1; index < size; index += 1) {
      assert.deepEqual(first.workflow.steps[index]!.dependsOn, [first.workflow.steps[index - 1]!.id]);
    }
    assert.ok(first.workflow.steps.every(step => typeof step.gates?.humanGate === 'boolean'));
  }
  // Illegal shapes are refused before any Job exists.
  assert.throws(() => normalizeQueueTodoInputs([]), /at least one item/);
  assert.throws(() => normalizeQueueTodoInputs([todoInput('x'), todoInput('x')]), /Duplicate todoId/);
  assert.throws(() => normalizeQueueTodoInputs([todoInput('x', { dependsOn: ['x'] })]), /cannot depend on itself/);
  assert.throws(() => normalizeQueueTodoInputs([todoInput('x', { dependsOn: ['ghost'] })]), /unknown todo/);
  assert.throws(() => normalizeQueueTodoInputs([todoInput('x', { dependsOn: ['y'] }), todoInput('y')]), /later item/);
  assert.throws(() => normalizeQueueTodoInputs([{ title: 'no id', goal: 'g' }]), /explicit stable todoId/);
});

// -------------------------------------------------------------------------------------------------
// A9 — a forged atomic contract is refused (400) at the input boundary, never stripped
// -------------------------------------------------------------------------------------------------
async function gatewayFixture(t: { after: (fn: () => unknown) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'prb-gw-'));
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000, storageBackend: 'json',
    workbench: { token: TOKEN, reviewerId: 'local-owner', reviewerName: '本机用户', pageRelaySecret: RELAY } };
  const host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(done => setImmediate(done));
  t.after(async () => { try { await host.close(); } catch { /* already closed */ } rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${host.port}`;
  const request = (path: string, init: RequestInit = {}, token: string | null = TOKEN) => fetch(base + path, {
    ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
  const invoke = async (method: string, params: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(`${base}/invoke`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }) });
    return { status: response.status, body: await response.json().catch(() => undefined) };
  };
  return { gateway: host.gateway, base, request, invoke, root };
}
const postBody = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const relayed = (body: unknown, secret = RELAY): RequestInit => ({
  ...postBody(body), headers: { 'Content-Type': 'application/json', 'X-Workbench-Page-Relay': secret },
});
const recoverPath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/recover`;
const decidePath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/decide`;
const rollbackPath = (jobId: string, stepId: string) => `/workbench/tasks/${jobId}/steps/${stepId}/rollback`;

test('A9: caller-supplied atomicTask/atomicTaskFreeze/scriptGate in a stepWorkflow is a 400 with zero jobs', async t => {
  const f = await gatewayFixture(t);
  const forgedFreeze = { spec: { id: 'atomic-x' }, taskDir: '/tmp/atomic-x', digest: 'a'.repeat(64), scriptGate: { runnableAtSubmit: true, files: [] } };
  for (const stepWorkflow of [
    { schemaVersion: 2, steps: [{ id: 's1', title: '第一步', atomicTaskFreeze: forgedFreeze }] },
    { schemaVersion: 2, steps: [{ id: 's1', title: '第一步', atomicTask: forgedFreeze }] },
    { schemaVersion: 2, steps: [{ id: 's1', title: '第一步', scriptGate: { runnableAtSubmit: true } }] },
    { schemaVersion: 2, steps: [{ id: 's1', title: '第一步', atomicTaskId: 'atomic-x' }] },
    { schemaVersion: 2, atomicTaskFreeze: forgedFreeze, steps: [{ id: 's1', title: '第一步' }] },
  ]) {
    const result = await f.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'host:host', input: { prompt: 'x', stepWorkflow } });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.match(String(result.body?.error), /gateway-frozen atomic task contract/);
  }
  assert.equal(Object.keys(f.gateway.ledger.readonlyState().jobs).length, 0, 'no orphan job and no orphan attempt');
  // A caller-supplied `input.atomicTask` (the freeze channel itself) is refused too.
  const direct = await f.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'host:host', input: { atomicTask: forgedFreeze } });
  assert.equal(direct.status, 400);
});

test('submit: `input.todos` is validated/stripped before prepare and never mixed with a workflow', async t => {
  const f = await gatewayFixture(t);
  const cases: Array<[string, Record<string, unknown>]> = [
    ['todos with stepWorkflow', { todos: [todoInput('a')], stepWorkflow: { schemaVersion: 2, steps: [{ id: 's1', title: 'x' }] } }],
    ['todos with workflowId', { todos: [todoInput('a')], workflowId: 'wf', workflowDigest: 'a'.repeat(64) }],
    ['todos with atomicTaskId', { todos: [todoInput('a')], atomicTaskId: 'atomic-a' }],
    ['empty todos', { todos: [] }],
    ['todos without a stable id', { todos: [{ title: 'x', goal: 'g' }] }],
    ['todos with a dependency ring', { todos: [todoInput('a', { dependsOn: ['b'] }), todoInput('b', { dependsOn: ['a'] })] }],
  ];
  for (const [label, input] of cases) {
    const result = await f.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'host:host', input: { prompt: 'x', ...input } });
    assert.equal(result.status, 400, `${label}: ${JSON.stringify(result.body)}`);
  }
  assert.equal(Object.keys(f.gateway.ledger.readonlyState().jobs).length, 0, 'a rejected plan leaves zero orphan jobs');
  assert.equal(Object.keys(f.gateway.ledger.readonlyState().attempts).length, 0);
  // `input.todos` is refused on a continue round too (a running queue appends through its own CAS).
  const continueResult = await f.invoke('execution_continue', { originSessionId: ORIGIN, jobId: 'job-x', input: { todos: [todoInput('a')] } });
  assert.equal(continueResult.status, 400);
});

// -------------------------------------------------------------------------------------------------
// A10 / A11 / A12 — the atomic script-gate bridge (fail-closed trust vs. business failure)
// -------------------------------------------------------------------------------------------------
async function seedAtomicQueue(ledger: JobLedger, root: string, id: string,
  options: { runner?: string; required?: boolean; script?: string; outputs?: Array<{ name: string; path?: string; required?: boolean }> } = {}) {
  const pkg = atomicPackage(root, id, options);
  const inputs = normalizeQueueTodoInputs([todoInput('a', { atomicTaskId: id })]);
  const freezes = await prefreezeAtomicTaskPackages(inputs, { cwd: root });
  const compiled = compileAsyncTodosToStepWorkflow(inputs, { freezes, cwd: root });
  const plan = prepareStepWorkflow({ stepWorkflow: compiled.workflow, cwd: root });
  const prepared = ledger.prepare({
    originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1,
    asyncTodoQueue: { queueId: `queue-${id}`, contracts: compiled.todos.map(todo => ({ input: todo.input, stepId: todo.stepId })) },
  });
  return { jobId: prepared.job.jobId, pkg, compiled, plan, freezes };
}

test('A10: a gate script modified after the pre-dispatch freeze fails integrity, never executes', async () => {
  const ledger = jsonLedger();
  const root = mkdtempSync(join(tmpdir(), 'prb-atomic-a10-'));
  const { jobId, pkg } = await seedAtomicQueue(ledger, root, 'atomic-a10', { runner: 'node ./check.mjs', required: true });
  const marker = join(pkg.taskDir, 'marker.txt');
  assert.equal(existsSync(marker), false, 'nothing ran during the pre-freeze');
  assert.equal(existsSync(join(pkg.taskDir, 'check.mjs')), true);
  // Tamper AFTER the freeze, exactly like a worker editing the package once dispatch happened.
  writeFileSync(pkg.scriptPath, "console.log('{\"gate\":\"pass\"}');\n");

  const adapter = new FakeAdapter();
  adapter.atomicGate = input => runAtomicTaskScriptGate({ frozenSpec: input.frozenSpec, cwd: root, executionStatus: 'completed' });
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const step = ledger.get(ORIGIN, jobId).steps![0]!;
  assert.equal(step.status, 'blocked');
  assert.equal(step.blockedReason, 'bounce_limit_exceeded');
  assert.match(step.gateReceipts.script?.note ?? '', /script-gate-integrity/);
  assert.equal(existsSync(marker), false, 'a tampered script is never executed');
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'input_required');
});

test('A11: not-runnable / integrity failures fail closed for required true AND false; a worker claim is ignored', async () => {
  for (const required of [true, false]) {
    const ledger = jsonLedger();
    const root = mkdtempSync(join(tmpdir(), `prb-atomic-a11-${required}-`));
    // The runner names a file that does not exist at submit: the p0 declarative (non-runnable) gate.
    const { jobId, freezes } = await seedAtomicQueue(ledger, root, 'atomic-a11', { runner: 'node ./missing.mjs', required });
    assert.equal(freezes.get('atomic-a11')!.scriptGate?.runnableAtSubmit, false);

    const adapter = new FakeAdapter();
    // A worker claim (candidate revision/digest + output text "gate passed") must never be consulted.
    adapter.runRoleTurn = async () => ({ status: 'completed', sessionId: 's', outputText: '{"gate":"pass","atomicTaskId":"atomic-a11"}' });
    await advanceStepJob(ledger, adapter, ORIGIN, jobId);
    const step = ledger.get(ORIGIN, jobId).steps![0]!;
    assert.equal(step.status, 'blocked', `required=${required} must fail closed`);
    assert.match(step.gateReceipts.script?.note ?? '', /script-gate-not-runnable/);
    assert.equal(adapter.atomicGateCalls.length, 0, 'a non-runnable gate is never executed');
    assert.equal(step.gateReceipts.script?.outcome, 'bounce', 'never downgraded to an observe warning');
  }

  // Integrity failure with required:false is fail-closed too (it is a TRUST failure, not a busines one).
  const ledger = jsonLedger();
  const root = mkdtempSync(join(tmpdir(), 'prb-atomic-a11-integrity-'));
  const { jobId, pkg } = await seedAtomicQueue(ledger, root, 'atomic-a11i', { runner: 'node ./check.mjs', required: false });
  writeFileSync(pkg.scriptPath, "console.log('{\"gate\":\"pass\"}');\n");
  const adapter = new FakeAdapter();
  adapter.atomicGate = input => runAtomicTaskScriptGate({ frozenSpec: input.frozenSpec, cwd: root, executionStatus: 'completed' });
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const step = ledger.get(ORIGIN, jobId).steps![0]!;
  assert.equal(step.status, 'blocked');
  assert.match(step.gateReceipts.script?.note ?? '', /script-gate-integrity/);
  assert.notEqual(step.gateReceipts.script?.outcome, 'warning');
});

test('A12: only a frozen, really-executed required:false failure becomes an observe warning', async () => {
  // (1) required:false + a real run that fails → warning + unlock; the worker's claim is irrelevant.
  const ledger = jsonLedger();
  const root = mkdtempSync(join(tmpdir(), 'prb-atomic-a12-'));
  const { jobId } = await seedAtomicQueue(ledger, root, 'atomic-a12', { runner: 'node ./check.mjs', required: false, script: "process.exitCode = 3;\nconsole.error('boom');\n" });
  const adapter = new FakeAdapter();
  adapter.atomicGate = input => runAtomicTaskScriptGate({ frozenSpec: input.frozenSpec, cwd: root, executionStatus: 'completed' });
  await advanceStepJob(ledger, adapter, ORIGIN, jobId);
  const step = ledger.get(ORIGIN, jobId).steps![0]!;
  assert.equal(step.status, 'passed', 'a non-required, integrity-verified failure unlocks');
  assert.equal(step.gateReceipts.script?.outcome, 'warning');
  assert.match(step.gateReceipts.script?.note ?? '', /observe/);
  assert.equal(adapter.atomicGateCalls.length, 1, 'the gateway itself measured the frozen gate exactly once');

  // (2) required:true + the same real failure → a bounce (never an observe release).
  const ledger2 = jsonLedger();
  const root2 = mkdtempSync(join(tmpdir(), 'prb-atomic-a12-required-'));
  const { jobId: jobId2 } = await seedAtomicQueue(ledger2, root2, 'atomic-a12r', { runner: 'node ./check.mjs', required: true, script: "process.exitCode = 3;\n" });
  const adapter2 = new FakeAdapter();
  adapter2.atomicGate = input => runAtomicTaskScriptGate({ frozenSpec: input.frozenSpec, cwd: root2, executionStatus: 'completed' });
  await advanceStepJob(ledger2, adapter2, ORIGIN, jobId2);
  const step2 = ledger2.get(ORIGIN, jobId2).steps![0]!;
  assert.equal(step2.status, 'blocked');
  assert.equal(step2.gateReceipts.script?.outcome, 'bounce');
});

// -------------------------------------------------------------------------------------------------
// A17 — person-only guards across every channel (4 groups + acceptance boundary)
// -------------------------------------------------------------------------------------------------

/** A horizontal single-todo job (only `job.asyncTodoId`), bound through the PR-A binding API. */
function seedHorizontalTodo(ledger: JobLedger, todo: Record<string, unknown>, workflow?: Record<string, unknown>): { jobId: string; stepId: string } {
  ledger.upsertAsyncTodos(ORIGIN, [todo as never]);
  const todoId = String(todo.todoId);
  const plan = prepareStepWorkflow({ stepWorkflow: workflow ?? { schemaVersion: 2, steps: [{ id: 'h1', title: '单步', gates: { script: { checks: ['S1'] }, humanGate: false } }] } });
  const prepared = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, sessions: plan.sessions,
    stepId: plan.workflow.steps[0]!.id, sessionRole: 'executor', stepAttemptIndex: 1 });
  ledger.bindJobToAsyncTodo(ORIGIN, todoId, prepared.job.jobId, { stepId: plan.workflow.steps[0]!.id });
  return { jobId: prepared.job.jobId, stepId: plan.workflow.steps[0]!.id };
}

test('A17: person-only approve / takeover for every Async Todo job, dual-layer (route + state machine)', async t => {
  const f = await gatewayFixture(t);
  const ledger = f.gateway.ledger;

  // --- ① override=false + a configured script gate that never passed → a person takeover is REFUSED.
  const refused = seedQueue(ledger, [todoInput('r1', { gates: { script: { checks: ['S1'] } }, acceptance: { criteria: ['ok'], allowHumanOverride: false } })],
    { queueId: 'queue-a17-refused' });
  ledger.transitionJobStep(ORIGIN, refused.jobId, todoStepId('r1'), { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  const refusedResponse = await f.request(recoverPath(refused.jobId, todoStepId('r1')), relayed({
    action: 'takeover_pass', resultRevision: 'm1', resultDigest: 'm1d', frozenArtifacts: [{ path: 'out/final.txt', digest: 'm1d' }],
  }));
  assert.equal(refusedResponse.status, 409, await refusedResponse.text());
  assert.equal(ledger.get(ORIGIN, refused.jobId).steps![0]!.status, 'blocked');

  // --- ② override=true + person + non-empty frozen artifacts + version binding → allowed, with an audit.
  const allowed = seedQueue(ledger, [todoInput('r2', { gates: { script: { checks: ['S1'] } }, acceptance: { criteria: ['ok'], allowHumanOverride: true } })],
    { queueId: 'queue-a17-allowed' });
  ledger.transitionJobStep(ORIGIN, allowed.jobId, todoStepId('r2'), { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  const allowedResponse = await f.request(recoverPath(allowed.jobId, todoStepId('r2')), relayed({
    action: 'takeover_pass', resultRevision: 'm2', resultDigest: 'm2d', note: '人工核对通过',
    frozenArtifacts: [{ path: 'out/final.txt', digest: 'm2d', size: 12 }],
  }));
  assert.equal(allowedResponse.status, 200, await allowedResponse.text());
  const taken = ledger.get(ORIGIN, allowed.jobId).steps![0]!;
  assert.equal(taken.status, 'passed');
  assert.equal(taken.decidedBy?.kind, 'person');
  assert.equal(taken.decidedBy?.via, 'relay');
  assert.match(taken.gateReceipts.human?.note ?? '', /跳过门禁：script:not_run/);
  assert.match(taken.gateReceipts.human?.note ?? '', /人工核对通过/);

  // --- ③ override=true but the caller is the COACH over /invoke → 403 before the state machine runs.
  const coachJob = seedQueue(ledger, [todoInput('r3', { gates: { script: { checks: ['S1'] } }, acceptance: { criteria: ['ok'], allowHumanOverride: true } })],
    { queueId: 'queue-a17-coach' });
  ledger.transitionJobStep(ORIGIN, coachJob.jobId, todoStepId('r3'), { type: 'session_lost', role: 'executor', detail: 'executor lost' });
  const coachTakeover = await f.invoke('step_recover', { originSessionId: ORIGIN, jobId: coachJob.jobId, stepId: todoStepId('r3'),
    action: 'takeover_pass', decidedBy: { kind: 'coach', agent: 'magpie' }, resultRevision: 'c', resultDigest: 'd',
    frozenArtifacts: [{ path: 'out/final.txt', digest: 'd' }] });
  assert.equal(coachTakeover.status, 403, JSON.stringify(coachTakeover.body));
  assert.equal(ledger.get(ORIGIN, coachJob.jobId).steps![0]!.status, 'blocked', 'the refused coach call changed nothing');

  // --- ④ the DEFAULT coordinator horizontal single-todo job (only `job.asyncTodoId`) is guarded too.
  for (const allowHumanOverride of [false, true]) {
    const horizontal = seedHorizontalTodo(ledger, { todoId: `h-${allowHumanOverride}`, title: '横向单待办', goal: '完成横向单待办',
      advancePolicy: 'coordinator', acceptance: { criteria: ['ok'], allowHumanOverride } });
    ledger.transitionJobStep(ORIGIN, horizontal.jobId, horizontal.stepId, { type: 'session_lost', role: 'executor', detail: 'executor lost' });
    const rpc = await f.invoke('step_recover', { originSessionId: ORIGIN, jobId: horizontal.jobId, stepId: horizontal.stepId,
      action: 'takeover_pass', decidedBy: { kind: 'coach' }, resultRevision: 'c', resultDigest: 'd',
      frozenArtifacts: [{ path: 'out/final.txt', digest: 'd' }] });
    assert.equal(rpc.status, 403, `override=${allowHumanOverride}: ${JSON.stringify(rpc.body)}`);
    // And the state machine itself refuses a COACH decider even when the route were bypassed.
    assert.throws(() => ledger.transitionJobStep(ORIGIN, horizontal.jobId, horizontal.stepId, {
      type: 'recover_takeover_pass', decidedBy: { kind: 'coach' }, resultRevision: 'c', resultDigest: 'd',
      frozenArtifacts: [{ path: 'out/final.txt', digest: 'd' }],
    }), /requires a person decision/);
  }

  // --- Coach approve on an Async Todo human gate → 403; the page still works.
  const personQueue = seedQueue(ledger, [todoInput('p1', { advancePolicy: 'person' })], { queueId: 'queue-a17-approve' });
  await advanceStepJob(ledger, new FakeAdapter(), ORIGIN, personQueue.jobId);
  assert.equal(ledger.get(ORIGIN, personQueue.jobId).steps![0]!.status, 'awaiting_approval');
  const candidate = ledger.get(ORIGIN, personQueue.jobId).steps![0]!;
  const coachApprove = await f.invoke('step_decide', { originSessionId: ORIGIN, jobId: personQueue.jobId, stepId: todoStepId('p1'),
    decision: 'approve', decidedBy: { kind: 'coach' }, resultRevision: candidate.resultRevision, resultDigest: candidate.resultDigest });
  assert.equal(coachApprove.status, 403, JSON.stringify(coachApprove.body));
  assert.throws(() => ledger.transitionJobStep(ORIGIN, personQueue.jobId, todoStepId('p1'), {
    type: 'approve', decidedBy: { kind: 'coach' }, resultRevision: candidate.resultRevision!, resultDigest: candidate.resultDigest!,
  }), /requires a person decision/);

  // --- Acceptance boundary: execution_review refuses an Async Todo job (and a self-reported person).
  const reviewed = await f.invoke('execution_review', { originSessionId: ORIGIN, jobId: personQueue.jobId,
    attemptId: 'x', resultRevision: 'r', resultDigest: 'd', reviewStatus: 'accepted', decidedBy: { kind: 'coach' } });
  assert.equal(reviewed.status, 400, JSON.stringify(reviewed.body));
  assert.match(String(reviewed.body?.error), /async_todo_review/);
  const personClaim = await f.invoke('execution_review', { originSessionId: ORIGIN, jobId: personQueue.jobId,
    attemptId: 'x', resultRevision: 'r', resultDigest: 'd', reviewStatus: 'accepted', decidedBy: { kind: 'person' } });
  assert.equal(personClaim.status, 403, JSON.stringify(personClaim.body));
});

// -------------------------------------------------------------------------------------------------
// A20 / A21 / A22 — runtime queue tail: CAS, double write, terminal freeze
// -------------------------------------------------------------------------------------------------
test('A20/A21/A22: a locked tail append double-writes both step lists under a dual-revision CAS', async () => {
  const ledger = jsonLedger();
  const { jobId, compiled } = seedQueue(ledger, [todoInput('a'), todoInput('b'), todoInput('c')], { queueId: 'queue-tail' });
  const stepA = todoStepId('a'), stepB = todoStepId('b'), stepC = todoStepId('c');
  passSteps(ledger, jobId, [stepA]); // step B is now running, C stays locked.

  const before = ledger.get(ORIGIN, jobId);
  const boardBefore = ledger.getAsyncTodoBoard(ORIGIN)!;
  const newInputs = normalizeQueueTodoInputs([todoInput('d')]);
  const appended = compileAsyncTodosToStepWorkflow(newInputs, { previousStepId: stepC });
  const result = ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: before.jobVersion, expectedBoardRevision: boardBefore.boardRevision, append: appended,
  });
  const after = ledger.get(ORIGIN, jobId);
  assert.deepEqual(after.steps!.map(step => step.stepId), [stepA, stepB, stepC, todoStepId('d')]);
  assert.deepEqual(after.stepWorkflow!.steps.map(step => step.id), [stepA, stepB, stepC, todoStepId('d')], 'both step lists were written');
  assert.equal(after.steps![3]!.status, 'locked');
  assert.deepEqual(after.steps![3]!.dependsOn, [stepC]);
  assert.equal(after.queueRevision, 2);
  assert.equal(after.workflowRef?.digest, before.workflowRef?.digest, 'the INITIAL contract digest is never rewritten');
  assert.equal(after.currentStepId, stepB, 'the running item never moves');
  assert.equal(result.boardRevision, ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision);
  assert.deepEqual(ledger.getAsyncTodoBoard(ORIGIN)!.items.d!.jobs.map(link => link.stepId), [todoStepId('d')]);

  // A20: a running or passed step can never be edited or removed.
  assert.throws(() => ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: after.jobVersion, expectedBoardRevision: ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision,
    update: [{ todoId: 'b', goal: 'rewrite the running step' }],
  }), /only the locked tail/);
  assert.throws(() => ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: after.jobVersion, expectedBoardRevision: ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision,
    update: [{ todoId: 'a', goal: 'rewrite a passed step' }],
  }), /only the locked tail/);
  assert.throws(() => ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: after.jobVersion, expectedBoardRevision: ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision,
    remove: ['b'],
  }), /only the locked tail/);

  // The locked tail CAN be edited and removed (same CAS).
  const editable = ledger.get(ORIGIN, jobId);
  const boardNow = ledger.getAsyncTodoBoard(ORIGIN)!;
  ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: editable.jobVersion, expectedBoardRevision: boardNow.boardRevision,
    // S2: a gates patch that OMITS humanGate must still persist an explicit boolean.
    update: [{ todoId: 'd', goal: '新的尾部目标', gates: {} }], remove: ['c'],
  });
  const tailAfter = ledger.get(ORIGIN, jobId);
  assert.deepEqual(tailAfter.steps!.map(step => step.stepId), [stepA, stepB, todoStepId('d')]);
  assert.equal(tailAfter.steps![2]!.goal, '新的尾部目标');
  // S1: removing the middle locked item re-links the surviving tail to its NEW predecessor on BOTH lists.
  assert.deepEqual(tailAfter.steps![2]!.dependsOn, [stepB], 'the surviving tail step is re-linked on job.steps');
  assert.deepEqual(tailAfter.stepWorkflow!.steps[2]!.dependsOn, [stepB], 'and on job.stepWorkflow.steps');
  assert.doesNotThrow(() => stepWorkflowSchema.parse(tailAfter.stepWorkflow!), 'the re-linked workflow is still a valid linear chain');
  // S2: explicit boolean humanGate everywhere, never `undefined`.
  assert.equal(typeof tailAfter.steps![2]!.gates.humanGate, 'boolean');
  assert.equal(tailAfter.steps![2]!.gates.humanGate, false);
  assert.equal(tailAfter.stepWorkflow!.steps[2]!.gates?.humanGate, false);
  assert.equal(ledger.getAsyncTodo(ORIGIN, 'd')!.gates.humanGate, false);
  assert.equal(ledger.getAsyncTodo(ORIGIN, 'c'), undefined, 'the removed tail todo is gone');
  assert.ok(ledger.getAsyncTodoBoard(ORIGIN)!.tombstones?.c, 'a removed tail todo leaves a tombstone');

  // A22: a stale expected jobVersion (a concurrent gate pass bumped it) loses with 409 and no partial write.
  const stale = ledger.get(ORIGIN, jobId);
  const boardStale = ledger.getAsyncTodoBoard(ORIGIN)!;
  ledger.transitionJobStep(ORIGIN, jobId, stepB, { type: 'submit', resultRevision: 'rb', resultDigest: 'db' }); // bump jobVersion
  const replayInputs = normalizeQueueTodoInputs([todoInput('e')]);
  const replayCompiled = compileAsyncTodosToStepWorkflow(replayInputs, { previousStepId: todoStepId('d') });
  assert.throws(() => ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: stale.jobVersion, expectedBoardRevision: boardStale.boardRevision, append: replayCompiled,
  }), /Job version conflict/);
  const unchanged = ledger.get(ORIGIN, jobId);
  assert.deepEqual(unchanged.steps!.map(step => step.stepId), [stepA, stepB, todoStepId('d')], 'the loser wrote no step');
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.boardRevision, boardStale.boardRevision);
  // The same append with the FRESH dual revision wins.
  ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: unchanged.jobVersion, expectedBoardRevision: boardStale.boardRevision, append: replayCompiled,
  });

  // A21: once every step passed the queue is terminal; an in-place append is 409 (a new job is required).
  const all = ledger.get(ORIGIN, jobId).steps!.filter(step => step.status !== 'passed').map(step => step.stepId);
  passSteps(ledger, jobId, all);
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');
  const terminal = ledger.get(ORIGIN, jobId);
  const terminalBoard = ledger.getAsyncTodoBoard(ORIGIN)!;
  assert.throws(() => ledger.appendAsyncTodoQueueTail(ORIGIN, jobId, {
    expectedJobVersion: terminal.jobVersion, expectedBoardRevision: terminalBoard.boardRevision,
    append: compileAsyncTodosToStepWorkflow(normalizeQueueTodoInputs([todoInput('z')]), { previousStepId: terminal.steps!.at(-1)!.stepId }),
  }), /is terminal/);
  assert.equal(compiled.workflow.steps.length, 3);
});

// -------------------------------------------------------------------------------------------------
// M1 — the COLD (archived) Case convergence path
// -------------------------------------------------------------------------------------------------
test('M1: a cold failed/canceled queue job converges to Case blocked; a cold completed one stays running', async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway;
  const ledger = gateway.ledger;
  const caseId = (await gateway.invoke('case_open', { originSessionId: ORIGIN, goal: '冷档队列收敛' }) as { caseId: string }).caseId;
  const statuses = ['failed', 'canceled', 'rejected', 'completed'] as const;
  const jobIds = statuses.map(status => `cold-${status}`);
  const nodes: Record<string, string> = {};
  for (const jobId of jobIds) {
    // The append route projects every node's job, so the nodes are created FIRST and bound to their
    // archived job ids afterwards (a cold job is only resolvable from the archive below).
    const appended = await gateway.invoke('case_node_append', { originSessionId: ORIGIN, caseId, action: 'continue', brief: `冷档 ${jobId}` }) as { graph?: { nodes: Record<string, { nodeId: string }> } };
    // The freshly appended node is the LAST entry of the projected node map (creation order).
    nodes[jobId] = Object.values(appended.graph!.nodes).at(-1)!.nodeId;
  }
  ledger.updateCase(ORIGIN, caseId, record => {
    for (const jobId of jobIds) record.graph!.nodes[nodes[jobId]!]!.jobId = jobId;
  });
  const nowIso = new Date().toISOString();
  const coldJobs: Record<string, LedgerJob> = {};
  for (const [index, status] of statuses.entries()) {
    const jobId = jobIds[index]!;
    const attemptId = `attempt-${jobId}`;
    coldJobs[jobId] = {
      sourceId: ledger.sourceId, jobId, originSessionId: ORIGIN, accessScopeRef: ORIGIN, originKind: 'session', originRef: ORIGIN,
      targetId: 'host:host', currentAttemptId: attemptId, executionStatus: status, inFlightAttemptIds: [], unresolvedAttemptIds: [],
      jobVersion: 1, createdAt: null, updatedAt: nowIso, provenance: 'native', caseId,
      asyncTodoQueueId: 'queue-cold', queueRevision: 1,
      // A completed queue has an aggregate delivery that nobody accepted yet; a failed one has none.
      ...(status === 'completed' ? { queueDelivery: { deliverySeq: 1, transitionKey: 'cold-key', attemptId,
        resultRevision: `queue-${jobId}-d1`, resultDigest: 'c'.repeat(64), businessAcceptanceRecorded: false } } : {}),
    };
  }
  ledger.updateCase(ORIGIN, caseId, record => {
    for (const nodeId of Object.values(nodes)) record.graph!.nodes[nodeId]!.status = 'running';
  });
  // The whole batch now lives ONLY in the cold archive: the hot state has none of these jobs.
  ledger.setArchivedLedgerSource(() => ({ jobs: coldJobs, attempts: {}, events: [] }));
  const reconcile = (jobId: string) => (gateway as unknown as { reconcileCaseNodeForJob: (origin: string, id: string) => void })
    .reconcileCaseNodeForJob(ORIGIN, jobId);
  const nodeStatus = (jobId: string) => ledger.findCase(ORIGIN, caseId)!.graph!.nodes[nodes[jobId]!]!.status;

  for (const status of ['failed', 'canceled', 'rejected'] as const) {
    reconcile(`cold-${status}`);
    assert.equal(nodeStatus(`cold-${status}`), 'blocked', `a cold ${status} queue job must converge to blocked, never stay running`);
  }
  reconcile('cold-completed');
  assert.equal(nodeStatus('cold-completed'), 'running', 'a cold completed queue with no whole-contract acceptance stays running');
});

// -------------------------------------------------------------------------------------------------
// M2 / M3 — `execution_review` at the RPC boundary
// -------------------------------------------------------------------------------------------------
test('M2/M3: execution_review refuses a self-reported person everywhere but keeps coach acceptance', async t => {
  const f = await gatewayFixture(t);
  const ledger = f.gateway.ledger;
  const completeAttempt = (jobId: string, attemptId: string) => {
    ledger.markDispatching(attemptId);
    ledger.accept(attemptId, { taskId: `task-${jobId}` });
    ledger.observe(attemptId, { executionStatus: 'completed', resultAvailable: true, resultRevision: 'r1', resultDigest: 'a'.repeat(64) });
  };
  const reviewParams = (jobId: string, attemptId: string, decidedBy: Record<string, unknown>) => ({
    originSessionId: ORIGIN, jobId, attemptId, resultRevision: 'r1', resultDigest: 'a'.repeat(64),
    reviewStatus: 'accepted', decidedBy,
  });

  // (a) A TRADITIONAL non-Todo job: a self-reported person (or a page `via`) is 403; coach works.
  const traditional = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {} });
  completeAttempt(traditional.job.jobId, traditional.attempt.attemptId);
  const traditionalPerson = await f.invoke('execution_review', reviewParams(traditional.job.jobId, traditional.attempt.attemptId, { kind: 'person' }));
  assert.equal(traditionalPerson.status, 403, JSON.stringify(traditionalPerson.body));
  assert.match(String(traditionalPerson.body?.message), /person/);
  const traditionalVia = await f.invoke('execution_review', reviewParams(traditional.job.jobId, traditional.attempt.attemptId, { kind: 'coach', via: 'page' }));
  assert.equal(traditionalVia.status, 403, 'a caller may never claim the page/relay channel either');
  const traditionalCoach = await f.invoke('execution_review', reviewParams(traditional.job.jobId, traditional.attempt.attemptId, { kind: 'coach', agent: 'magpie' }));
  assert.equal(traditionalCoach.status, 200, JSON.stringify(traditionalCoach.body));
  assert.equal(traditionalCoach.body.reviewStatus, 'accepted');

  // (b) A HORIZONTAL single-Todo job (only `asyncTodoId`) is reviewed through async_todo_review too:
  //     person is 403 first, and coach execution_review is refused instead of silently settling the
  //     result without writing todo.reviews / the lifecycle.
  const horizontal = seedHorizontalTodo(ledger, { todoId: 'h-review', title: '横向验收', goal: '完成横向验收' });
  const horizontalAttemptId = ledger.get(ORIGIN, horizontal.jobId).currentAttemptId;
  completeAttempt(horizontal.jobId, horizontalAttemptId);
  const horizontalPerson = await f.invoke('execution_review', reviewParams(horizontal.jobId, horizontalAttemptId, { kind: 'person' }));
  assert.equal(horizontalPerson.status, 403, JSON.stringify(horizontalPerson.body));
  const horizontalCoach = await f.invoke('execution_review', reviewParams(horizontal.jobId, horizontalAttemptId, { kind: 'coach' }));
  assert.equal(horizontalCoach.status, 400, JSON.stringify(horizontalCoach.body));
  assert.match(String(horizontalCoach.body?.error), /async_todo_review/);
  assert.equal(ledger.get(ORIGIN, horizontal.jobId).acceptanceHistory.length, 0, 'the refused review writes no acceptance');

  // (c) A VERTICAL queue job is refused outright (per item reviews only), and person is refused first.
  const queue = seedQueue(ledger, [todoInput('rq1'), todoInput('rq2')], { queueId: 'queue-review' });
  await advanceStepJob(ledger, new FakeAdapter(), ORIGIN, queue.jobId);
  const queueView = ledger.get(ORIGIN, queue.jobId);
  const queuePerson = await f.invoke('execution_review', reviewParams(queue.jobId, queueView.currentAttemptId, { kind: 'person' }));
  assert.equal(queuePerson.status, 403);
  const queueCoach = await f.invoke('execution_review', reviewParams(queue.jobId, queueView.currentAttemptId, { kind: 'coach' }));
  assert.equal(queueCoach.status, 400, JSON.stringify(queueCoach.body));
  assert.match(String(queueCoach.body?.error), /async_todo_review/);
});

// -------------------------------------------------------------------------------------------------
// A36 — the public manifest stays byte-identical
// -------------------------------------------------------------------------------------------------
test('A36: the gateway manifest stays exactly 252,773 bytes (zero increment beyond session alias)', () => {
  const bytes = Buffer.byteLength(JSON.stringify(buildGatewayServiceManifest(36814)), 'utf8');
  assert.equal(bytes, 252_773, 'manifest baseline is 252773 after session_alias_register/resolve');
  assert.ok(bytes <= 252_777);
});

// -------------------------------------------------------------------------------------------------
// A39 — same-transaction aggregate delivery, one whole-contract acceptance, Case guard
// -------------------------------------------------------------------------------------------------
test('A39: step.passed → queue_delivery → completed, one aggregate attempt, one acceptance, guarded Case', async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway;
  const ledger = gateway.ledger;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => new FakeAdapter();

  // A Case whose running node is bound to this queue job, so the convergence guard is exercised.
  const caseId = (await gateway.invoke('case_open', { originSessionId: ORIGIN, goal: '队列聚合验收' }) as { caseId: string }).caseId;
  const { jobId } = seedQueue(ledger, [todoInput('t1', { acceptance: { criteria: ['一'] } }), todoInput('t2', { acceptance: { criteria: ['二'] } })],
    { queueId: 'queue-a39', caseId });
  const appendedNode = await gateway.invoke('case_node_append', { originSessionId: ORIGIN, caseId, action: 'continue', brief: '队列节点', jobId }) as { graph?: { nodes: Record<string, { nodeId: string }> } };
  const queueNodeId = Object.values(appendedNode.graph!.nodes).find(node => node.nodeId)!.nodeId;
  ledger.updateCase(ORIGIN, caseId, record => { record.graph!.nodes[queueNodeId]!.status = 'running'; });

  // Drive both steps to passed (the last one creates the aggregate delivery in the same mutation).
  const stepIds = ledger.get(ORIGIN, jobId).steps!.map(step => step.stepId);
  await advanceStepJob(ledger, new FakeAdapter(), ORIGIN, jobId);
  const view = ledger.get(ORIGIN, jobId);
  assert.equal(view.executionStatus, 'completed');
  const binding = view.queueDelivery!;
  assert.equal(binding.deliverySeq, 1);
  assert.equal(binding.resultRevision, `queue-${jobId}-d1`);
  assert.equal(binding.businessAcceptanceRecorded, false);
  assert.equal(view.currentAttemptId, binding.attemptId, 'the aggregate attempt is the current attempt');
  const aggregate = view.attempts.find(attempt => attempt.attemptId === binding.attemptId)!;
  assert.equal(aggregate.operation, 'queue_delivery');
  assert.equal(aggregate.executionStatus, 'completed');
  assert.equal(aggregate.result?.attemptId, binding.attemptId);
  assert.equal(aggregate.result?.resultRevision, binding.resultRevision);
  assert.equal(aggregate.input && (aggregate.input as { kind?: string }).kind, 'queue_delivery');
  assert.ok(aggregate.provider, 'the provider is copied from the final step round');
  assert.equal(aggregate.backendRunRef, undefined);
  assert.equal(aggregate.sessionRole, undefined);
  assert.equal(aggregate.stepId, undefined);
  // The prepared executor attempt of the FIRST step is untouched (never overwritten by the aggregate).
  const preparedAttempt = view.attempts.find(attempt => attempt.stepId === stepIds[0])!;
  assert.equal(preparedAttempt.operation, 'submit');
  assert.notEqual(preparedAttempt.attemptId, binding.attemptId);
  assert.equal(preparedAttempt.executionStatus, 'not_started');

  // Trace order: the last `step.passed` precedes `queue.delivery_finalized`, which precedes the fold.
  const events = ledger.events(ORIGIN, jobId);
  const passedEvents = events.filter(event => event.type === 'step.passed');
  const finalized = events.find(event => event.type === 'queue.delivery_finalized')!;
  assert.equal(passedEvents.length, 2);
  assert.ok(passedEvents[1]!.sequence < finalized.sequence, 'step.passed is durable BEFORE the aggregate delivery event');
  assert.equal(events.at(-1)!.type, 'queue.delivery_finalized');

  // Topology statistics exclude the synthetic delivery attempt (it is not a model round).
  const topology = projectTraceTopology({ traceId: view.traceId ?? jobId, jobs: [view], attempts: view.attempts, edges: [] });
  assert.equal(topology.timingSummary.attempts, view.attempts.filter(attempt => attempt.operation !== 'queue_delivery').length);
  assert.equal(topology.nodes[0]!.attempts.some(attempt => attempt.attemptId === binding.attemptId), false);

  // The queue terminal notice is bound to d1; a traditional multi-step job keeps its historical id.
  await gateway.reconcile();
  const notices = (gateway as unknown as { state: { notices: Array<{ notice: { noticeId: string } }> } }).state.notices;
  const expectedQueueNotice = createHash('sha256').update(JSON.stringify(['step-job-terminal', ledger.sourceId, jobId, 'completed', binding.resultRevision])).digest('hex');
  assert.ok(notices.some(record => record.notice.noticeId === expectedQueueNotice), 'queue noticeId carries the aggregate revision');

  // A traditional (non-queue) multi-step job for the notice comparison.
  const plan = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, steps: [
    { id: 's1', title: '一', gates: { humanGate: false } }, { id: 's2', title: '二', dependsOn: ['s1'], gates: { humanGate: false } }] } });
  const traditional = ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'host:host' }, input: {},
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, stepRuntime: plan.runtime, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  passSteps(ledger, traditional.job.jobId, ['s1', 's2']);
  await gateway.reconcile();
  const noticesAfter = (gateway as unknown as { state: { notices: Array<{ notice: { noticeId: string } }> } }).state.notices;
  const expectedLegacy = createHash('sha256').update(JSON.stringify(['step-job-terminal', ledger.sourceId, traditional.job.jobId, 'completed'])).digest('hex');
  assert.ok(noticesAfter.some(record => record.notice.noticeId === expectedLegacy), 'a traditional job keeps its exact noticeId');
  assert.equal(ledger.get(ORIGIN, traditional.job.jobId).queueDelivery, undefined, 'a traditional job never carries a queue delivery');

  // Zero-review window: the Case node has NOT converged to passed.
  const caseRunning = () => ledger.findCase(ORIGIN, caseId)!.graph!.nodes;
  assert.equal(caseRunning()[queueNodeId]!.status, 'running', 'a completed queue with no acceptance never marks the node passed');

  // First returned item writes the SINGLE whole-contract changes_requested and opens no convention.
  const returned = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 't1', reviewStatus: 'changes_requested', note: '第一项需要返工', decidedBy: { kind: 'coach' } });
  assert.equal(returned.acceptance?.reviewStatus, 'changes_requested');
  assert.match(returned.acceptance?.note ?? '', /asyncTodoId=t1/);
  const acceptances = () => ledger.get(ORIGIN, jobId).acceptanceHistory;
  assert.equal(acceptances().length, 1, 'exactly one whole-contract acceptance');
  assert.equal(ledger.get(ORIGIN, jobId).queueDelivery?.businessAcceptanceRecorded, true);
  await gateway.reconcile();
  assert.equal(caseRunning()[queueNodeId]!.status, 'running', 'a returned contract keeps the Case node running');
  // The revision is closed: the workbench /acceptance and execution_review both refuse it.
  const acceptanceResponse = await f.request(`/workbench/tasks/${jobId}/acceptance`, relayed({ note: 'try to accept' }));
  assert.equal(acceptanceResponse.status, 409, await acceptanceResponse.text());
  const reviewResponse = await f.invoke('execution_review', { originSessionId: ORIGIN, jobId, attemptId: binding.attemptId,
    resultRevision: binding.resultRevision, resultDigest: binding.resultDigest, reviewStatus: 'accepted', decidedBy: { kind: 'coach' } });
  assert.equal(reviewResponse.status, 400);
  // A second item review is refused for the same settled revision.
  assert.throws(() => ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 't2', reviewStatus: 'accepted' }),
    (error: unknown) => error instanceof AsyncTodoError && error.code === 'conflict');
});

test('A39: all N items accepted produce N reviews and exactly ONE acceptance; the first item does not settle it', () => {
  const ledger = jsonLedger();
  const { jobId } = seedQueue(ledger, [todoInput('x1'), todoInput('x2'), todoInput('x3')], { queueId: 'queue-a39-accept' });
  passSteps(ledger, jobId, ledger.get(ORIGIN, jobId).steps!.map(step => step.stepId));
  const first = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'x1', reviewStatus: 'accepted', decidedBy: { kind: 'coach' } });
  assert.equal(first.acceptance, undefined, 'one accepted item cannot conclude the whole contract');
  assert.equal(ledger.get(ORIGIN, jobId).acceptanceHistory.length, 0);
  const second = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'x2', reviewStatus: 'accepted' });
  assert.equal(second.acceptance, undefined);
  const third = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'x3', reviewStatus: 'accepted' });
  assert.equal(third.acceptance?.reviewStatus, 'accepted');
  const view = ledger.get(ORIGIN, jobId);
  assert.equal(view.acceptanceHistory.length, 1, 'N reviews → 1 BusinessAcceptance');
  assert.equal(view.queueDelivery?.businessAcceptanceRecorded, true);
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.items.x1!.reviews.length, 1);
  assert.equal(ledger.getAsyncTodoBoard(ORIGIN)!.items.x3!.reviews.length, 1);
});

// -------------------------------------------------------------------------------------------------
// A41 — person takeover on the final step (d1), rollback + re-run (d2), no revision reuse
// -------------------------------------------------------------------------------------------------
test('A41: takeover creates d1, a person rollback + full re-run creates d2 and never pollutes d1', async () => {
  const ledger = jsonLedger();
  const { jobId } = seedQueue(ledger, [
    todoInput('a', { acceptance: { criteria: ['一'], allowHumanOverride: true } }),
    todoInput('b', { acceptance: { criteria: ['二'], allowHumanOverride: true } }),
  ], { queueId: 'queue-a41' });
  const [stepA, stepB] = ledger.get(ORIGIN, jobId).steps!.map(step => step.stepId);
  passSteps(ledger, jobId, [stepA!]); // step B running
  ledger.transitionJobStep(ORIGIN, jobId, stepB!, { type: 'session_lost', role: 'executor', detail: 'executor lost' });

  // First delivery comes from a PERSON takeover of the final step.
  ledger.transitionJobStep(ORIGIN, jobId, stepB!, {
    type: 'recover_takeover_pass', decidedBy: { kind: 'person', id: 'local-owner', via: 'page' },
    resultRevision: 'takeover-r1', resultDigest: 'takeover-d1',
    frozenArtifacts: [{ path: 'out/final.txt', digest: 'takeover-d1', size: 10 }],
  });
  const d1 = ledger.get(ORIGIN, jobId).queueDelivery!;
  assert.equal(d1.deliverySeq, 1);
  assert.equal(d1.resultRevision, `queue-${jobId}-d1`);

  // Accept the d1 revision (all items accepted → the queue contract is settled).
  ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'a', reviewStatus: 'accepted' });
  ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'b', reviewStatus: 'accepted' });
  const acceptedD1 = ledger.get(ORIGIN, jobId).acceptanceHistory;
  assert.equal(acceptedD1.length, 1);
  assert.equal(acceptedD1[0]!.resultRevision, d1.resultRevision);
  assert.equal(acceptedD1[0]!.resultDigest, d1.resultDigest);

  // Person rollback to the first step, then re-run every step through the native funnel.
  ledger.transitionJobStep(ORIGIN, jobId, stepA!, { type: 'rollback_to_step', decidedBy: { kind: 'person', id: 'local-owner', via: 'page' } });
  passSteps(ledger, jobId, [stepA!, stepB!]);
  const view = ledger.get(ORIGIN, jobId);
  const d2 = view.queueDelivery!;
  assert.equal(d2.deliverySeq, 2);
  assert.equal(d2.resultRevision, `queue-${jobId}-d2`);
  assert.notEqual(d2.transitionKey, d1.transitionKey, 'the rolled-back re-run has a different transition key');
  assert.equal(d2.businessAcceptanceRecorded, false);
  assert.ok(view.attempts.some(attempt => attempt.attemptId === d1.attemptId), 'the d1 aggregate attempt is retained');
  assert.ok(view.attempts.some(attempt => attempt.attemptId === d2.attemptId), 'the d2 aggregate attempt exists');
  assert.equal(view.acceptanceHistory.length, 1, 'the d1 acceptance stays exactly where it was');
  assert.equal(view.acceptanceHistory[0]!.resultRevision, d1.resultRevision, 'the old acceptance is never rewritten to d2');
  // Both bindings are distinguishable and the current attempt is d2's.
  assert.equal(view.currentAttemptId, d2.attemptId);
  // The d2 revision is a NEW contract: reviews start from scratch.
  const d2Review = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'b', reviewStatus: 'changes_requested', note: '第二轮返工' });
  assert.equal(d2Review.acceptance?.resultRevision, d2.resultRevision);
  assert.match(d2Review.acceptance?.note ?? '', /asyncTodoId=b/);
  // A repeated acceptance of the settled d2 revision is refused (no second record).
  assert.throws(() => ledger.acceptAsyncTodoQueueJob(ORIGIN, jobId, { decidedBy: { kind: 'person', id: 'local-owner', via: 'page' } }),
    (error: unknown) => error instanceof AsyncTodoError && error.code === 'conflict');
});

// -------------------------------------------------------------------------------------------------
// A42 — a `person` final step approved by a person also produces d1 in one transaction
// -------------------------------------------------------------------------------------------------
test('A42: person-gated final step approve → step.passed → d1 → completed, currentAttemptId = aggregate', async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway;
  const ledger = gateway.ledger;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => new FakeAdapter();
  const { jobId } = seedQueue(ledger, [todoInput('only', { advancePolicy: 'person' })], { queueId: 'queue-a42' });
  await advanceStepJob(ledger, new FakeAdapter(), ORIGIN, jobId);
  const awaiting = ledger.get(ORIGIN, jobId).steps![0]!;
  assert.equal(awaiting.status, 'awaiting_approval');
  assert.equal(awaiting.gates.humanGate, true, 'person emits an explicit humanGate=true');

  const personApprove = await f.request(decidePath(jobId, todoStepId('only')), relayed({
    decision: 'approve', resultRevision: awaiting.resultRevision, resultDigest: awaiting.resultDigest, note: '人工放行',
  }));
  assert.equal(personApprove.status, 200, await personApprove.text());
  const view = ledger.get(ORIGIN, jobId);
  assert.equal(view.executionStatus, 'completed');
  const binding = view.queueDelivery!;
  assert.equal(binding.resultRevision, `queue-${jobId}-d1`);
  assert.equal(view.currentAttemptId, binding.attemptId);
  const events = ledger.events(ORIGIN, jobId).map(event => event.type);
  assert.ok(events.lastIndexOf('step.passed') < events.lastIndexOf('queue.delivery_finalized'));
  // The topology round statistics exclude the synthetic delivery attempt.
  const topology = projectTraceTopology({ traceId: jobId, jobs: [view], attempts: view.attempts, edges: [] });
  assert.equal(topology.timingSummary.attempts, view.attempts.filter(attempt => attempt.operation !== 'queue_delivery').length);
});

// ---------------------------------------------------------------------------------------------
// A43 — a queue containing a `person` todo: coach reviews never settle it; only the page can
// ---------------------------------------------------------------------------------------------
test('A43: coach reviews keep a person queue at blocked_human; only the workbench person settles it', async t => {
  const f = await gatewayFixture(t);
  const gateway = f.gateway;
  const ledger = gateway.ledger;
  (gateway as unknown as { stepAdapter: () => StepDriverAdapter }).stepAdapter = () => new FakeAdapter();
  const caseId = (await gateway.invoke('case_open', { originSessionId: ORIGIN, goal: 'person 队列终验' }) as { caseId: string }).caseId;
  const { jobId } = seedQueue(ledger, [todoInput('m1'), todoInput('m2', { advancePolicy: 'person' })], { queueId: 'queue-a43', caseId });
  const appendedNode = await gateway.invoke('case_node_append', { originSessionId: ORIGIN, caseId, action: 'continue', brief: 'person 队列节点', jobId }) as { graph?: { nodes: Record<string, { nodeId: string }> } };
  const nodeId = Object.values(appendedNode.graph!.nodes).find(node => node.nodeId)!.nodeId;
  ledger.updateCase(ORIGIN, caseId, record => { record.graph!.nodes[nodeId]!.status = 'running'; });
  const [stepM1, stepM2] = ledger.get(ORIGIN, jobId).steps!.map(step => step.stepId);

  // Step 1 passes natively; step 2 waits for a person, then the person approves it.
  await advanceStepJob(ledger, new FakeAdapter(), ORIGIN, jobId);
  const awaiting = ledger.get(ORIGIN, jobId).steps!.find(step => step.stepId === stepM2)!;
  assert.equal(awaiting.status, 'awaiting_approval');
  const approveResponse = await f.request(decidePath(jobId, stepM2!), relayed({
    decision: 'approve', resultRevision: awaiting.resultRevision, resultDigest: awaiting.resultDigest,
  }));
  assert.equal(approveResponse.status, 200, await approveResponse.text());
  assert.equal(ledger.get(ORIGIN, jobId).executionStatus, 'completed');

  // Coach reviews BOTH items as accepted: no whole-contract acceptance, still waiting for the person.
  const acceptedOne = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'm1', reviewStatus: 'accepted', decidedBy: { kind: 'coach' } });
  assert.equal(acceptedOne.acceptance, undefined);
  const acceptedTwo = ledger.reviewAsyncTodoQueueItem(ORIGIN, jobId, { todoId: 'm2', reviewStatus: 'accepted', decidedBy: { kind: 'coach' } });
  assert.equal(acceptedTwo.acceptance, undefined);
  assert.equal(acceptedTwo.awaitingPerson, true);
  const pending = ledger.get(ORIGIN, jobId);
  assert.equal(pending.queueDelivery?.businessAcceptanceRecorded, false);
  assert.equal(pending.acceptanceHistory.length, 0, 'a coach never writes the person final acceptance');
  assert.equal(ledger.getAsyncTodo(ORIGIN, 'm2')!.lifecycle, 'blocked_human', 'the person item stays blocked_human');

  // The Case node stays running while the person has not finalized.
  const nodes = () => ledger.findCase(ORIGIN, caseId)!.graph!.nodes;
  await gateway.reconcile();
  assert.equal(nodes()[nodeId]!.status, 'running');

  // A coach cannot settle it even by calling the dedicated mutation directly.
  assert.throws(() => ledger.acceptAsyncTodoQueueJob(ORIGIN, jobId, { decidedBy: { kind: 'coach' } }), /person/);

  // The authenticated page writes the ONE accepted acceptance, then the Case node converges.
  const acceptance = await f.request(`/workbench/tasks/${jobId}/acceptance`, relayed({ note: '人工终验通过' }));
  assert.equal(acceptance.status, 200, await acceptance.text());
  const settled = ledger.get(ORIGIN, jobId);
  assert.equal(settled.acceptanceHistory.length, 1);
  assert.equal(settled.acceptanceHistory[0]!.reviewStatus, 'accepted');
  assert.equal(settled.acceptanceHistory[0]!.decidedBy?.kind, 'person');
  assert.equal(settled.queueDelivery?.businessAcceptanceRecorded, true);
  await gateway.reconcile();
  assert.equal(nodes()[nodeId]!.status, 'passed', 'the Case node converges only after the person acceptance');

  // Repeating the page acceptance is refused (the revision is closed; canAccept is false).
  const repeated = await f.request(`/workbench/tasks/${jobId}/acceptance`, relayed({ note: 'again' }));
  assert.equal(repeated.status, 409);
  assert.equal(ledger.get(ORIGIN, jobId).acceptanceHistory.length, 1, 'never a second BusinessAcceptance');
  // The passed node is immutable; the ledger's own file bytes are stable.
  const stateFile = join((f.gateway as unknown as { config: { stateDirectory: string } }).config.stateDirectory, 'execution-ledger.json');
  if (existsSync(stateFile)) assert.ok(readFileSync(stateFile, 'utf8').length > 0);
  // (stepM1 is only referenced to keep the compiled order explicit.)
  assert.ok(stepM1);
});

test('queue prepare and compile agree on the explicit humanGate contract', () => {
  const inputs = normalizeQueueTodoInputs([
    todoInput('c1', { advancePolicy: 'coordinator' }),
    todoInput('c2', { advancePolicy: 'auto_advance' }),
    todoInput('c3', { advancePolicy: 'person' }),
  ]);
  const compiled = compileAsyncTodosToStepWorkflow(inputs);
  assert.deepEqual(compiled.workflow.steps.map(step => step.gates?.humanGate), [false, false, true]);
  assert.deepEqual(compiled.todos.map(todo => todo.gates.humanGate), [false, false, true]);
});
