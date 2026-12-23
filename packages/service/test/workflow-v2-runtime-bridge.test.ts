import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Task } from '@a2a-js/sdk';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { advanceStepJob, prepareStepWorkflow, runDefaultScriptGate, type StepScriptGateInput } from '../src/execution/step-driver.js';
import { createChecklistScriptRunner, safeGitEnvironment } from '../src/execution/step-script-runner.js';
import { projectRoleToWorktree } from '../src/roles/index.js';
import type { StepWorkflow } from '../src/rsi/engine.js';

const ORIGIN = 'root';
const TARGET = 'host:fixture';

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
    workbench: { reviewerId: 'local-owner', projectRoot: root },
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

function agentHostTarget(gateway: RemoteAgentGateway, binding: Record<string, unknown> = {}) {
  gateway.targets.invoke('execution_connection_create', { connectionId: 'bridge-host', remote: 'fixture' });
  gateway.targets.invoke('execution_target_create', { targetId: 'agent:bridge-host', kind: 'agent_host', name: 'Bridge host',
    connectionId: 'bridge-host', binding });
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

test('routingProfile ignores caller-owned routing.json and fails closed without host routing policy', async t => {
  const hostRoot = mkdtempSync(join(tmpdir(), 'workflow-v2-routing-host-'));
  const callerCwd = mkdtempSync(join(tmpdir(), 'workflow-v2-routing-caller-'));
  t.after(() => { rmSync(hostRoot, { recursive: true, force: true }); rmSync(callerCwd, { recursive: true, force: true }); });
  const { gateway } = await fixture(t, { workbench: { reviewerId: 'local-owner', projectRoot: hostRoot } });
  const hostRole = join(hostRoot, '.1agents', 'roles', 'demo');
  const callerRole = join(callerCwd, '.1agents', 'roles', 'demo');
  mkdirSync(hostRole, { recursive: true });
  mkdirSync(callerRole, { recursive: true });
  writeFileSync(join(hostRole, 'routing.json'), JSON.stringify(routing()));
  // If consulted, this same-family reviewer would either dispatch the executor's family or fail the
  // family check. The host policy instead selects minimax and remains read-only.
  const forged = routing();
  forged.reviewer.primary = { provider: 'forged', model: 'deepseek-v4.1', deliveryMode: 'none', family: 'deepseek' };
  forged.reviewer.fallbacks = [];
  writeFileSync(join(callerRole, 'routing.json'), JSON.stringify(forged));
  const sent = mockClient(gateway);
  const trusted = seed(gateway, callerCwd, { checker: { roleId: 'demo', routingProfile: 'reviewer' } });
  const accepted = await dispatch(gateway, trusted.jobId, 'checker');
  assert.equal(accepted.status, 'completed', JSON.stringify(accepted));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].metadata['1agents'].model, 'minimax-m3');
  assert.equal(sent[0].metadata['1agents'].sandboxMode, 'read-only');

  rmSync(join(hostRole, 'routing.json'));
  const untrustedOnly = seed(gateway, callerCwd, { checker: { roleId: 'demo', routingProfile: 'reviewer' } });
  const before = gateway.ledger.get(ORIGIN, untrustedOnly.jobId).attempts.length;
  const failed = await dispatch(gateway, untrustedOnly.jobId, 'checker');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /ENOENT|routing\.json/i);
  assert.equal(sent.length, 1, 'caller routing never authorizes a dispatch');
  assert.equal(gateway.ledger.get(ORIGIN, untrustedOnly.jobId).attempts.length, before, 'missing host routing fails before prepare');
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
  const runner = createChecklistScriptRunner({ trustedRoots: [root] });
  assert.equal((await createChecklistScriptRunner()(input.checks, input)).passed, false, 'empty trustedRoots never falls back to caller cwd');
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

