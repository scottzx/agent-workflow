/**
 * PR-T2 CR S4 (closed in PR-T3): rebuilding the result metadata must not lose the host's usage sample.
 *
 * The failure this pins down: `createA2AResultMetadata` TAKES the recorded usage slot, so a later
 * rebuild (the executor's catch branch, entered when `saveA2AResultMetadata` throws) finds the slot
 * empty. Without an explicit pass-through the rebuild publishes metadata with NO `usage` field, silently
 * discarding a measurement the host really reported for a turn that actually ran.
 *
 * The test drives the real A2A server and a real client: the backend removes the admitted job directory
 * after the turn, which makes the result-record write fail exactly once — the only way into that branch.
 */
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { GetTaskRequest, SendMessageRequest, TaskState, type Task } from '@a2a-js/sdk';
import { ClientFactory } from '@a2a-js/sdk/client';
import { createA2AServer } from '../src/a2a/server.js';
import { runA2APreflight } from '../src/a2a/preflight.js';
import { recordHostUsage, takeHostUsage, type A2AHostUsage, type A2AResultMetadata } from '../src/a2a/result-metadata.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

const usage: A2AHostUsage = { tokens: 4321, cachedTokens: 1200, outputTokens: 321, costUsd: 0.0075,
  maxConcurrency: 2, sampledAt: '2026-12-05T09:00:05.000Z' };

test('S4: a completed turn whose record write fails keeps the consumed usage in the rebuilt metadata', { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-ok-')));
  const state = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-ok-state-')));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const jobDirectory = join(root, 'job');
  const requestIds: string[] = [];
  const backend: A2ABackend = {
    async prepare(input: A2APrepareInput): Promise<A2ATarget> {
      const preflight = await runA2APreflight({ cwd: input.cwd!, ...input.preflight });
      return { sessionId: 'usage-session', cwd: preflight.cwd, preflight };
    },
    async run(_target: A2ATarget, _prompt: string, runOptions: { signal: AbortSignal; requestId?: string }): Promise<A2ARunResult> {
      if (runOptions.requestId) { requestIds.push(runOptions.requestId); recordHostUsage(runOptions.requestId, usage); }
      // Delete the job directory AFTER preflight admitted it and BEFORE the record is written.
      await rm(jobDirectory, { recursive: true, force: true });
      return { outcome: 'completed', text: 'turn finished with usage' };
    },
  };
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    const handler = req.url === '/.well-known/agent-card.json' ? host.cardHandler : host.handler;
    void handler(req, res).catch(error => res.destroy(error));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(root), stateDirectory: state, publicUrl: origin,
    token: '{{SECRET_s4hosttok2}}', defaultCwd: root });
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  // The directory must exist for preflight; create it before the send.
  await (await import('node:fs/promises')).mkdir(jobDirectory, { recursive: true });
  const client = await new ClientFactory().createFromUrl(origin);
  const auth = { serviceParameters: { Authorization: 'Bearer {{SECRET_s4hosttok2}}' } };
  const sent = await client.sendMessage(SendMessageRequest.fromJSON({
    message: { messageId: 'msg-s4-rebuild', role: 'ROLE_USER', parts: [{ text: 'run the turn' }] },
    metadata: { '1agents': { preflight: { jobDirectory }, resultContract: { jobId: 'usage-rebuild' } } },
    configuration: { returnImmediately: false },
  }), auth);
  assert.ok('id' in sent);
  const task = await client.getTask(GetTaskRequest.fromJSON({ id: sent.id }), auth);
  const metadata = (task.metadata?.['1agents'] as { result: A2AResultMetadata } | undefined)?.result;
  assert.ok(metadata, 'the task publishes system metadata');
  // The turn completed; the record write failed; the catch branch rebuilt the metadata.
  assert.equal(metadata.outcome, 'failed', 'a failed record write is reported as a failed round');
  assert.equal(metadata.validation.code, 'result-record-write-failed');
  // S4: the rebuild must still carry the sample the host reported and the first build consumed.
  assert.ok(metadata.usage, 'the rebuilt metadata must not drop a measurement the host reported');
  assert.deepEqual(metadata.usage, usage, 'every host-reported field survives the rebuild verbatim');
  assert.equal(requestIds.length, 1, 'exactly one turn ran');
  assert.equal(takeHostUsage(requestIds[0]!), undefined, 'and its slot is consumed exactly once');
});

/**
 * PR-T4: the DIRECT channel — `A2ARunResult.usage`.
 *
 * The live-network defect this pins down: a DSH process that hot-reloads its plugin can hold two module
 * instances of `result-metadata.js` at once. `a2a-executor.js` then writes the hand-off slot into
 * instance A's map while `executor.js` reads instance B's, so a turn with a complete
 * `assistant/message.usage` event still produced `resultMetadata.usage === undefined` and the workbench
 * showed 0 tokens.
 *
 * This test therefore runs the whole turn WITHOUT ever calling `recordHostUsage`: the only way usage can
 * reach the metadata is the direct field. On the pre-PR-T4 executor it is absent, so the assertion fails.
 */
