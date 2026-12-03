import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { advanceStepJob, prepareStepWorkflow, runDefaultScriptGate, type StepScriptGateInput } from '../src/execution/step-driver.js';
import { createChecklistScriptRunner } from '../src/execution/step-script-runner.js';
import type { StepWorkflow } from '../src/rsi/engine.js';

const ORIGIN = 'root';
const TARGET = 'legacy:fixture';

function routing(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    worker: { primary: { provider: 'worker', model: 'deepseek-v4.1', deliveryMode: 'workspace_files', family: 'deepseek' },
      fallbacks: [{ provider: 'worker-fb', model: 'grok-4', deliveryMode: 'workspace_files', family: 'grok' }],
      fallbackOn: ['quota', 'rate_limit', 'http_429', 'http_5xx', 'timeout'], maxFallbackDurationMs: 60_000 },
    reviewer: { primary: { provider: 'reviewer', model: 'minimax-m3', deliveryMode: 'none', family: 'minimax' },
      fallbacks: [{ provider: 'reviewer-fb', model: 'qwen3', deliveryMode: 'none', family: 'qwen' },
        { provider: 'same-family', model: 'deepseek-r1', deliveryMode: 'none', family: 'deepseek' }],
      fallbackOn: ['quota', 'rate_limit', 'http_429', 'http_5xx', 'timeout'], maxFallbackDurationMs: 60_000 },
    ...overrides,
  };
}

async function fixture(t: { after: (fn: () => unknown) => void }, extra: Partial<A2AGatewayConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-v2-bridge-'));
  const config: A2AGatewayConfig = { stateDirectory: join(root, 'state'), port: 0, storageBackend: 'json', pollIntervalMs: 60_000,
    remotes: { fixture: { url: 'http://127.0.0.1:1', token: '{{SECRET_fixture}}' } }, ...extra };
  const gateway = new RemoteAgentGateway(config);
  await (gateway as any).reconciling;
  (gateway as any).reconcile = async () => {};
  (gateway as any).probeTarget = async () => {};
  gateway.targets.ensureLegacyRemotes();
  (gateway.targets as any).health.clear();
  (gateway.targets as any).recordProbe = () => false;
  t.after(async () => { await gateway.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, gateway };
}

function mockClient(gateway: RemoteAgentGateway, failures: unknown[] = []) {
  const sent: any[] = [];
  (gateway as any).client = async () => ({ sendMessage: async (request: any) => {
    sent.push(request);
    const failure = failures.shift();
    return Task.fromJSON({ id: `task-${sent.length}`, contextId: `ctx-${sent.length}`,
      status: failure ? { state: 'TASK_STATE_FAILED', message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: String(failure) }] } } : { state: 'TASK_STATE_COMPLETED' } });
  } });
  return sent;
}

function seed(gateway: RemoteAgentGateway, cwd: string, sessions?: Record<string, unknown>) {
  const workflow: StepWorkflow = { schemaVersion: 2, ...(sessions ? { sessions: sessions as StepWorkflow['sessions'] } : {}),
    steps: [{ id: 's1', title: 'Step one', gates: { humanGate: true } }] };
  const plan = prepareStepWorkflow({ stepWorkflow: workflow, ...(cwd ? { cwd } : {}) });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: TARGET }, input: { cwd, provider: 'worker', model: 'deepseek-v4.1' },
    stepDefinitions: plan.definitions, stepWorkflow: plan.workflow, sessions: plan.sessions, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  // The gateway's background reconcile must not dispatch this synthetic seed as a real remote job.
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: `seed-${prepared.job.jobId}` },
    { executionStatus: 'working', routing: { selected: { provider: 'worker', model: 'deepseek-v4.1' }, fallbacks: [], elapsedMs: 0 } });
  return { jobId: prepared.job.jobId, stepId: 's1' };
}

async function dispatch(gateway: RemoteAgentGateway, jobId: string, role: 'executor' | 'checker', prompt = 'review') {
  return (gateway as any).dispatchStepCompanionTurn({ originSessionId: ORIGIN, jobId, role, stepId: 's1', prompt, targetId: TARGET });
}