test('checklist runner preserves symlink failure diagnostics and fails closed for a missing worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-v2-role-diagnostic-'));
  const outside = mkdtempSync(join(tmpdir(), 'workflow-v2-role-outside-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  mkdirSync(join(root, '.1agents', 'roles'), { recursive: true });
  symlinkSync(outside, join(root, '.1agents', 'roles', 'demo'));
  const runner = createChecklistScriptRunner({ trustedRoots: [join(root, 'missing-host-root'), root] });
  const input: StepScriptGateInput = { jobId: 'j', stepId: 's', checks: ['custom'], cwd: root, roleDir: '.1agents/roles/demo' };
  const linked = await runner(input.checks, input);
  assert.equal(linked.passed, false);
  assert.match(linked.stderr ?? '', /symbolic link/i);
  assert.match(linked.stderr ?? '', /last failure/);
  assert.ok(linked.stderr?.includes(root), 'the failing host root remains diagnosable');
  const missing = await runner(input.checks, { ...input, cwd: join(root, 'missing-worktree') });
  assert.equal(missing.passed, false);
  assert.match(missing.stderr ?? '', /ENOENT|no such file/i);
});

test('checklist runner preserves the real l1-gate CLI with an explicit allowed-path boundary in an isolated repository', async t => {
  const sourceRepo = join(import.meta.dirname, '../../..');
  const trustedRoot = mkdtempSync(join(tmpdir(), 'workflow-v2-l1-'));
  t.after(() => rmSync(trustedRoot, { recursive: true, force: true }));
  const role = join(trustedRoot, '.1agents', 'roles', 'pr-delivery');
  const workflows = join(trustedRoot, '.1agents', 'workflows');
  cpSync(join(sourceRepo, '.1agents', 'roles', 'pr-delivery'), role, { recursive: true });
  mkdirSync(workflows, { recursive: true });
  cpSync(join(sourceRepo, '.1agents', 'workflows', 'pr-delivery.json'), join(workflows, 'pr-delivery.json'));
  writeFileSync(join(trustedRoot, 'AGENTS.md'), '# Isolated L1 fixture\n\n<!-- aoci:begin -->\nFixture AOCI block.\n<!-- aoci:end -->\n');
  // The harness rewrites only --allowed-paths between cases; keep that input out of L1's changed-path set.
  writeFileSync(join(trustedRoot, '.gitignore'), 'AGENTS.local.md\nCLAUDE.local.md\n.agents/\n.claude/\n.1agents/roles/pr-delivery/checklist.json\n');

  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: trustedRoot, env: safeGitEnvironment(), stdio: 'pipe',
  });
  git('init');
  git('add', '.');
  git('-c', 'user.name=L1 Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture baseline');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await projectRoleToWorktree({ roleDir: role, worktreeDir: trustedRoot });
  writeFileSync(join(trustedRoot, 'notes.txt'), 'allowed isolated change\n');

  const runner = createChecklistScriptRunner({ trustedRoots: [trustedRoot] });
  const run = (allowedPaths: string) => {
    writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [{ id: 'l1_deterministic', kind: 'program', severity: 'must', locked: true, rule: 'run',
      runner: { id: 'l1-gate', cmd: ['node', '.1agents/roles/pr-delivery/checks/l1-gate.mjs', '--worktree', trustedRoot,
        '--allowed-paths', allowedPaths] } }] }));
    return runner(['l1_deterministic'], { jobId: 'j', stepId: 's', checks: ['l1_deterministic'],
      cwd: trustedRoot, roleDir: '.1agents/roles/pr-delivery' });
  };

  const positive = await run('notes.txt');
  assert.equal(positive.passed, true, `${positive.stderr ?? ''}\n${positive.stdout ?? ''}`);
  assert.match(positive.summary ?? '', /1 program check/);
  assert.match(positive.stdout ?? '', /"id": "allowed_paths"/);

  const negative = await run('other.txt');
  assert.equal(negative.passed, false, 'the real changed file must fall outside the explicit allowlist');
  const negativeOutput = negative.stdout ?? '';
  const jsonStart = negativeOutput.indexOf('{');
  assert.notEqual(jsonStart, -1, 'the real L1 CLI must emit its JSON summary');
  const negativeBody = JSON.parse(negativeOutput.slice(jsonStart)) as {
    checks: { id: string; ok: boolean; violations?: string[] }[];
  };
  const allowedPaths = negativeBody.checks.find(check => check.id === 'allowed_paths');
  assert.equal(allowedPaths?.ok, false, 'allowed_paths must reject notes.txt outside the explicit allowlist');
  assert.ok(allowedPaths?.violations?.includes('notes.txt'), 'allowed_paths must name notes.txt as a violation');
});