test('PR-T4: a backend that returns usage on the result needs no side channel at all', { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-direct-')));
  const state = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-direct-state-')));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const jobDirectory = join(root, 'job');
  const requestIds: string[] = [];
  const backend: A2ABackend = {
    async prepare(input: A2APrepareInput): Promise<A2ATarget> {
      const preflight = await runA2APreflight({ cwd: input.cwd!, ...input.preflight });
      return { sessionId: 'direct-usage-session', cwd: preflight.cwd, preflight };
    },
    async run(_target: A2ATarget, _prompt: string, runOptions: { signal: AbortSignal; requestId?: string }): Promise<A2ARunResult> {
      if (runOptions.requestId) requestIds.push(runOptions.requestId);
      // Deliberately NO recordHostUsage: the side channel stays empty for this request.
      return { outcome: 'completed', text: 'turn finished', usage };
    },
  };
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    const handler = req.url === '/.well-known/agent-card.json' ? host.cardHandler : host.handler;
    void handler(req, res).catch(error => res.destroy(error));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(root), stateDirectory: state, publicUrl: origin,
    token: '{{SECRET_s4hosttok3}}', defaultCwd: root });
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await (await import('node:fs/promises')).mkdir(jobDirectory, { recursive: true });
  const client = await new ClientFactory().createFromUrl(origin);
  const auth = { serviceParameters: { Authorization: 'Bearer {{SECRET_s4hosttok3}}' } };
  const sent = await client.sendMessage(SendMessageRequest.fromJSON({
    message: { messageId: 'msg-t4-direct', role: 'ROLE_USER', parts: [{ text: 'run the turn' }] },
    metadata: { '1agents': { preflight: { jobDirectory }, resultContract: { jobId: 'usage-direct' } } },
    configuration: { returnImmediately: false },
  }), auth);
  assert.ok('id' in sent);
  const task = await client.getTask(GetTaskRequest.fromJSON({ id: sent.id }), auth);
  const metadata = (task.metadata?.['1agents'] as { result: A2AResultMetadata } | undefined)?.result;
  assert.ok(metadata, 'the task publishes system metadata');
  assert.equal(metadata.outcome, 'completed');
  assert.ok(metadata.usage, 'the direct result.usage channel must reach result metadata with no slot write');
  assert.deepEqual(metadata.usage, usage, 'every host-reported field survives the direct channel verbatim');
  assert.equal(requestIds.length, 1, 'exactly one turn ran');
  assert.equal(takeHostUsage(requestIds[0]!), undefined, 'and nothing was left behind in the side channel');
});

test('PR-T4: the hand-off slot is shared process-wide through globalThis[Symbol.for(...)]', () => {
  // Two module instances are the real failure mode, so this test SIMULATES the split by reading and
  // writing the registry symbol directly. A module-private `Map` cannot satisfy either direction.
  const key = Symbol.for('1agents.acp.a2a.hostUsageSlots');
  const global = globalThis as unknown as Record<symbol, unknown>;
  const registry = global[key];
  assert.ok(registry instanceof Map, 'the slot map must live on globalThis under the interned symbol');

  // Write through the public API, then read through the raw registry (the "other instance" side).
  recordHostUsage('request-split-a', { tokens: 77, outputTokens: 7 });
  const mirrored = (registry as Map<string, { tokens?: number }>).get('request-split-a');
  assert.equal(mirrored?.tokens, 77, 'a sample written through one instance is visible in the shared map');

  // Write through the raw registry (the "other instance" side), then read through the public API.
  (registry as Map<string, unknown>).set('request-split-b', { tokens: 88, outputTokens: 8 });
  assert.equal(takeHostUsage('request-split-b')?.tokens, 88, 'a sample written by another instance is readable here');
  assert.equal((registry as Map<string, unknown>).has('request-split-b'), false, 'and reading still consumes it');

  // The bounded eviction and the read-once rule are unchanged by the move.
  for (let index = 0; index < 300; index += 1) recordHostUsage(`request-evict-${index}`, { tokens: index });
  assert.ok((registry as Map<string, unknown>).size <= 256, 'the shared map stays bounded at 256 entries');
  assert.equal((registry as Map<string, unknown>).has('request-evict-299'), true, 'the newest sample survives eviction');
  assert.equal((registry as Map<string, unknown>).has('request-evict-0'), false, 'the oldest sample is the one evicted');

  // Fail-open: a hostile value parked on the symbol must not break recording or reading.
  try {
    global[key] = 'not a map';
    recordHostUsage('request-hostile', { tokens: 5, outputTokens: 1 });
    assert.equal(takeHostUsage('request-hostile')?.tokens, 5, 'a clobbered global is replaced by a working map, never a throw');
  } finally {
    global[key] = registry;
  }
});

