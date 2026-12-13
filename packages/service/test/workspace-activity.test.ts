import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteAgentGateway, serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';
import { activityKey, canonicalWorkspacePath, decideWorkspace, emptyWorkspaceActivity, observeWorkspaceDispatch, projectWorkspaceActivity, type WorkspaceActivityState } from '../src/execution/workspace-activity.js';

const DAY = 24 * 60 * 60 * 1000;
const settings = { deviceId: 'local', archiveAfterMs: 30 * DAY, sentinelWindowMs: 7 * DAY, sentinelHits: 3, residentCwds: [] as string[] };

test('activity key reserves deviceId and archive wakes when a newer job exists', () => {
  const now = Date.parse('2026-12-12T00:00:00.000Z');
  const stale = new Date(now - 31 * DAY).toISOString();
  const fresh = new Date(now - DAY).toISOString();
  const view = projectWorkspaceActivity({
    settings, now, residentCwds: ['/repo', '/old'],
    jobs: [{ cwd: '/repo', updatedAt: fresh }, { cwd: '/old', updatedAt: stale }, { cwd: '/other', updatedAt: fresh }],
  });
  assert.equal(view.items.find(item => item.cwd === '/repo')?.archived, false);
  assert.equal(view.items.find(item => item.cwd === '/old')?.archived, true);
  assert.equal(view.items.find(item => item.cwd === '/other')?.archived, false);
  assert.equal(activityKey('local', '/repo'), view.items.find(item => item.cwd === '/repo')?.key);
  const absent = projectWorkspaceActivity({ settings, now, residentCwds: ['/never'], jobs: [], archiveAfterMs: 1 });
  assert.equal(absent.items[0]?.lastActivatedAt, null);
  assert.equal(absent.items[0]?.archived, true);
});

test('three dispatches open one persistent decision and ignore silences the same workspace', () => {
  let state: WorkspaceActivityState = emptyWorkspaceActivity();
  const cwd = '/work';
  for (let index = 1; index <= 4; index += 1) {
    const observed = observeWorkspaceDispatch(state, settings, {
      cwd, jobId: `job-${index}`, at: new Date(Date.parse('2026-12-01T00:00:00.000Z') + index * 1000).toISOString(), decisionId: 'wsd-1',
    });
    state = observed.state;
    assert.equal(observed.opened?.decisionId, index === 3 ? 'wsd-1' : undefined);
  }
  assert.equal(state.decisions.length, 1);
  const ignored = decideWorkspace(state, { decisionId: 'wsd-1', choice: 'ignore', silenceMs: DAY, now: '2026-12-02T00:00:00.000Z', decidedBy: { kind: 'person', id: 'scott', via: 'page' } });
  assert.equal(decideWorkspace(state, { decisionId: 'wsd-1', choice: 'ignore', silenceMs: DAY, now: '2026-12-02T00:00:00.000Z', decidedBy: { kind: 'person', id: 'scott', via: 'relay' } }).decidedAt, ignored.decidedAt);
  assert.throws(() => decideWorkspace(state, { decisionId: 'wsd-1', choice: 'promote', now: '2026-12-02T00:00:00.000Z', decidedBy: { kind: 'person', id: 'scott', via: 'page' } }), /different choice/);
  const duringSilence = observeWorkspaceDispatch(state, settings, { cwd, jobId: 'job-5', at: '2026-12-02T01:00:00.000Z', decisionId: 'wsd-2' });
  assert.equal(duringSilence.opened, undefined);
  assert.equal(duringSilence.state.decisions.length, 1);
  const resident = observeWorkspaceDispatch(emptyWorkspaceActivity(), { ...settings, residentCwds: [cwd] }, { cwd, jobId: 'job-r', at: '2026-12-02T00:00:00.000Z', decisionId: 'wsd-r' });
  assert.deepEqual(resident.state.hits, {});
});

class Backend implements A2ABackend {
  async preflight(input: A2APreflightInput) { return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture', ok: true }] }; }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> { return { sessionId: 'session-1', cwd: input.cwd!, agentPreset: input.agentPreset }; }
  async run(target: A2ATarget, _prompt: string): Promise<A2ARunResult> { return { outcome: 'completed', text: `done ${target.cwd}` }; }
}

async function started(t: TestContext, workspaceActivity?: A2AGatewayConfig['workspaceActivity']) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-activity-'));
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
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url, stateDirectory: join(root, 'host'), token: 'token-token-token-token' });
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'gateway'), port: 0, storageBackend: 'json', pollIntervalMs: 60_000,
    remotes: { local: { url, token: 'token-token-token-token' } },
    sessionHosts: { 'dsh-local': { kind: 'dsh', url: 'http://127.0.0.1:9', timeoutMs: 100 } },
    workbench: { reviewerId: 'scott', pageRelaySecret: 'r'.repeat(32), token: 'w'.repeat(16) },
    ...(workspaceActivity ? { workspaceActivity } : {}),
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => { await served.close(); await host.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { cwd, served, root };
}