test('caseGoal opens idempotently, binds subscriptions/digest, and rejects invalid submissions without orphan Cases', async t => {
  const { root, gateway } = await fixture(t);
  mockClient(gateway);
  const input = { cwd: root, prompt: 'implement' };
  const a = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseGoal: 'ship workflow v2', clientRequestId: 'req-1' }) as any;
  assert.ok(a.caseId);
  assert.equal(gateway.ledger.findCase(ORIGIN, a.caseId)?.goal, 'ship workflow v2');
  const b = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseGoal: 'ship workflow v2', clientRequestId: 'req-1' }) as any;
  assert.equal(b.jobId, a.jobId, 'same clientRequestId replays without opening another Case');
  assert.equal(gateway.ledger.casesFor(ORIGIN).length, 1);
  const reused = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseId: a.caseId, caseGoal: 'ship workflow v2', clientRequestId: 'reuse' }) as any;
  assert.equal(reused.caseId, a.caseId, 'explicit caseId with the same goal reuses the Case');
  assert.equal(gateway.ledger.casesFor(ORIGIN).length, 1);
  const jobsBefore = gateway.ledger.list(ORIGIN).length;
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseId: a.caseId, caseGoal: 'different goal' }), /another goal/);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseId: 'missing' }), /No such case/);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'missing-target', input, caseGoal: 'must not open' }), /target/i);
  assert.equal(gateway.ledger.list(ORIGIN).length, jobsBefore);
  assert.equal(gateway.ledger.casesFor(ORIGIN).length, 1, 'failed routing/target validation leaves no orphan Case');
  const c = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseGoal: 'different digest goal', clientRequestId: 'req-3' }) as any;
  assert.notEqual(c.jobId, a.jobId, 'caseGoal participates in requestDigestInput');
  const freshGoal = 'brand new case with first-submit subscription';
  const caseScoped = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input, caseGoal: freshGoal, clientRequestId: 'req-2',
    notifySessions: [{ target: { originSessionId: 'peer' }, role: 'observer', scope: 'case' }] }) as any;
  assert.equal(gateway.ledger.findCase(ORIGIN, caseScoped.caseId)?.goal, freshGoal);
  assert.ok((gateway as any).state.subscriptions.some((subscription: any) => subscription.scope === 'case'
    && subscription.caseId === caseScoped.caseId && subscription.jobId === undefined), 'first submit materializes a real case subscription');
});

test('caseGoal prepare failures roll back Case, Job and Attempt atomically', async t => {
  const { root, gateway } = await fixture(t);
  mockClient(gateway);
  const casesBefore = gateway.ledger.casesFor(ORIGIN).length;
  const jobsBefore = gateway.ledger.list(ORIGIN).length;
  const attemptsBefore = Object.keys(gateway.ledger.readonlyState().attempts).length;
  const input = { cwd: root, prompt: 'implement' };
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input,
    caseGoal: 'orphan missing parent ref', parentAttemptId: 'att-1' }), /parentJobRef and parentAttemptId/);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input,
    caseGoal: 'orphan unknown parent', parentJobRef: { sourceId: gateway.ledger.sourceId, jobId: 'missing-job' }, parentAttemptId: 'att-1' }), /not found|missing/i);
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET, input,
    caseGoal: 'orphan cross source', parentJobRef: { sourceId: 'another-source', jobId: 'missing-job' }, parentAttemptId: 'att-1' }), /not found|same ledger source/i);
  assert.throws(() => gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: TARGET }, input: { cwd: root, prompt: 'direct' },
    autoCase: { goal: 'direct ledger cross-source rollback' }, parentJobRef: { sourceId: 'another-source', jobId: 'missing-job' }, parentAttemptId: 'att-1' }), /same ledger source/i);
  assert.equal(gateway.ledger.casesFor(ORIGIN).length, casesBefore);
  assert.equal(gateway.ledger.list(ORIGIN).length, jobsBefore);
  assert.equal(Object.keys(gateway.ledger.readonlyState().attempts).length, attemptsBefore);
});