/**
 * PR-T4 M2: the FIRST metadata build can throw BY ITSELF, and that must not lose the usage sample.
 *
 * The defect: `hostUsage` was only assigned from `resultMetadata.usage` — i.e. AFTER
 * `createA2AResultMetadata` returned. But the builder consumes the hand-off slot before it validates
 * anything, so a build that throws on its own (here: an artifact manifest outside the admitted job
 * directory, an `A2AResultValidationError`) leaves the slot empty AND `hostUsage` undefined. The catch
 * branch then rebuilt the metadata from nothing and published a record with no measurement at all,
 * even though the backend had returned a complete `result.usage` for a turn that really ran.
 *
 * The test uses the DIRECT channel only (no `recordHostUsage`), so the only way usage can survive is the
 * executor reading `result.usage` before the build. On the pre-M2 executor the assertion fails.
 */
test('PR-T4 M2: a first metadata build that throws on its own still keeps the direct result.usage in the rebuild', { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-throw-')));
  const state = await realpath(await mkdtemp(join(tmpdir(), 'a2a-usage-throw-state-')));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(state, { recursive: true, force: true }); });
  const jobDirectory = join(root, 'job');
  const outsideDirectory = join(root, 'elsewhere');
  const outsideManifest = join(outsideDirectory, 'manifest.json');
  const requestIds: string[] = [];
  const backend: A2ABackend = {
    async prepare(input: A2APrepareInput): Promise<A2ATarget> {
      const preflight = await runA2APreflight({ cwd: input.cwd!, ...input.preflight });
      return { sessionId: 'usage-throw-session', cwd: preflight.cwd, preflight };
    },
    async run(_target: A2ATarget, _prompt: string, runOptions: { signal: AbortSignal; requestId?: string }): Promise<A2ARunResult> {
      if (runOptions.requestId) requestIds.push(runOptions.requestId);
      // No recordHostUsage at all: the sample exists only on the result.
      return { outcome: 'completed', text: 'turn finished with usage', usage };
    },
  };
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const server = createServer((req, res) => {
    const handler = req.url === '/.well-known/agent-card.json' ? host.cardHandler : host.handler;
    void handler(req, res).catch(error => res.destroy(error));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  host = await createA2AServer({ backend, capacity: testCapacity(root), stateDirectory: state, publicUrl: origin,
    token: '{{SECRET_t4m2host}}', defaultCwd: root });
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  // The admitted job directory exists; the manifest deliberately lives OUTSIDE it, which makes the FIRST
  // `createA2AResultMetadata` throw an `A2AResultValidationError` — after it consumed the usage slot.
  await (await import('node:fs/promises')).mkdir(jobDirectory, { recursive: true });
  await (await import('node:fs/promises')).mkdir(outsideDirectory, { recursive: true });
  await (await import('node:fs/promises')).writeFile(outsideManifest, JSON.stringify({ artifacts: [] }));
  const client = await new ClientFactory().createFromUrl(origin);
  const auth = { serviceParameters: { Authorization: 'Bearer {{SECRET_t4m2host}}' } };
  const sent = await client.sendMessage(SendMessageRequest.fromJSON({
    message: { messageId: 'msg-t4-m2', role: 'ROLE_USER', parts: [{ text: 'run the turn' }] },
    metadata: { '1agents': { preflight: { jobDirectory },
      resultContract: { jobId: 'usage-throw', artifactManifestPath: outsideManifest } } },
    configuration: { returnImmediately: false },
  }), auth);
  assert.ok('id' in sent);
  const task = await client.getTask(GetTaskRequest.fromJSON({ id: sent.id }), auth);
  const metadata = (task.metadata?.['1agents'] as { result: A2AResultMetadata } | undefined)?.result;
  assert.ok(metadata, 'the task publishes system metadata');
  // The turn completed but the FIRST build refused the manifest, so the catch branch rebuilt the record.
  assert.equal(metadata.outcome, 'failed', 'a rejected manifest is reported as a failed round');
  assert.equal(metadata.validation.code, 'artifact-outside-job-directory',
    'the rebuild must name the validation failure the first build raised');
  // M2: the rebuild must still carry the sample the backend returned on the result.
  assert.ok(metadata.usage, 'a build that throws on its own must not drop the direct result.usage');
  assert.deepEqual(metadata.usage, usage, 'every host-reported field survives the rebuild verbatim');
  assert.equal(requestIds.length, 1, 'exactly one turn ran');
  assert.equal(takeHostUsage(requestIds[0]!), undefined, 'and nothing was left behind in the side channel');
});
