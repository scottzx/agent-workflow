/**
 * Regression tests for zombie `submission_unknown` convergence.
 *
 * Everything here runs against the REAL `RemoteAgentGateway` with the REAL storage backend — the unified
 * SQLite one (`storageBackend: 'sqlite'`, `gateway.sqlite`) for most cases and the historical JSON one
 * (`storageBackend: 'json'`, `gateway.json`) for the backend-compatibility case — plus a local stub A2A
 * host that only substitutes the remote provider's transport answers (pre-Task 429, plain 503, socket
 * destruction, terminal failed Task). No gateway/ledger internals are mocked: the ledger rows, the
 * idempotency keys, the `attempt.submission_failed` events and the PR #98 physical session-archive scan are
 * exercised end to end, including a process restart of the gateway against the same state files.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteAgentGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import {
  A2ADispatchRejectedError, type A2ABackend, type A2APrepareInput, type A2ARunResult, type A2ATarget,
} from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

type StubOptions = {
  /** Models whose admission is refused BEFORE a Task exists (real 429 + dispatch-rejection receipt). */
  preRejectedModels?: string[];
  /** Models whose transport answers a plain 503 without a dispatch-rejection receipt (acceptance unknown). */
  transport503Models?: string[];
  /** Models whose `SendMessage` returns an immediately terminal, structured TASK_STATE_FAILED Task. */
  terminalFailureModels?: string[];
  /** Delay before the terminal failed Task is returned, used to cross `maxFallbackDurationMs`. */
  terminalFailureDelayMs?: Record<string, number>;
  /** Models whose socket is destroyed before any A2A response (connection reset, acceptance unknown). */
  destroySocketModels?: string[];
};

const provider = 'magpie';

function completedTask(taskId: string, contextId: string): Record<string, unknown> {
  return { id: taskId, contextId, status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() } };
}

function terminalFailedTask(taskId: string, contextId: string): Record<string, unknown> {
  return {
    id: taskId,
    contextId,
    status: {
      state: 'TASK_STATE_FAILED',
      timestamp: new Date().toISOString(),
      message: { messageId: randomUUID(), role: 'ROLE_AGENT',
        parts: [{ text: 'provider quota exhausted' }], taskId, contextId },
    },
    // Structured failure facts: `failureOf()` reads this and `classifyFallbackTrigger()` classifies it as
    // `quota`, proving this hop returned an explicit terminal failure rather than a transport ambiguity.
    metadata: { '1agents': { error: { category: 'quota', message: 'provider quota exhausted', retryable: false, code: 'ACCOUNT_QUOTA' } } },
  };
}

class StubBackend implements A2ABackend {
  constructor(private readonly preRejectedModels: ReadonlySet<string>) {}
  async checkRouteAvailability(input: { model?: string }): Promise<void> {
    if (input.model && this.preRejectedModels.has(input.model)) {
      throw new A2ADispatchRejectedError(429, 'ACCOUNT_QUOTA', 'quota', `quota exhausted on ${input.model}`);
    }
  }
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: `session-${randomUUID()}`, cwd: input.cwd!, agentPreset: input.agentPreset,
      provider: input.provider, model: input.model };
  }
  async run(target: A2ATarget): Promise<A2ARunResult> {
    return { outcome: 'completed', text: `completed on ${target.model ?? 'default'}` };
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function stop(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

/** A real A2A card endpoint plus a scripted transport for `SendMessage`. */
async function startStubHost(root: string, options: StubOptions): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const stateDirectory = join(root, 'stub-host');
  await mkdir(stateDirectory, { recursive: true });
  const preRejected = new Set(options.preRejectedModels ?? []);
  const transport503 = new Set(options.transport503Models ?? []);
  const terminalFailure = new Set(options.terminalFailureModels ?? []);
  const destroySocket = new Set(options.destroySocketModels ?? []);
  let host: Awaited<ReturnType<typeof createA2AServer>>;

  const server = createServer(async (req, res) => {
    if (req.url === '/.well-known/agent-card.json') { host.cardHandler(req, res); return; }
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    let rpc: any;
    try { rpc = JSON.parse(body); } catch {
      res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid json' })); return;
    }
    const method = rpc?.method;
    if (method !== 'SendMessage' && method !== 'message/send') {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'unknown method' })); return;
    }
    const model = rpc?.params?.metadata?.['1agents']?.model as string | undefined;
    const messageId = String(rpc?.params?.message?.messageId ?? randomUUID());
    const taskId = `remote-${messageId}`;
    const contextId = `context-${messageId}`;
    if (model && destroySocket.has(model)) { req.socket.destroy(); return; }
    if (model && transport503.has(model)) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'service unavailable' }));
      return;
    }
    if (model && preRejected.has(model)) {
      res.writeHead(429, { 'content-type': 'application/json', 'x-1agents-dispatch-rejected': '1' });
      res.end(JSON.stringify({ error: 'account quota exhausted', code: 'ACCOUNT_QUOTA', category: 'quota' }));
      return;
    }
    if (model && terminalFailure.has(model)) {
      const delayMs = options.terminalFailureDelayMs?.[model] ?? 0;
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null,
        result: { task: terminalFailedTask(taskId, contextId) } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, result: { task: completedTask(taskId, contextId) } }));
  });
  const url = await listen(server);
  host = await createA2AServer({ backend: new StubBackend(preRejected), capacity: testCapacity(join(root, 'capacity')),
    publicUrl: url, stateDirectory, token: 'stub-token', defaultAgentPreset: 'standard' });
  return { url, server, close: async () => { await host.close(); await stop(server); } };
}