test('routingProfile worker consumes routing.json and records 429 fallback actual route on the step attempt', async t => {
  const { root, gateway } = await fixture(t);
  mkdirSync(join(root, '.1agents', 'roles', 'demo'), { recursive: true });
  writeFileSync(join(root, '.1agents', 'roles', 'demo', 'routing.json'), JSON.stringify(routing()));
  const sent = mockClient(gateway, ['HTTP_429']);
  const { jobId } = seed(gateway, root, { executor: { roleId: 'demo', routingProfile: 'worker' } });
  const result = await dispatch(gateway, jobId, 'executor');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(sent.length, 2);
  assert.equal(sent[0].metadata['1agents'].model, 'deepseek-v4.1');
  assert.equal(sent[1].metadata['1agents'].model, 'grok-4');
  const attempt = gateway.ledger.get(ORIGIN, jobId).attempts.find(a => a.operation === 'step_turn')!;
  assert.equal(attempt.routing?.selected.model, 'grok-4');
  assert.equal(attempt.routing?.fallbacks[0]?.trigger, 'http_429');
  assert.ok((attempt.routing?.elapsedMs ?? -1) >= 0);
  mockClient(gateway, ['HTTP_503']);
  const retry = seed(gateway, root, { executor: { roleId: 'demo', routingProfile: 'worker' } });
  assert.equal((await dispatch(gateway, retry.jobId, 'executor')).status, 'completed');
  const retryAttempt = gateway.ledger.get(ORIGIN, retry.jobId).attempts.find(a => a.operation === 'step_turn')!;
  assert.equal(retryAttempt.routing?.selected.model, 'grok-4');
  assert.equal(retryAttempt.routing?.fallbacks[0]?.trigger, 'http_5xx');
});

test('routingProfile reviewer skips the executor family, is read-only, and all-same-family fails before prepare', async t => {
  const { root, gateway } = await fixture(t);
  const role = join(root, '.1agents', 'roles', 'demo');
  mkdirSync(role, { recursive: true });
  writeFileSync(join(role, 'routing.json'), JSON.stringify(routing()));
  const sent = mockClient(gateway);
  const { jobId } = seed(gateway, root, { checker: { roleId: 'demo', routingProfile: 'reviewer', blind: false } });
  const result = await dispatch(gateway, jobId, 'checker');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(sent[0].metadata['1agents'].model, 'minimax-m3');
  assert.equal(sent[0].metadata['1agents'].sandboxMode, 'read-only');
  assert.match(JSON.stringify(sent[0].message.parts), /read-only/);
  const reviewerAttempt = gateway.ledger.get(ORIGIN, jobId).attempts.find(a => a.operation === 'step_turn')!;
  assert.equal(sent[0].message.parts[0].content.value, (reviewerAttempt.input as any).prompt, 'attempt records the exact dispatched read-only prompt');
  const same = routing();
  same.reviewer.fallbacks = [{ provider: 'same', model: 'deepseek-r1', deliveryMode: 'none', family: 'deepseek' }];
  same.reviewer.primary = { provider: 'same', model: 'deepseek-v4.1', deliveryMode: 'none', family: 'deepseek' };
  writeFileSync(join(role, 'routing.json'), JSON.stringify(same));
  const other = seed(gateway, root, { checker: { roleId: 'demo', routingProfile: 'reviewer' } });
  const before = gateway.ledger.get(ORIGIN, other.jobId).attempts.length;
  const failed = await dispatch(gateway, other.jobId, 'checker');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /collide|family/i);
  assert.equal(gateway.ledger.get(ORIGIN, other.jobId).attempts.length, before, 'invalid reviewer creates zero orphan attempts');
});

test('routingProfile invalid values, pinned-route conflicts, missing peer and symlink escape fail closed before prepare', async t => {
  const { root, gateway } = await fixture(t);
  const role = join(root, '.1agents', 'roles', 'demo');
  mkdirSync(role, { recursive: true });
  writeFileSync(join(role, 'routing.json'), JSON.stringify(routing()));
  const sent = mockClient(gateway);
  for (const config of [{ roleId: 'demo', routingProfile: 'admin' }, { roleId: 'demo', routingProfile: 'worker', provider: 'x', model: 'deepseek-v4.1' }]) {
    const { jobId } = seed(gateway, root, { executor: config });
    const before = gateway.ledger.get(ORIGIN, jobId).attempts.length;
    assert.equal((await dispatch(gateway, jobId, 'executor')).status, 'failed');
    assert.equal(gateway.ledger.get(ORIGIN, jobId).attempts.length, before);
  }
  const noPeer = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, sessions: { checker: { roleId: 'demo', routingProfile: 'reviewer' } } as StepWorkflow['sessions'],
    steps: [{ id: 's1', title: 's', gates: { humanGate: true } }] }, cwd: root });
  const noPeerJob = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: TARGET }, input: { cwd: root },
    stepDefinitions: noPeer.definitions, stepWorkflow: noPeer.workflow, sessions: noPeer.sessions, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  gateway.ledger.markDispatching(noPeerJob.attempt.attemptId);
  gateway.ledger.accept(noPeerJob.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'seed-no-peer' }, { executionStatus: 'working' });
  const noPeerBefore = gateway.ledger.get(ORIGIN, noPeerJob.job.jobId).attempts.length;
  assert.equal((await dispatch(gateway, noPeerJob.job.jobId, 'checker')).status, 'failed');
  assert.equal(gateway.ledger.get(ORIGIN, noPeerJob.job.jobId).attempts.length, noPeerBefore);
  const outside = mkdtempSync(join(tmpdir(), 'routing-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'routing.json'), JSON.stringify(routing()));
  rmSync(join(role, 'routing.json'));
  symlinkSync(join(outside, 'routing.json'), join(role, 'routing.json'));
  const linked = seed(gateway, root, { executor: { roleId: 'demo', routingProfile: 'worker' } });
  assert.equal((await dispatch(gateway, linked.jobId, 'executor')).status, 'failed');
  assert.equal(sent.length, 0);
});

