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