type ExecutionView = {
  jobId: string; attemptId: string; submissionStatus: string; executionStatus: string;
  unresolvedAttemptIds?: string[]; error?: string;
  attempts: { attemptId: string; submissionStatus: string; executionStatus: string; diagnostic?: string }[];
};

async function fixture(t: { after: (fn: () => unknown) => void }, options: {
  stubs?: StubOptions;
  gateway?: (root: string) => Partial<A2AGatewayConfig>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'zombie-unknown-'));
  const remote = await startStubHost(root, options.stubs ?? {});
  const stateDirectory = join(root, 'gateway');
  const make = (extra: Partial<A2AGatewayConfig> = {}): RemoteAgentGateway => new RemoteAgentGateway({
    storageBackend: 'sqlite',
    stateDirectory,
    remotes: { drill: { url: remote.url, token: 'stub-token' } },
    pollIntervalMs: 60_000,
    ...(options.gateway ? options.gateway(root) : {}),
    ...extra,
  });
  let gateway = make();
  // Settle the constructor's fire-and-forget reconcile before any fixture row is injected, so only an
  // explicit call decides when the convergence sweep runs.
  await gateway.reconcile();
  t.after(async () => {
    try { await gateway.close(); } catch { /* already closed by a restart step */ }
    await remote.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, remote, stateDirectory, make,
    get gateway() { return gateway; },
    set gateway(next: RemoteAgentGateway) { gateway = next; },
  };
}

async function submitSlot(gateway: RemoteAgentGateway, cwd: string, options: {
  prompt: string;
  primary: string;
  fallbacks?: string[];
  fallbackOn?: string[];
  maxFallbackDurationMs?: number;
}): Promise<ExecutionView> {
  const slot = {
    primary: { provider, model: options.primary, deliveryMode: 'none' },
    fallbacks: (options.fallbacks ?? []).map(model => ({ provider, model, deliveryMode: 'none' })),
    fallbackOn: options.fallbackOn ?? ['quota', 'http_5xx', 'timeout'],
    ...(options.maxFallbackDurationMs ? { maxFallbackDurationMs: options.maxFallbackDurationMs } : {}),
  };
  return gateway.invoke('execution_submit', {
    originSessionId: 'origin-zombie',
    targetId: 'legacy:drill',
    input: { cwd, prompt: options.prompt, agentPreset: 'standard', routingFallback: { slot } },
  }) as Promise<ExecutionView>;
}