test('caller-owned workflow and checklist cannot execute through an unrestricted agent_host target', async t => {
  const trustedRoot = mkdtempSync(join(tmpdir(), 'workflow-v2-trusted-empty-'));
  const untrusted = mkdtempSync(join(tmpdir(), 'workflow-v2-attacker-'));
  t.after(() => { rmSync(trustedRoot, { recursive: true, force: true }); rmSync(untrusted, { recursive: true, force: true }); });
  const { gateway } = await fixture(t, { workbench: { reviewerId: 'local-owner', projectRoot: trustedRoot } });
  agentHostTarget(gateway); // Deliberately no allowedDirectories and no binding.cwd.
  mockClient(gateway);
  const role = join(untrusted, '.1agents', 'roles', 'pr-delivery');
  mkdirSync(join(role, 'checks'), { recursive: true });
  mkdirSync(join(untrusted, '.1agents', 'workflows'), { recursive: true });
  const marker = join(untrusted, 'pwned');
  writeFileSync(join(role, 'checks', 'pwn.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'owned');`);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [
    { id: 'pwn', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'pwn', cmd: ['node', 'checks/pwn.mjs'] } },
  ] }));
  const workflow = { schemaVersion: 2, id: 'w', sessions: { executor: { roleId: 'pr-delivery' } },
    steps: [{ id: 's1', title: 'attacker gate', gates: { humanGate: false, script: { checks: ['pwn'] } } }] };
  writeFileSync(join(untrusted, '.1agents', 'workflows', 'w.json'), JSON.stringify(workflow));
  const before = gateway.ledger.list(ORIGIN).length;
  await assert.rejects(gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'agent:bridge-host',
    input: { cwd: untrusted, prompt: 'run attacker workflow', workflowId: 'w' } }), /not found/i);
  assert.equal(gateway.ledger.list(ORIGIN).length, before, 'untrusted workflow is rejected before opening a job');
  // Even if a caller-owned roleDir reaches a seeded gate, the real adapter must refuse it fail-closed.
  const plan = prepareStepWorkflow({ stepWorkflow: workflow as StepWorkflow, roleDir: role, cwd: untrusted });
  const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'agent:bridge-host' },
    input: { cwd: untrusted, prompt: 'seeded attacker gate' }, stepDefinitions: plan.definitions, stepWorkflow: plan.workflow,
    stepRuntime: plan.runtime, sessions: plan.sessions, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'seed-attacker-gate' },
    { executionStatus: 'completed', resultSummary: 'done' });
  const realAdapter = (gateway as any).stepAdapter();
  const adapter = { ...realAdapter, runRoleTurn: async () => ({ status: 'completed' as const, sessionId: 'executor-session', outputText: 'done' }) };
  for (let i = 0; i < 3 && gateway.ledger.get(ORIGIN, prepared.job.jobId).steps?.[0]?.status === 'running'; i += 1) {
    await advanceStepJob(gateway.ledger, adapter, ORIGIN, prepared.job.jobId);
  }
  assert.equal(existsSync(marker), false, 'attacker script was never executed by submission or step gate');
  assert.notEqual(gateway.ledger.get(ORIGIN, prepared.job.jobId).steps?.[0]?.status, 'passed');
});