test('checklist runner executes no-shell commands, bounces failures, and rejects missing runner and path escapes', async t => {
  const { root } = await fixture(t);
  const role = join(root, '.1agents', 'roles', 'demo');
  mkdirSync(join(role, 'checks'), { recursive: true });
  writeFileSync(join(role, 'checks', 'pass.mjs'), 'process.exit(0);');
  writeFileSync(join(role, 'checks', 'fail.mjs'), 'console.error("expected bounce");process.exit(7);');
  const checklist = (id: string, script: string) => ({ schemaVersion: 2, roleId: 'demo', artifacts: [], items: [{ id, kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'test', cmd: ['node', script] } }] });
  const input: StepScriptGateInput = { jobId: 'j', stepId: 's', checks: ['custom'], cwd: root, roleDir: '.1agents/roles/demo' };
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', '.1agents/roles/demo/checks/pass.mjs')));
  const runner = createChecklistScriptRunner();
  assert.equal((await runner(input.checks, input)).passed, true);
  assert.equal((await runDefaultScriptGate({ ...input, runner })).passed, true);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', '.1agents/roles/demo/checks/fail.mjs')));
  const failed = await runner(input.checks, input);
  assert.equal(failed.passed, false); assert.equal(failed.failedCheck, 'custom'); assert.match(failed.stderr!, /expected bounce/);
  const missing = checklist('other', '.1agents/roles/demo/checks/pass.mjs');
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(missing));
  assert.equal((await runner(input.checks, input)).passed, false);
  const noRunner = checklist('custom', '.1agents/roles/demo/checks/pass.mjs');
  delete (noRunner.items[0] as any).runner;
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(noRunner));
  assert.equal((await runner(input.checks, input)).passed, false);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', '../outside.mjs')));
  assert.equal((await runner(input.checks, input)).passed, false);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', 'sh')));
  assert.equal((await runner(input.checks, input)).passed, false);
  writeFileSync(join(root, 'outside.mjs'), 'process.exit(0)');
  writeFileSync(join(role, 'outside.mjs'), 'process.exit(0)');
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', '.1agents/roles/demo/outside.mjs')));
  assert.equal((await runner(input.checks, input)).passed, false, 'scripts outside role checks never execute');
  const arbitrary = join(root, 'arbitrary-dir');
  mkdirSync(arbitrary);
  writeFileSync(join(arbitrary, 'checklist.json'), JSON.stringify(checklist('custom', 'checks/pass.mjs')));
  assert.equal((await runner(input.checks, { ...input, roleDir: 'arbitrary-dir' })).passed, false, 'caller-selected role directories never execute');
  symlinkSync(join(root, 'outside.mjs'), join(role, 'checks', 'link.mjs'));
  writeFileSync(join(role, 'checklist.json'), JSON.stringify(checklist('custom', '.1agents/roles/demo/checks/link.mjs')));
  assert.equal((await runner(input.checks, input)).passed, false);
});