/** Inject a real historical submission_unknown row (no remote reference) through the real ledger. */
function seedZombie(gateway: RemoteAgentGateway, root: string, input: {
  originSessionId: string; clientRequestId: string; diagnostic: string;
}): { jobId: string; attemptId: string } {
  const prepared = gateway.ledger.prepare({
    originSessionId: input.originSessionId,
    clientRequestId: input.clientRequestId,
    targetSnapshot: { targetId: 'legacy:drill', provider: 'a2a' },
    input: { prompt: 'historical zombie submission', cwd: root },
    operation: 'submit',
  });
  gateway.ledger.markDispatching(prepared.attempt.attemptId);
  gateway.ledger.markUnknown(prepared.attempt.attemptId, input.diagnostic);
  return { jobId: prepared.job.jobId, attemptId: prepared.attempt.attemptId };
}

function attemptOf(gateway: RemoteAgentGateway, originSessionId: string, jobId: string) {
  const view = gateway.ledger.get(originSessionId, jobId);
  const attempt = view.attempts.find(item => item.attemptId === view.currentAttemptId) ?? view.attempts.at(-1)!;
  return { view, attempt };
}

// -------------------------------------------------------------------------------------------------
// 1) Every candidate refuses at pre-Task admission -> deterministic `rejected`, never unknown.
// -------------------------------------------------------------------------------------------------
test('all candidates pre-rejected then NO_ELIGIBLE_FALLBACK lands known_not_submitted/rejected', async t => {
  const ctx = await fixture(t, { stubs: { preRejectedModels: ['a/model-one', 'b/model-two'] } });
  assert.ok(existsSync(join(ctx.stateDirectory, 'gateway.sqlite')), 'the test uses the real unified SQLite backend');

  const view = await submitSlot(ctx.gateway, ctx.root, {
    prompt: 'all candidates are refused before a Task exists',
    primary: 'a/model-one',
    fallbacks: ['b/model-two'],
  });
  assert.ok(view.error, 'the dispatch failure is reported to the caller');
  assert.equal(view.submissionStatus, 'known_not_submitted');
  assert.equal(view.executionStatus, 'rejected');
  assert.equal(view.unresolvedAttemptIds?.length ?? 0, 0);
  assert.notEqual(view.submissionStatus, 'submission_unknown');

  const { attempt } = attemptOf(ctx.gateway, 'origin-zombie', view.jobId);
  assert.match(attempt.diagnostic ?? '', /Routing candidates exhausted \(NO_ELIGIBLE_FALLBACK\)/);
  assert.match(attempt.diagnostic ?? '', /Fallback trail: magpie\/a\/model-one -> magpie\/b\/model-two \[quota/);
  assert.equal(ctx.gateway.ledger.events('origin-zombie', view.jobId).some(event => event.type === 'attempt.submission_failed'), true);
});

// -------------------------------------------------------------------------------------------------
// 2) A candidate returns an explicit terminal failed Task -> deterministic `failed`, never unknown.
// -------------------------------------------------------------------------------------------------
test('terminal TASK_STATE_FAILED receipts exhausting candidates land known_not_submitted/failed', async t => {
  const models = ['a/model-one', 'b/model-two'];
  const ctx = await fixture(t, { stubs: {
    terminalFailureModels: models,
    // Each terminal receipt takes >1s, so the second submission's 1000ms budget stops the chain after the
    // first known failure and proves the duration path (not only candidate exhaustion) lands as `failed`.
    terminalFailureDelayMs: { [models[0]!]: 1100, [models[1]!]: 1100 },
  } });

  const exhausted = await submitSlot(ctx.gateway, ctx.root, {
    prompt: 'every fallback answers with a terminal failed Task',
    primary: models[0]!,
    fallbacks: [models[1]!],
  });
  assert.ok(exhausted.error);
  assert.equal(exhausted.submissionStatus, 'known_not_submitted');
  assert.equal(exhausted.executionStatus, 'failed');
  assert.equal(exhausted.unresolvedAttemptIds?.length ?? 0, 0);
  assert.notEqual(exhausted.submissionStatus, 'submission_unknown');
  const diagnostic = attemptOf(ctx.gateway, 'origin-zombie', exhausted.jobId).attempt.diagnostic ?? '';
  assert.match(diagnostic, /Fallback trail:/, 'the fallback trail is preserved for audit');
  assert.match(diagnostic, /Last failed hop: Dispatch failed on magpie\/b\/model-two \(quota\)/,
    'the last terminal hop failure survives the final candidate-exhaustion throw');
  assert.match(diagnostic, /Last failed hop: Dispatch failed on magpie\/b\/model-two \(quota\) taskId=remote-/,
    'the allocated remote Task id is kept in the audit text, distinguishing it from a pre-Task rejection');

  // The same classification holds when the duration budget (not candidate exhaustion) stops the chain after
  // the first terminal failed Task: still a known failure, never an uncertain send.
  const slow = await submitSlot(ctx.gateway, ctx.root, {
    prompt: 'duration budget stops after one terminal failed Task',
    primary: models[0]!,
    fallbacks: [models[1]!],
    maxFallbackDurationMs: 1000,
  });
  assert.equal(slow.submissionStatus, 'known_not_submitted');
  assert.equal(slow.executionStatus, 'failed');
  assert.equal(slow.unresolvedAttemptIds?.length ?? 0, 0);
});

// -------------------------------------------------------------------------------------------------
// 3) A real transport ambiguity (even mixed with clean rejections) MUST stay fail-closed unknown.
// -------------------------------------------------------------------------------------------------
test('a real transport ambiguity mixed with pre-Task rejections stays submission_unknown', async t => {
  const ctx = await fixture(t, {
    stubs: {
      preRejectedModels: ['a/model-one'],
      transport503Models: ['b/model-two'],
      destroySocketModels: ['c/model-three'],
    },
  });

  // Hop 1 is a clean pre-Task 429; hop 2 answers a plain 503 with no rejection receipt, so the remote may
  // have accepted the message. Fail-closed: unknown, unresolved, never downgraded to known_not_submitted.
  const mixed = await submitSlot(ctx.gateway, ctx.root, {
    prompt: 'second hop transport is uncertain',
    primary: 'a/model-one',
    fallbacks: ['b/model-two'],
  });
  assert.equal(mixed.submissionStatus, 'submission_unknown');
  assert.equal(mixed.executionStatus, 'unknown');
  assert.ok((mixed.unresolvedAttemptIds?.length ?? 0) > 0, 'an ambiguous send must stay unresolved');
  const mixedDiagnostic = attemptOf(ctx.gateway, 'origin-zombie', mixed.jobId).attempt.diagnostic ?? '';
  assert.match(mixedDiagnostic, /^Ambiguous dispatch outcome \(remote acceptance unknown\):/);
  assert.match(mixedDiagnostic, /503/);

  // A single-hop connection reset is also an ambiguous outcome: the request may have reached the host.
  const reset = await ctx.gateway.invoke('execution_submit', {
    originSessionId: 'origin-zombie',
    targetId: 'legacy:drill',
    input: { cwd: ctx.root, prompt: 'socket is destroyed mid-send', agentPreset: 'standard',
      provider, model: 'c/model-three' },
  }) as ExecutionView;
  assert.equal(reset.submissionStatus, 'submission_unknown');
  assert.equal(reset.executionStatus, 'unknown');
  assert.ok((reset.unresolvedAttemptIds?.length ?? 0) > 0);
});

// -------------------------------------------------------------------------------------------------
// 4) A historical deterministic routing-exhaustion zombie converges idempotently and survives restart.
// -------------------------------------------------------------------------------------------------
test('historical routing-exhaustion submission_unknown converges, stays idempotent and keeps clientRequestId', async t => {
  const ctx = await fixture(t);
  const originSessionId = 'session-zombie-history';
  const clientRequestId = 'zombie-history-request-1';
  const { jobId, attemptId } = seedZombie(ctx.gateway, ctx.root, {
    originSessionId, clientRequestId,
    diagnostic: 'Routing candidates exhausted (NO_ELIGIBLE_FALLBACK): All routing primary and fallback candidates have been exhausted',
  });
  const before = attemptOf(ctx.gateway, originSessionId, jobId);
  assert.equal(before.attempt.submissionStatus, 'submission_unknown');
  assert.equal(before.view.unresolvedAttemptIds.length, 1);

  const first = ctx.gateway.convergeZombieUnknownAttempts();
  assert.deepEqual(first, { converged: 1, attemptIds: [attemptId] });
  const after = attemptOf(ctx.gateway, originSessionId, jobId);
  assert.equal(after.attempt.submissionStatus, 'known_not_submitted');
  assert.equal(after.attempt.executionStatus, 'failed');
  assert.equal(after.view.executionStatus, 'failed');
  assert.equal(after.view.unresolvedAttemptIds.length, 0);
  assert.match(after.attempt.diagnostic ?? '', /^Routing candidates exhausted/);
  assert.match(after.attempt.diagnostic ?? '', /\[converged: routing-exhausted\]$/);
  assert.equal(ctx.gateway.ledger.events(originSessionId, jobId)
    .some(event => event.type === 'attempt.submission_failed'), true);

  // Idempotent: nothing left to converge.
  assert.deepEqual(ctx.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });

  // The ledger rows are kept, so the original clientRequestId still replays onto the same attempt.
  const replay = await ctx.gateway.invoke('execution_submit', {
    originSessionId, targetId: 'legacy:drill', clientRequestId,
    input: { cwd: ctx.root, prompt: 'historical zombie submission' },
  }) as ExecutionView;
  assert.equal(replay.jobId, jobId);
  assert.equal(replay.attemptId, attemptId);
  assert.equal(replay.submissionStatus, 'known_not_submitted');
  assert.equal(replay.executionStatus, 'failed');
  assert.equal(ctx.gateway.ledger.list(originSessionId).length, 1, 'no duplicate job/attempt/request row');

  // A real SQLite restart keeps the converged terminal state.
  await ctx.gateway.close();
  ctx.gateway = ctx.make();
  await ctx.gateway.reconcile();
  const restarted = await ctx.gateway.invoke('execution_get', { originSessionId, jobId }) as ExecutionView;
  assert.equal(restarted.submissionStatus, 'known_not_submitted');
  assert.equal(restarted.executionStatus, 'failed');
  assert.equal(restarted.unresolvedAttemptIds?.length ?? 0, 0);
  const replayAfterRestart = await ctx.gateway.invoke('execution_submit', {
    originSessionId, targetId: 'legacy:drill', clientRequestId,
    input: { cwd: ctx.root, prompt: 'historical zombie submission' },
  }) as ExecutionView;
  assert.equal(replayAfterRestart.jobId, jobId);
  assert.equal(replayAfterRestart.attemptId, attemptId);
});