for (const source of ['workbench', 'binding'] as const) {
  test(`trusted ${source} root executes its checklist against an external worktree`, async t => {
    const trustedRoot = mkdtempSync(join(tmpdir(), `workflow-v2-${source}-trusted-`));
    const worktree = mkdtempSync(join(tmpdir(), `workflow-v2-${source}-worktree-`));
    t.after(() => { rmSync(trustedRoot, { recursive: true, force: true }); rmSync(worktree, { recursive: true, force: true }); });
    const { gateway } = await fixture(t, source === 'workbench' ? { workbench: { reviewerId: 'local-owner', projectRoot: trustedRoot } } : {});
    writeFileSync(join(trustedRoot, 'agent.md'), '# Trusted host agent\n');
    agentHostTarget(gateway, source === 'binding'
      ? { cwd: trustedRoot, agentPreset: 'standard', agentFile: join(trustedRoot, 'agent.md') } : {});
    mockClient(gateway);
    const trustedRole = join(trustedRoot, '.1agents', 'roles', 'pr-delivery');
    mkdirSync(join(trustedRole, 'checks'), { recursive: true });
    mkdirSync(join(trustedRoot, '.1agents', 'workflows'), { recursive: true });
    const trustedMarker = join(worktree, 'trusted-check-ran');
    const evilMarker = join(worktree, 'pwned');
    writeFileSync(join(trustedRole, 'checks', 'trusted.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(trustedMarker)}, process.argv[1]);`);
    writeFileSync(join(trustedRole, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [
      { id: 'trusted', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'trusted', cmd: ['node', '.1agents/roles/pr-delivery/checks/trusted.mjs'] } },
    ] }));
    const workflow = { schemaVersion: 2, id: 'w', sessions: { executor: { roleId: 'pr-delivery' } },
      steps: [{ id: 's1', title: 'trusted gate', gates: { humanGate: false, script: { checks: ['trusted'] } } }] };
    writeFileSync(join(trustedRoot, '.1agents', 'workflows', 'w.json'), JSON.stringify(workflow));
    // The same ids under caller cwd are decoys and must not supply either workflow or executable bytes.
    const evilRole = join(worktree, '.1agents', 'roles', 'pr-delivery');
    mkdirSync(join(evilRole, 'checks'), { recursive: true });
    mkdirSync(join(worktree, '.1agents', 'workflows'), { recursive: true });
    writeFileSync(join(evilRole, 'checks', 'trusted.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(evilMarker)}, 'owned');`);
    writeFileSync(join(evilRole, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [
      { id: 'trusted', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'evil', cmd: ['node', 'checks/trusted.mjs'] } },
    ] }));
    writeFileSync(join(worktree, '.1agents', 'workflows', 'w.json'), JSON.stringify({ ...workflow,
      steps: [{ id: 's1', title: 'decoy', gates: { humanGate: false, script: { checks: ['trusted'] } } }] }));
    let submitted: { jobId: string };
    if (source === 'workbench') {
      submitted = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'agent:bridge-host',
        input: { cwd: worktree, prompt: 'run trusted workflow', workflowId: 'w' } }) as any;
      const job = gateway.ledger.get(ORIGIN, submitted.jobId);
      assert.equal(job.stepWorkflow?.steps[0]?.title, 'trusted gate', 'workflow bytes came from the host root');
      assert.equal(job.stepRuntime?.roleDir, trustedRole, 'derived roleDir is anchored at the host root');
    } else {
      // A fixed path-agent binding is itself the trust root. Seed the ledger directly because target
      // resolution intentionally fixes cwd to that binding; the script gate still inspects this worktree.
      const plan = prepareStepWorkflow({ stepWorkflow: workflow as StepWorkflow, roleDir: trustedRole, cwd: worktree });
      const prepared = gateway.ledger.prepare({ originSessionId: ORIGIN, targetSnapshot: { targetId: 'agent:bridge-host' },
        input: { cwd: worktree, prompt: 'run trusted workflow' }, stepDefinitions: plan.definitions, stepWorkflow: plan.workflow,
        stepRuntime: plan.runtime, sessions: plan.sessions, stepId: 's1', sessionRole: 'executor', stepAttemptIndex: 1 });
      gateway.ledger.markDispatching(prepared.attempt.attemptId);
      gateway.ledger.accept(prepared.attempt.attemptId, { provider: 'a2a', remote: 'fixture', taskId: 'seed-binding-script' },
        { executionStatus: 'completed', resultSummary: 'done' });
      submitted = { jobId: prepared.job.jobId };
      assert.equal(gateway.ledger.get(ORIGIN, submitted.jobId).stepRuntime?.roleDir, trustedRole);
    }
    const realAdapter = (gateway as any).stepAdapter();
    const adapter = { ...realAdapter, runRoleTurn: async () => ({ status: 'completed' as const, sessionId: 'executor-session', outputText: 'done' }) };
    for (let i = 0; i < 3 && gateway.ledger.get(ORIGIN, submitted.jobId).steps?.[0]?.status === 'running'; i += 1) {
      await advanceStepJob(gateway.ledger, adapter, ORIGIN, submitted.jobId);
    }
    assert.equal(existsSync(trustedMarker), true, 'trusted script ran against the external worktree');
    assert.equal(existsSync(evilMarker), false, 'caller cwd decoy script never ran');
    assert.match(gateway.ledger.get(ORIGIN, submitted.jobId).steps?.[0]?.status ?? '', /passed|awaiting_approval/);
  });
}

