/**
 * Integration coverage for T2: a structured read-only permission that clears the policy is answered
 * in-process. No pending card, no desktop/origin/subscriber notice, no ProcessRequest row. Everything
 * else (including a missing argv or an escalation) keeps the human gate.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';

const token = 'readonly-auto-allow-token';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'readonly-auto-'));
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000,
    workbench: { token, reviewerId: 'local-owner', allowedOrigins: ['allowed-root'] },
  };
  const host = await serveA2AGateway(config, { report: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${host.port}` + path, {
    ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  return { root, host, request, gateway: host.gateway };
}

function seed(gateway: any, cwd: string, input: Record<string, unknown> = {}) {
  const prepared = gateway.ledger.prepare({ originSessionId: 'allowed-root', title: '只读自动放行测试',
    targetSnapshot: { targetId: 'host:host', cwd }, input });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.accept(prepared.attempt.attemptId, { taskId: 'task-ro', sessionId: 'dsh-1' }, { executionStatus: 'working' });
  return { jobId: prepared.job.jobId as string, attemptId: prepared.attempt.attemptId as string };
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('T2: policy-approved read resolves without a pending card or notification', async t => {
  const { root, request, gateway } = await fixture(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const file = join(workspace, 'a.md');
  await writeFile(file, 'hello');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.md'), 'secret');
  await symlink(outside, join(workspace, 'escape'));
  const { jobId, attemptId } = seed(gateway, workspace);
  const previous = process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW;
  process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = '1';
  t.after(() => { if (previous === undefined) delete process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW; else process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = previous; });

  const body = { jobId, attemptId, sessionId: 'dsh-1', kind: 'permission', toolTitle: 'cat', toolKind: 'read',
    argv: ['cat', file], paths: [file], risk: 'low', requestId: 'prc-auto-1' };
  const response = await request(`/workbench/tasks/${jobId}/process-requests`, post(body));
  assert.equal(response.status, 200);
  const view = await response.json() as any;
  assert.equal(view.status, 'answered');
  assert.equal(view.answer.outcome, 'approved');
  assert.equal(view.answer.decidedBy.kind, 'policy');
  assert.equal((gateway as any).state.processRequests?.length ?? 0, 0);
  const single = await request(`/workbench/tasks/${jobId}/process-requests/prc-auto-1`);
  assert.equal(single.status, 200);
  assert.equal((await single.json() as any).answer.decidedBy.kind, 'policy');
  const events = gateway.ledger.snapshot().events.filter((event: any) => event.jobId === jobId);
  const auto = events.find((event: any) => event.type === 'process.auto_allowed');
  assert.ok(auto, 'auto-allow audit event is recorded');
  const audit = auto.data as { decidedBy?: string; relativePaths?: string[] };
  assert.equal(JSON.stringify(audit).includes(file), false);
  assert.equal(audit.decidedBy, 'policy');

  // A symlink escape is not declared as a root and must still open a human card.
  const escape = await request(`/workbench/tasks/${jobId}/process-requests`, post({ ...body, requestId: 'prc-auto-2',
    paths: [join(workspace, 'escape', 'secret.md')], argv: ['cat', join(workspace, 'escape', 'secret.md')] }));
  assert.equal(escape.status, 200);
  assert.equal((await escape.json() as any).status, 'pending');
  assert.equal((gateway as any).state.processRequests?.length ?? 0, 1);
});

test('T2: dry-run records the would-be decision but keeps the human gate', async t => {
  const { root, request, gateway } = await fixture(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const file = join(workspace, 'a.md');
  await writeFile(file, 'hello');
  const { jobId, attemptId } = seed(gateway, workspace);
  const previousAllow = process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW;
  const previousDry = process.env.ONEAGENTS_A2A_READONLY_DRY_RUN;
  process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = '1';
  process.env.ONEAGENTS_A2A_READONLY_DRY_RUN = '1';
  t.after(() => {
    if (previousAllow === undefined) delete process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW; else process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = previousAllow;
    if (previousDry === undefined) delete process.env.ONEAGENTS_A2A_READONLY_DRY_RUN; else process.env.ONEAGENTS_A2A_READONLY_DRY_RUN = previousDry;
  });
  const response = await request(`/workbench/tasks/${jobId}/process-requests`, post({ jobId, attemptId, sessionId: 'dsh-1',
    kind: 'permission', toolTitle: 'cat', toolKind: 'read', argv: ['cat', file], paths: [file], risk: 'low', requestId: 'prc-dry-1' }));
  assert.equal((await response.json() as any).status, 'pending');
  const events = gateway.ledger.snapshot().events.filter((event: any) => event.jobId === jobId);
  assert.ok(events.some((event: any) => event.type === 'process.auto_allow_dry_run'));
});

test('S1: a conflicting requestId is refused before policy evaluation', async t => {
  const { root, request, gateway } = await fixture(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const file = join(workspace, 'a.md');
  await writeFile(file, 'hello');
  const { jobId, attemptId } = seed(gateway, workspace);
  const previous = process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW;
  process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = '1';
  t.after(() => { if (previous === undefined) delete process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW; else process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = previous; });

  // Open a pending card for this requestId first (policy disabled by sending an escalation).
  const first = await request(`/workbench/tasks/${jobId}/process-requests`, post({ jobId, attemptId, sessionId: 'dsh-1',
    kind: 'permission', toolTitle: 'Bash', toolKind: 'read', argv: ['cat', file], paths: [file], risk: 'low',
    escalation: true, requestId: 'prc-conflict' }));
  assert.equal((await first.json() as any).status, 'pending');
  // A replay with the same facts returns the stored card.
  const replay = await request(`/workbench/tasks/${jobId}/process-requests`, post({ jobId, attemptId, sessionId: 'dsh-1',
    kind: 'permission', toolTitle: 'Bash', toolKind: 'read', argv: ['cat', file], paths: [file], risk: 'low',
    escalation: true, requestId: 'prc-conflict' }));
  assert.equal(replay.status, 200);
  // A conflicting replay must fail as idempotency_conflict, never become an auto-allow.
  const conflict = await request(`/workbench/tasks/${jobId}/process-requests`, post({ jobId, attemptId, sessionId: 'dsh-1',
    kind: 'permission', toolTitle: 'Bash', toolKind: 'read', argv: ['rm', file], paths: [file], risk: 'low',
    escalation: true, requestId: 'prc-conflict' }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as any).error, 'idempotency_conflict');
  assert.equal((gateway as any).state.processRequests?.length ?? 0, 1);
});

test('S2: audit paths are relative to the attempt cwd, not the gateway process cwd', async t => {
  const { root, request, gateway } = await fixture(t);
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const file = join(workspace, 'a.md');
  await writeFile(file, 'hello');
  const { jobId, attemptId } = seed(gateway, workspace);
  const previous = process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW;
  process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = '1';
  t.after(() => { if (previous === undefined) delete process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW; else process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW = previous; });
  await request(`/workbench/tasks/${jobId}/process-requests`, post({ jobId, attemptId, sessionId: 'dsh-1',
    kind: 'permission', toolTitle: 'cat', toolKind: 'read', argv: ['cat', file], paths: [file], risk: 'low', requestId: 'prc-root' }));
  const events = gateway.ledger.snapshot().events.filter((event: any) => event.type === 'process.auto_allowed');
  const audit = events.at(-1)?.data as { relativePaths?: string[] } | undefined;
  assert.deepEqual(audit?.relativePaths, ['a.md']);
});