// -------------------------------------------------------------------------------------------------
// 5) PRE-PR bare exhaustion text proves nothing about earlier hops: it waits out the safety window.
// -------------------------------------------------------------------------------------------------
test('pre-PR bare exhaustion text stays submission_unknown inside the window and converges after it', async t => {
  const originSessionId = 'session-zombie-bare-history';
  // The exact diagnostic the PRE-PR writer stored when candidates ran out, even after a real transport
  // ambiguity: no prefix, so it cannot exclude an earlier accepted send. Immediate convergence off this
  // text was the M1 defect (it would release a possibly-accepted job for a duplicate re-send).
  const bareDiagnostic = 'All routing primary and fallback candidates have been exhausted';

  // (a) Inside a 1h safety window both the sweep AND the reconcile tick must leave it fail-closed.
  const longWindow = await fixture(t, { gateway: () => ({ unknownConvergenceTimeoutMs: 60 * 60 * 1000 }) });
  const fresh = seedZombie(longWindow.gateway, longWindow.root, {
    originSessionId, clientRequestId: 'bare-history-fresh-1', diagnostic: bareDiagnostic,
  });
  assert.deepEqual(longWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
  await longWindow.gateway.reconcile();
  const still = attemptOf(longWindow.gateway, originSessionId, fresh.jobId);
  assert.equal(still.attempt.diagnostic, bareDiagnostic, 'the record is left exactly as it was');
  assert.equal(still.attempt.submissionStatus, 'submission_unknown');
  assert.equal(still.view.executionStatus, 'unknown');
  assert.deepEqual(still.view.unresolvedAttemptIds, [fresh.attemptId]);

  // (b) Past the window, with no remote reference and no wrapper, it converges like any other zombie.
  const shortWindow = await fixture(t, { gateway: () => ({ unknownConvergenceTimeoutMs: 1 }) });
  const clientRequestId = 'bare-history-expired-1';
  const expired = seedZombie(shortWindow.gateway, shortWindow.root, {
    originSessionId, clientRequestId, diagnostic: bareDiagnostic,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(shortWindow.gateway.convergeZombieUnknownAttempts(), { converged: 1, attemptIds: [expired.attemptId] });
  const after = attemptOf(shortWindow.gateway, originSessionId, expired.jobId);
  assert.equal(after.attempt.submissionStatus, 'known_not_submitted');
  assert.equal(after.attempt.executionStatus, 'failed');
  assert.equal(after.view.executionStatus, 'failed');
  assert.equal(after.view.unresolvedAttemptIds.length, 0);
  assert.match(after.attempt.diagnostic ?? '',
    /^All routing primary and fallback candidates have been exhausted \[converged: timeout-no-remote-ref after \d+ms\]$/,
    'the timeout branch (never the routing-exhausted branch) explains the convergence');
  assert.equal(shortWindow.gateway.ledger.events(originSessionId, expired.jobId)
    .some(event => event.type === 'attempt.submission_failed'), true, 'the convergence is auditable');

  // The ledger rows are kept: the original clientRequestId replays onto the same terminal attempt.
  const replay = await shortWindow.gateway.invoke('execution_submit', {
    originSessionId, targetId: 'legacy:drill', clientRequestId,
    input: { cwd: shortWindow.root, prompt: 'historical zombie submission' },
  }) as ExecutionView;
  assert.equal(replay.jobId, expired.jobId);
  assert.equal(replay.attemptId, expired.attemptId);
  assert.equal(replay.submissionStatus, 'known_not_submitted');
  assert.equal(replay.executionStatus, 'failed');
  assert.equal(shortWindow.gateway.ledger.list(originSessionId).length, 1, 'no duplicate job/attempt/request row');
  assert.deepEqual(shortWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
});

// -------------------------------------------------------------------------------------------------
// 6) The safety window: no early convergence, convergence after the window, remote refs never touched.
// -------------------------------------------------------------------------------------------------
test('unknownConvergenceTimeoutMs protects fresh unknowns and never converges an attempt with a remote taskId', async t => {
  const originSessionId = 'session-zombie-window';

  // (a) A genuine transport timeout inside a long safety window stays unknown.
  const longWindow = await fixture(t, { gateway: () => ({ unknownConvergenceTimeoutMs: 60 * 60 * 1000 }) });
  const fresh = seedZombie(longWindow.gateway, longWindow.root, {
    originSessionId, clientRequestId: 'window-fresh-1',
    diagnostic: 'Ambiguous dispatch outcome (remote acceptance unknown): fetch failed after timeout',
  });
  assert.deepEqual(longWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
  assert.equal(attemptOf(longWindow.gateway, originSessionId, fresh.jobId).attempt.submissionStatus, 'submission_unknown');

  // A historical record whose routing-exhaustion text also carries a 5xx/timeout hop may have reached the
  // remote: it must NOT be converged immediately, even inside a window it has not yet exceeded.
  const trailAmbiguous = seedZombie(longWindow.gateway, longWindow.root, {
    originSessionId, clientRequestId: 'window-trail-ambiguous-1',
    diagnostic: 'Routing candidates exhausted (NO_ELIGIBLE_FALLBACK): All routing primary and fallback candidates have been exhausted'
      + ' Fallback trail: magpie/a/model-one -> magpie/b/model-two [http_5xx @5ms]',
  });
  assert.deepEqual(longWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
  assert.equal(attemptOf(longWindow.gateway, originSessionId, trailAmbiguous.jobId).attempt.submissionStatus, 'submission_unknown');

  // (b) Past a 1 ms window, a zombie with no remote reference converges to failed.
  const shortWindow = await fixture(t, { gateway: () => ({ unknownConvergenceTimeoutMs: 1 }) });
  const expired = seedZombie(shortWindow.gateway, shortWindow.root, {
    originSessionId, clientRequestId: 'window-expired-1',
    diagnostic: 'Ambiguous dispatch outcome (remote acceptance unknown): socket hang up',
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const converged = shortWindow.gateway.convergeZombieUnknownAttempts();
  assert.equal(converged.converged, 1);
  const expiredAfter = attemptOf(shortWindow.gateway, originSessionId, expired.jobId);
  assert.equal(expiredAfter.attempt.submissionStatus, 'known_not_submitted');
  assert.equal(expiredAfter.attempt.executionStatus, 'failed');
  assert.match(expiredAfter.attempt.diagnostic ?? '', /\[converged: timeout-no-remote-ref after \d+ms\]$/);

  // (c) An attempt that DOES carry a remote taskId is never converged, even far past the window.
  const withRemote = seedZombie(shortWindow.gateway, shortWindow.root, {
    originSessionId, clientRequestId: 'window-remote-1',
    diagnostic: 'Ambiguous dispatch outcome (remote acceptance unknown): HTTP 503',
  });
  const live = shortWindow.gateway.ledger.readonlyState().attempts[withRemote.attemptId]!;
  // Fixture injection: the public ledger API cannot keep a remote reference on a `submission_unknown`
  // attempt (`accept()` would make it accepted), so the test writes the reference into the live record to
  // prove the convergence guard treats it as a real remote task that must be reconciled, not converged.
  live.backendRunRef = { taskId: 'remote-task-must-be-reconciled' };
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(shortWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
  assert.equal(attemptOf(shortWindow.gateway, originSessionId, withRemote.jobId).attempt.submissionStatus, 'submission_unknown');

  // (d) An unparsable timestamp fails closed: the age cannot be proven, so no convergence.
  const invalid = seedZombie(shortWindow.gateway, shortWindow.root, {
    originSessionId, clientRequestId: 'window-invalid-1',
    diagnostic: 'some non-routing diagnostic',
  });
  // Fixture injection: a corrupt/legacy timestamp must make the age unprovable, so the sweep fails closed.
  shortWindow.gateway.ledger.readonlyState().attempts[invalid.attemptId]!.updatedAt = 'not-a-date';
  assert.deepEqual(shortWindow.gateway.convergeZombieUnknownAttempts(), { converged: 0, attemptIds: [] });
  assert.equal(attemptOf(shortWindow.gateway, originSessionId, invalid.jobId).attempt.submissionStatus, 'submission_unknown');
});

// -------------------------------------------------------------------------------------------------
// 7) Convergence feeds PR #98's physical DSH session-archive scan.
// -------------------------------------------------------------------------------------------------
test('a converged zombie becomes terminal and can be hidden by the SQLite session-archive scan', async t => {
  const sessionsDir = join(tmpdir(), `zombie-sessions-${randomUUID()}`);
  const sessionsArchiveDir = join(tmpdir(), `zombie-sessions-archive-${randomUUID()}`);
  await mkdir(join(sessionsDir, 'workspace-a'), { recursive: true });
  await mkdir(join(sessionsArchiveDir, 'workspace-a'), { recursive: true });
  t.after(async () => { await rm(sessionsDir, { recursive: true, force: true }); await rm(sessionsArchiveDir, { recursive: true, force: true }); });

  const ctx = await fixture(t, { gateway: () => ({
    sessionArchiveScan: { enabled: true, sessionsDir, sessionsArchiveDir, intervalMs: 24 * 60 * 60 * 1000 },
  }) });
  const originSessionId = `session-${randomUUID()}`;
  const liveSessionDir = join(sessionsDir, 'workspace-a', originSessionId);
  const archivedSessionDir = join(sessionsArchiveDir, 'workspace-a', originSessionId);
  await mkdir(liveSessionDir, { recursive: true });

  const { jobId } = seedZombie(ctx.gateway, ctx.root, {
    originSessionId, clientRequestId: 'archive-zombie-1',
    diagnostic: 'Routing candidates exhausted (NO_ELIGIBLE_FALLBACK): All routing primary and fallback candidates have been exhausted',
  });
  assert.equal(ctx.gateway.convergeZombieUnknownAttempts().converged, 1);

  // The DSH session is still live: a terminal job must NOT be hidden yet.
  const whileLive = await ctx.gateway.scanArchivedSessions();
  assert.equal(whileLive.scanned, true);
  assert.equal(whileLive.hiddenLedgerJobs, 0);
  assert.ok(ctx.gateway.ledger.readonlyState().jobs[jobId], 'a live session keeps its terminal job hot');

  // Move the session into the physical archive tree: the terminal (converged) job is now hideable.
  await rm(liveSessionDir, { recursive: true, force: true });
  await mkdir(archivedSessionDir, { recursive: true });
  const hidden = await ctx.gateway.scanArchivedSessions();
  assert.ok(hidden.hiddenLedgerJobs >= 1);
  assert.equal(ctx.gateway.ledger.readonlyState().jobs[jobId], undefined, 'the hot copy is dropped after the durable move');

  // Restart against the same gateway.sqlite: the job stays cold/hidden and is not resurrected.
  await ctx.gateway.close();
  ctx.gateway = ctx.make();
  await ctx.gateway.reconcile();
  assert.equal(ctx.gateway.ledger.readonlyState().jobs[jobId], undefined, 'a restart does not rehydrate the hidden job');
  const afterRestart = await ctx.gateway.scanArchivedSessions();
  assert.equal(afterRestart.hiddenLedgerJobs, 0);
  assert.equal(afterRestart.restoredLedgerJobs, 0);
  assert.equal(ctx.gateway.ledger.readonlyState().jobs[jobId], undefined, 'the archived session keeps the job hidden');
});

// -------------------------------------------------------------------------------------------------
// 8) The JSON backend converges the same way, persists it, and keeps the terminal state across restart.
// -------------------------------------------------------------------------------------------------
test('a JSON-backend zombie converges after the window, persists and survives a restart', async t => {
  const originSessionId = 'session-zombie-json';
  const clientRequestId = 'json-zombie-request-1';
  const ctx = await fixture(t, { gateway: () => ({ storageBackend: 'json', unknownConvergenceTimeoutMs: 1 }) });
  assert.equal(existsSync(join(ctx.stateDirectory, 'gateway.sqlite')), false, 'no unified SQLite database is involved');

  const { jobId, attemptId } = seedZombie(ctx.gateway, ctx.root, {
    originSessionId, clientRequestId,
    diagnostic: 'Ambiguous dispatch outcome (remote acceptance unknown): socket hang up',
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(ctx.gateway.convergeZombieUnknownAttempts(), { converged: 1, attemptIds: [attemptId] });
  const after = attemptOf(ctx.gateway, originSessionId, jobId);
  assert.equal(after.attempt.submissionStatus, 'known_not_submitted');
  assert.equal(after.attempt.executionStatus, 'failed');
  assert.equal(after.view.executionStatus, 'failed');
  assert.equal(after.view.unresolvedAttemptIds.length, 0);

  // The converged state is physically persisted in the historical `gateway.json` backend.
  const stateFile = join(ctx.stateDirectory, 'gateway.json');
  assert.ok(existsSync(stateFile), 'the JSON backend keeps its state in gateway.json');
  const persisted = JSON.parse(await readFile(stateFile, 'utf8')) as {
    ledger: { jobs: Record<string, { unresolvedAttemptIds: string[] }>; attempts: Record<string, { submissionStatus: string; executionStatus: string }> };
  };
  assert.equal(persisted.ledger.attempts[attemptId]?.submissionStatus, 'known_not_submitted');
  assert.equal(persisted.ledger.attempts[attemptId]?.executionStatus, 'failed');
  assert.deepEqual(persisted.ledger.jobs[jobId]?.unresolvedAttemptIds, []);

  // A real restart against the same gateway.json keeps the terminal state and the idempotency key.
  await ctx.gateway.close();
  ctx.gateway = ctx.make();
  await ctx.gateway.reconcile();
  const restarted = await ctx.gateway.invoke('execution_get', { originSessionId, jobId }) as ExecutionView;
  assert.equal(restarted.submissionStatus, 'known_not_submitted');
  assert.equal(restarted.executionStatus, 'failed');
  assert.equal(restarted.unresolvedAttemptIds?.length ?? 0, 0);
  const replay = await ctx.gateway.invoke('execution_submit', {
    originSessionId, targetId: 'legacy:drill', clientRequestId,
    input: { cwd: ctx.root, prompt: 'historical zombie submission' },
  }) as ExecutionView;
  assert.equal(replay.jobId, jobId);
  assert.equal(replay.attemptId, attemptId);
  assert.equal(ctx.gateway.ledger.list(originSessionId).length, 1, 'no duplicate job/attempt/request row');
});