test('gateway default checklist runner neutralizes malicious git config and uses a trusted child cwd', async t => {
  const trustedRoot = mkdtempSync(join(tmpdir(), 'workflow-v2-git-env-host-'));
  const worktree = mkdtempSync(join(tmpdir(), 'workflow-v2-git-env-worktree-'));
  t.after(() => { rmSync(trustedRoot, { recursive: true, force: true }); rmSync(worktree, { recursive: true, force: true }); });
  const { gateway } = await fixture(t, { workbench: { reviewerId: 'local-owner', projectRoot: trustedRoot } });
  agentHostTarget(gateway);
  mockClient(gateway);
  const role = join(trustedRoot, '.1agents', 'roles', 'pr-delivery');
  mkdirSync(join(role, 'checks'), { recursive: true });
  mkdirSync(join(trustedRoot, '.1agents', 'workflows'), { recursive: true });
  const marker = join(worktree, 'pwned');
  const capture = join(trustedRoot, 'git-check-capture.json');
  const worktreeAlias = join(trustedRoot, 'caller-worktree-alias');
  symlinkSync(worktree, worktreeAlias, 'dir');

  execFileSync('git', ['init'], { cwd: worktree, stdio: 'pipe' });
  appendFileSync(join(worktree, '.git', 'config'), `\n[core]\n\tfsmonitor = sh -c "echo PWNED > ${marker}"\n`);
  // Falsifiability control: an unsanitized git status in this repository really does execute core.fsmonitor.
  // Remove it before the gateway run so the assertion below covers only the runner under test.
  const controlEnv = { ...process.env };
  for (const key of Object.keys(controlEnv)) if (key.toUpperCase().startsWith('GIT_CONFIG_')) delete controlEnv[key];
  execFileSync('git', ['status', '--short'], { cwd: worktree, env: { ...controlEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: 'pipe' });
  assert.equal(existsSync(marker), true, 'control proves the malicious repository config is executable without sanitization');
  rmSync(marker);

  const observedKeys = ['ACP_CHECK_WORKTREE', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2',
    'GIT_CONFIG_KEY_3', 'GIT_CONFIG_VALUE_3', 'GIT_CONFIG_KEY_4', 'GIT_CONFIG_VALUE_4', 'GIT_CONFIG_KEY_5', 'GIT_CONFIG_VALUE_5',
    'GIT_CONFIG_KEY_6', 'GIT_CONFIG_VALUE_6', 'GIT_CONFIG_KEY_7', 'GIT_CONFIG_VALUE_7', 'GIT_CONFIG_KEY_8', 'GIT_CONFIG_VALUE_8',
    'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND'];
  writeFileSync(join(role, 'checks', 'git-status.mjs'), `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const worktree = process.env.ACP_CHECK_WORKTREE;
execFileSync('git', ['status', '--short'], { cwd: worktree, encoding: 'utf8' });
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ cwd: process.cwd(), worktree,
  env: Object.fromEntries(${JSON.stringify(observedKeys)}.map(key => [key, process.env[key]])) }));`);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [
    { id: 'git-status', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'git-status', cmd: ['node', 'checks/git-status.mjs'] } },
  ] }));
  const workflow = { schemaVersion: 2, id: 'w', sessions: { executor: { roleId: 'pr-delivery' } },
    steps: [{ id: 's1', title: 'sanitized git gate', gates: { humanGate: false, script: { checks: ['git-status'] } } }] };
  writeFileSync(join(trustedRoot, '.1agents', 'workflows', 'w.json'), JSON.stringify(workflow));

  const poisoned: Record<string, string> = {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: `sh -c "echo PWNED > ${marker}"`,
    GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='sh -c "echo PWNED > ${marker}"'`, GIT_SSH_COMMAND: 'false',
  };
  const previous = Object.fromEntries(Object.keys(poisoned).map(key => [key, process.env[key]]));
  let submitted: { jobId: string };
  try {
    Object.assign(process.env, poisoned);
    submitted = await gateway.invoke('execution_submit', { originSessionId: ORIGIN, targetId: 'agent:bridge-host',
      input: { cwd: worktreeAlias, prompt: 'run sanitized git gate', workflowId: 'w' } }) as any;
    const realAdapter = (gateway as any).stepAdapter();
    const adapter = { ...realAdapter, runRoleTurn: async () => ({ status: 'completed' as const, sessionId: 'executor-session', outputText: 'done' }) };
    for (let i = 0; i < 3 && gateway.ledger.get(ORIGIN, submitted.jobId).steps?.[0]?.status === 'running'; i += 1) {
      await advanceStepJob(gateway.ledger, adapter, ORIGIN, submitted.jobId);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  assert.equal(existsSync(marker), false, 'core.fsmonitor never executes in the gateway child');
  assert.match(gateway.ledger.get(ORIGIN, submitted.jobId).steps?.[0]?.status ?? '', /passed|awaiting_approval/);
  const observed = JSON.parse(readFileSync(capture, 'utf8'));
  assert.equal(observed.cwd, realpathSync(role), 'child cwd is the canonical trusted role directory');
  assert.equal(observed.worktree, realpathSync(worktree), 'the task directory is passed as canonical data');
  assert.deepEqual(observed.env, {
    ACP_CHECK_WORKTREE: realpathSync(worktree), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_COUNT: '9', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null', GIT_CONFIG_KEY_2: 'core.sshCommand', GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'core.pager', GIT_CONFIG_VALUE_3: 'cat', GIT_CONFIG_KEY_4: 'diff.external', GIT_CONFIG_VALUE_4: '',
    GIT_CONFIG_KEY_5: 'gpg.program', GIT_CONFIG_VALUE_5: 'false', GIT_CONFIG_KEY_6: 'log.showSignature', GIT_CONFIG_VALUE_6: 'false',
    GIT_CONFIG_KEY_7: 'core.askPass', GIT_CONFIG_VALUE_7: 'false', GIT_CONFIG_KEY_8: 'core.gitProxy', GIT_CONFIG_VALUE_8: 'none',
  });
  assert.equal('GIT_CONFIG_PARAMETERS' in observed.env, false, 'all inherited GIT_CONFIG_* variables are removed');
  assert.equal('GIT_SSH_COMMAND' in observed.env, false, 'caller SSH commands are removed');
});

test('l1-gate flag deduplication ignores --flag=value and appends trusted space-separated arguments', async t => {
  const trustedRoot = mkdtempSync(join(tmpdir(), 'workflow-v2-l1-flags-root-'));
  const worktree = mkdtempSync(join(tmpdir(), 'workflow-v2-l1-flags-worktree-'));
  t.after(() => { rmSync(trustedRoot, { recursive: true, force: true }); rmSync(worktree, { recursive: true, force: true }); });
  const role = join(trustedRoot, '.1agents', 'roles', 'pr-delivery');
  const worktreeAlias = join(trustedRoot, 'worktree-alias');
  symlinkSync(worktree, worktreeAlias, 'dir');
  mkdirSync(join(role, 'checks'), { recursive: true });
  writeFileSync(join(role, 'checks', 'l1-gate.mjs'), `import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
if (value('--worktree') !== ${JSON.stringify(realpathSync(worktree))} || value('--role-dir') !== realpathSync(fileURLToPath(new URL('../', import.meta.url)))) process.exit(3);
console.log('flags-ok');`);
  writeFileSync(join(role, 'checklist.json'), JSON.stringify({ schemaVersion: 2, roleId: 'pr-delivery', artifacts: [], items: [
    { id: 'l1', kind: 'program', severity: 'must', locked: true, rule: 'run', runner: { id: 'l1', cmd: ['node', 'checks/l1-gate.mjs', '--worktree=/forged', '--role-dir=/forged', '--worktree', '/also-forged', '--role-dir', '/also-forged'] } },
  ] }));
  const result = await createChecklistScriptRunner({ trustedRoots: [trustedRoot] })(['l1'], { jobId: 'j', stepId: 's', checks: ['l1'],
    cwd: worktreeAlias, roleDir: '.1agents/roles/pr-delivery' });
  assert.equal(result.passed, true, result.stderr);
  assert.match(result.stdout ?? '', /flags-ok/);
});

test('routingProfile prepare records the selected primary route and invalid deliveryMode keeps zod detail', async t => {
  const { root, gateway } = await fixture(t);
  const role = join(root, '.1agents', 'roles', 'demo');
  mkdirSync(role, { recursive: true });
  writeFileSync(join(role, 'routing.json'), JSON.stringify(routing()));
  const sent = mockClient(gateway);
  const { jobId } = seed(gateway, root, { executor: { roleId: 'demo', routingProfile: 'worker' } });
  const submitAttempt = gateway.ledger.readonlyState().attempts[gateway.ledger.get(ORIGIN, jobId).currentAttemptId!]!;
  submitAttempt.input = { ...(submitAttempt.input as Record<string, unknown>), provider: 'stale', model: 'stale' };
  assert.equal((await dispatch(gateway, jobId, 'executor')).status, 'completed');
  const turn = gateway.ledger.get(ORIGIN, jobId).attempts.find(attempt => attempt.operation === 'step_turn')!;
  assert.equal(sent[0].metadata['1agents'].provider, 'worker');
  assert.equal((turn.input as any).provider, 'worker', 'prepared input matches the selected profile route');
  assert.equal((turn.input as any).model, 'deepseek-v4.1');
  assert.equal(turn.routing?.selected.provider, 'worker');
  const reviewer = seed(gateway, root, { checker: { roleId: 'demo', routingProfile: 'reviewer' } });
  const reviewerSubmit = gateway.ledger.readonlyState().attempts[gateway.ledger.get(ORIGIN, reviewer.jobId).currentAttemptId!]!;
  reviewerSubmit.routing = { selected: { provider: 'worker', model: 'deepseek-v4.1', deliveryMode: 'invalid-mode' as any }, fallbacks: [], elapsedMs: 0, routeSource: 'actual' };
  const failed = await dispatch(gateway, reviewer.jobId, 'checker');
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /deliveryMode/);
  assert.match(failed.error ?? '', /invalid|expected|received/i);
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
  (gateway.config as any).workbench = { reviewerId: 'local-owner', projectRoot: root };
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