test('persistent resident capability suppresses sentinel decisions for its home cwd', async t => {
  const { cwd, served } = await started(t, { sentinelWindowMs: DAY, sentinelHits: 3, residentCwds: [] });
  served.gateway.sessions.declareCapabilities({
    originSessionId: 'resident-pm', host: 'dsh-local', sessionId: 'resident-pm',
    capabilities: { pm: true, resident: true, homeCwd: cwd },
  });
  for (const name of ['one', 'two', 'three']) {
    await served.gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local', clientRequestId: `resident-${name}`, input: { cwd, prompt: name, agentPreset: 'standard' } });
  }
  assert.equal(served.gateway.workspaceDecisionsView().decisions.length, 0);
  assert.equal(served.gateway.workbenchEvents.snapshotBuffer().some(event => event.name === 'workspace_decision'), false);
});

test('gateway opens one decision on the third dispatch, survives restart, and keeps manifest unchanged', async t => {
  const { cwd, served, root } = await started(t, { sentinelWindowMs: DAY, sentinelHits: 3, residentCwds: [] });
  const submit = (name: string) => served.gateway.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local', clientRequestId: name, input: { cwd, prompt: name, agentPreset: 'standard' } });
  await submit('one'); await submit('two');
  assert.equal(served.gateway.workspaceDecisionsView().decisions.length, 0);
  await submit('three'); await submit('four');
  const decisions = served.gateway.workspaceDecisionsView().decisions;
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.status, 'pending');
  assert.deepEqual(decisions[0]?.triggerJobIds.length, 3);
  assert.equal(served.gateway.workbenchEvents.snapshotBuffer().some(event => event.name === 'workspace_decision'), true);
  const canonical = canonicalWorkspacePath(cwd);
  const activity = served.gateway.workspaceActivityView({ residentCwds: [canonical, join(root, 'never-used')], archiveAfterMs: 60 * 60 * 1000 });
  assert.equal(activity.items.find(item => item.cwd === canonical)?.archived, false);
  assert.equal(activity.items.find(item => item.cwd === canonicalWorkspacePath(join(root, 'never-used')))?.archived, true);
  const base = `http://127.0.0.1:${served.port}`;
  const manifest = await (await fetch(`${base}/manifest`)).text();
  assert.equal(manifest.includes('workspace_decision'), false);
  assert.equal(manifest.includes('workbench/activity'), false);
  const denied = await fetch(`${base}/workbench/activity/decisions/${decisions[0]!.decisionId}`, { method: 'POST', headers: { authorization: `Bearer ${'w'.repeat(16)}`, 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'promote' }) });
  assert.equal(denied.status, 403);
  const accepted = await fetch(`${base}/workbench/activity/decisions/${decisions[0]!.decisionId}`, { method: 'POST', headers: { authorization: `Bearer ${'w'.repeat(16)}`, 'x-workbench-page-relay': 'r'.repeat(32), 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'ignore', silenceMs: 60_000 }) });
  assert.equal(accepted.status, 200);
  const replay = await fetch(`${base}/workbench/activity/decisions/${decisions[0]!.decisionId}`, { method: 'POST', headers: { authorization: `Bearer ${'w'.repeat(16)}`, 'x-workbench-page-relay': 'r'.repeat(32), 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'ignore', silenceMs: 60_000 }) });
  assert.equal(replay.status, 200);
  await served.close();
  const restarted = new RemoteAgentGateway({ ...served.gateway.config, stateDirectory: join(root, 'gateway') });
  t.after(() => restarted.close());
  assert.equal(restarted.workspaceDecisionsView().decisions[0]?.choice, 'ignore');
  await restarted.invoke('execution_submit', { originSessionId: 'pm', targetId: 'legacy:local', clientRequestId: 'five', input: { cwd, prompt: 'five', agentPreset: 'standard' } });
  assert.equal(restarted.workspaceDecisionsView().decisions.length, 1);
});