test('checklist runner preserves the real l1-gate CLI with an explicit allowed-path boundary', async t => {
  const repo = join(import.meta.dirname, '../../..');
  const root = mkdtempSync(join(tmpdir(), 'workflow-v2-l1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const role = join(root, '.1agents', 'roles', 'pr-delivery');
  mkdirSync(join(role, 'checks'), { recursive: true });
  copyFileSync(join(repo, '.1agents', 'roles', 'pr-delivery', 'checks', 'l1-gate.mjs'), join(role, 'checks', 'l1-gate.mjs'));
  const allowed = ['packages/service/src/a2a/gateway.ts', 'packages/service/src/execution/ledger.ts', 'packages/service/src/execution/step-driver.ts',
    'packages/service/src/execution/step-script-runner.ts', 'packages/service/test/workflow-v2-runtime-bridge.test.ts', 'changelog/2026-12-03.md'].join(',');
  writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [{ id: 'l1_deterministic', kind: 'program', severity: 'must', locked: true, rule: 'run',
    runner: { id: 'l1-gate', cmd: ['node', '.1agents/roles/pr-delivery/checks/l1-gate.mjs', '--worktree', repo,
      '--role-dir', join(repo, '.1agents', 'roles', 'pr-delivery'), '--allowed-paths', allowed] } }] }));
  const result = await createChecklistScriptRunner()(['l1_deterministic'], { jobId: 'j', stepId: 's', checks: ['l1_deterministic'],
    cwd: root, roleDir: '.1agents/roles/pr-delivery' });
  assert.equal(result.passed, true, result.stderr);
  assert.match(result.summary ?? '', /1 program check/);
});

test('execution_submit refuses caller-selected stepRuntime.roleDir before creating a job', async t => {
  const { root, gateway } = await fixture(t);
  mockClient(gateway);
  const arbitrary = join(root, 'arbitrary-dir');
  mkdirSync(arbitrary);
  const before = gateway.ledger.list(ORIGIN).length;
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: TARGET,
    input: { cwd: root, prompt: 'implement', stepWorkflow: { schemaVersion: 2, steps: [{ id: 's1', title: 's', gates: { humanGate: true } }] },
      stepRuntime: { roleDir: arbitrary } } }), /trusted executor role directory/);
  assert.equal(gateway.ledger.list(ORIGIN).length, before);
});

test('gateway.stepAdapter prioritizes explicit runner and default runner receives stepRuntime roleDir', async t => {
  const { root, gateway } = await fixture(t);
  const role = join(root, '.1agents', 'roles', 'demo');
  mkdirSync(role, { recursive: true });
  mkdirSync(join(role, 'checks'), { recursive: true });
  writeFileSync(join(role, 'checks', 'check.mjs'), 'process.exit(0)');
  writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'demo', artifacts: [], items: [{ id: 'custom', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'custom', cmd: ['node', '.1agents/roles/demo/checks/check.mjs'] } }] }));
  const plan = prepareStepWorkflow({ stepWorkflow: { schemaVersion: 2, steps: [{ id: 's1', title: 's', gates: { script: { checks: ['custom'] } } }] }, roleDir: role, cwd: root });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: TARGET }, input: { cwd: root }, stepDefinitions: plan.definitions,
    stepWorkflow: plan.workflow, stepRuntime: plan.runtime, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'seed-script' }, { executionStatus: 'completed', resultSummary: 'done' });
  const realAdapter = (gateway as any).stepAdapter();
  const adapter = { ...realAdapter, runRoleTurn: async () => ({ status: 'completed' as const, sessionId: 'executor-session', outputText: 'done' }) };
  await advanceStepJob(gateway.ledger, adapter, ORIGIN, prepared.job.jobId);
  await advanceStepJob(gateway.ledger, adapter, ORIGIN, prepared.job.jobId);
  assert.equal(gateway.ledger.get(ORIGIN, prepared.job.jobId).steps?.[0]?.status, 'awaiting_approval', 'step-driver passes job.stepRuntime.roleDir to the default runner');
  assert.equal((await runDefaultScriptGate({ jobId: 'j', stepId: 's', checks: ['custom'], cwd: root })).passed, false, 'missing roleDir remains fail-closed');
  let explicitCalls = 0;
  (gateway.config as any).stepScriptRunner = async () => { explicitCalls += 1; return { passed: true }; };
  assert.equal((await (gateway as any).stepAdapter().runScriptGate({ jobId: prepared.job.jobId, stepId: 's1', checks: ['custom'], cwd: root })).passed, true);
  assert.equal(explicitCalls, 1, 'configured runner overrides checklist default');
});
