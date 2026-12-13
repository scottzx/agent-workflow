import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';
import { BIRTH_ITEM_MAX_BYTES, compactBirthItem, emptyTaskHealth, observeTaskHealth } from '../src/execution/workspace-memory.js';

test('birth items stay within 1 KiB and never keep prompt or secret text', () => {
  const item = compactBirthItem({
    jobId: 'job-1', title: 'token=super-secret ' + '标题'.repeat(400), traceId: 'trace-1',
    resultDigest: 'a'.repeat(64), completedAt: '2026-12-13T00:00:00.000Z',
    artifacts: [{ name: 'api_key.txt', sha256: 'b'.repeat(64), body: 'prompt must not survive' }, { name: 'notes.md', sha256: 'c'.repeat(64) }],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(item), 'utf8') <= BIRTH_ITEM_MAX_BYTES);
  assert.equal(JSON.stringify(item).includes('super-secret'), false);
  assert.equal(JSON.stringify(item).includes('prompt must not survive'), false);
  assert.equal(item.artifacts[0]?.name, '[redacted]');
});

test('two gate failures suggest stage0 and a pass resets the streak before five passes suggest downgrade', () => {
  let state = emptyTaskHealth();
  const base = { atomicTaskId: 'task-a', cwd: '/repo', downgradeAfterFirstPass: 5 };
  const first = observeTaskHealth(state, { ...base, attemptId: 'a1', passed: false, at: '2026-12-13T00:00:01.000Z' });
  state = first.state;
  assert.equal(first.suggestion, undefined);
  assert.equal(first.record.consecutiveFailures, 1);
  const second = observeTaskHealth(state, { ...base, attemptId: 'a2', passed: false, at: '2026-12-13T00:00:02.000Z' });
  state = second.state;
  assert.equal(second.suggestion, 'revert-to-stage0');
  const reset = observeTaskHealth(state, { ...base, attemptId: 'a3', passed: true, at: '2026-12-13T00:00:03.000Z' });
  state = reset.state;
  assert.equal(reset.record.consecutiveFailures, 0);
  assert.equal(reset.record.firstPass, 1);
  let suggestion: string | undefined;
  for (let index = 4; index <= 8; index += 1) {
    const next = observeTaskHealth(state, { ...base, attemptId: `a${index}`, passed: true, at: `2026-12-13T00:00:0${index}.000Z` });
    state = next.state;
    if (next.suggestion) suggestion = next.suggestion;
  }
  assert.equal(suggestion, 'downgrade-candidate');
  assert.equal(state.records[reset.record.key]?.firstPass, 6);
  const replay = observeTaskHealth(state, { ...base, attemptId: 'a8', passed: true, at: '2026-12-13T00:00:09.000Z' });
  assert.equal(replay.record.firstPass, 6);
});

class Backend implements A2ABackend {
  async preflight(input: A2APreflightInput) { return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture', ok: true }] }; }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> { return { sessionId: 'session-1', cwd: input.cwd!, agentPreset: input.agentPreset }; }
  async run(): Promise<A2ARunResult> { return { outcome: 'completed', text: 'birth done' }; }
}

test('birth route returns the completed job without prompt and health suggestions stay out of the manifest', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  await mkdir(cwd);
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => { if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res); else void host.handler(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token: '{{SECRET_v7k3mz2q}}' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json', pollIntervalMs: 60_000,
    remotes: { local: { url, token: '{{SECRET_v7k3mz2q}}' } },
    workbench: { reviewerId: 'scott', token: 'w'.repeat(16) },
    taskHealth: { downgradeAfterFirstPass: 5 },
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => { await served.close(); await host.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const submitted = await served.gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local', input: { cwd, prompt: 'SECRET_PROMPT_BODY', agentPreset: 'standard', title: 'Birth sample' } }) as { jobId: string };
  let completed = false;
  for (let attempt = 0; attempt < 50 && !completed; attempt += 1) {
    const view = await served.gateway.invoke('execution_get', { originSessionId: 'pm', jobId: submitted.jobId }) as { executionStatus: string };
    completed = view.executionStatus === 'completed';
    if (!completed) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(completed, true);
  const base = `http://127.0.0.1:${served.port}`;
  const birth = await (await fetch(`${base}/workbench/birth?cwd=${encodeURIComponent(cwd)}&limit=4`, { headers: { authorization: `Bearer ${'w'.repeat(16)}` } })).json() as { items: Array<{ title: string; traceId: string; resultDigest: string | null }> };
  assert.equal(birth.items.length, 1);
  assert.equal(JSON.stringify(birth).includes('SECRET_PROMPT_BODY'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(birth.items[0]), 'utf8') <= BIRTH_ITEM_MAX_BYTES);
  const health = served.gateway as unknown as { noteTaskHealth(attemptId: string, atomicTaskId: string, cwd: string, passed: boolean, jobId?: string): void };
  health.noteTaskHealth('h1', 'task-a', cwd, false, submitted.jobId);
  health.noteTaskHealth('h2', 'task-a', cwd, false, submitted.jobId);
  const view = await (await fetch(`${base}/workbench/task-health?atomicTaskId=task-a`, { headers: { authorization: `Bearer ${'w'.repeat(16)}` } })).json() as { records: Array<{ consecutiveFailures: number; firstPass: number }> };
  assert.equal(view.records[0]?.consecutiveFailures, 2);
  assert.equal(view.records[0]?.firstPass, 0);
  assert.equal(served.gateway.workbenchEvents.snapshotBuffer().some(event => event.name === 'task_health' && event.data.suggestion === 'revert-to-stage0'), true);
  const manifest = await (await fetch(`${base}/manifest`)).text();
  assert.equal(manifest.includes('/workbench/birth'), false);
  assert.equal(manifest.includes('/workbench/task-health'), false);
  assert.equal(manifest.includes('task_health'), false);
});
