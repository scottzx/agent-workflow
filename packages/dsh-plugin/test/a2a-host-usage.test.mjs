/**
 * PR-T2: the DSH execution host's authoritative turn usage.
 *
 * These tests exercise the pure sampler and the request-keyed hand-off slot, so they run without a
 * linked DeepSeek Harness install. The regression they lock down is concrete: before PR-T2 the host
 * reported nothing at all, so `attempt.metrics` stayed empty and `executedTokens` projected as 0 even
 * when the provider had billed a turn. Every assertion below fails on that implementation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { clearHostUsage, recordHostUsage, takeHostUsage } from '@1agents/acp-service/a2a';
import { DshA2ABackend, hostUsageOf, resultOf } from '../dist/a2a-executor.js';

/** One committed assistant message carrying DSH's own provider usage for a turn. */
const usageEvent = (turn, step, usage) => ({ type: 'assistant/message', data: {
  turn, step, message: { content: [{ type: 'text', text: 'ok' }] }, ...(usage === undefined ? {} : { usage }),
} });

test('PR-T2: hostUsageOf folds the provider usage DSH recorded for exactly one turn', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    usageEvent(1, 1, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 10 }),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    // A retried step bills a second attempt; both belong to the turn.
    { type: 'step/start', data: { turn: 1, step: 2 } },
    usageEvent(1, 2, { inputTokens: 200, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 0 }),
    { type: 'step/end', data: { turn: 1, step: 2 } },
    // Another turn's usage must never leak into this one.
    { type: 'step/start', data: { turn: 2, step: 1 } },
    usageEvent(2, 1, { inputTokens: 9999, outputTokens: 9999 }),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const usage = hostUsageOf(events, 1);
  // tokens = prompt side (input + cache read + cache write) across both attempts.
  assert.equal(usage.tokens, (100 + 40 + 10) + (200 + 60 + 0));
  assert.equal(usage.outputTokens, 50);
  assert.equal(usage.cachedTokens, 100, 'cache reads add up across the turn');
  assert.ok(Number.isFinite(Date.parse(usage.sampledAt)), 'the sample is timestamped at the turn end');
  assert.equal('maxConcurrency' in usage, false,
    'a DSH turn runs its steps one at a time, so the host never reports overlapping calls');
});

test('PR-T2: overlapping step events still yield no host concurrency — the field is not inferred', () => {
  // M3: a DSH turn cannot run two steps at once, so "peak open steps" would be a constant dressed up
  // as a measurement. Even a synthetic overlap must not be turned into a reported concurrency number:
  // the reserved field is only ever filled by a host that genuinely samples it.
  const events = [
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'step/start', data: { turn: 1, step: 2 } },
    usageEvent(1, 1, { inputTokens: 10, outputTokens: 1 }),
    usageEvent(1, 2, { inputTokens: 10, outputTokens: 1 }),
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'step/end', data: { turn: 1, step: 2 } },
  ];
  const usage = hostUsageOf(events, 1);
  assert.equal(usage.tokens, 20, 'the token fold is unaffected by the removal');
  assert.equal('maxConcurrency' in usage, false, 'host-side concurrency is not sampled by this PR');
});

test('PR-T2: hostUsageOf is fail-open — a missing, partial or unusable sample yields undefined, never zero', () => {
  // No events at all: the host knows nothing, so the field stays absent instead of becoming 0.
  assert.equal(hostUsageOf([], 1), undefined);
  assert.equal(hostUsageOf([{ type: 'turn/start', data: { turn: 1 } }], 1), undefined);
  assert.equal(hostUsageOf([], undefined), undefined, 'an unknown turn cannot be sampled');
  // A committed message without usage (the host did not report it) contributes nothing.
  assert.equal(hostUsageOf([usageEvent(1, 1, undefined)], 1), undefined);
  // An unusable bucket is dropped whole: a partial sum must not masquerade as an exact total.
  assert.equal(hostUsageOf([usageEvent(1, 1, { inputTokens: -5, outputTokens: 10 })], 1), undefined);
  assert.equal(hostUsageOf([usageEvent(1, 1, { inputTokens: 10 })], 1), undefined);
  assert.equal(hostUsageOf([usageEvent(1, 1, { inputTokens: 10, outputTokens: 1, cacheReadTokens: 'x' })], 1), undefined);
  // A cache bucket is only summed when every attempt reported it; the prompt side stays exact.
  const mixed = hostUsageOf([
    usageEvent(1, 1, { inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 }),
    usageEvent(1, 2, { inputTokens: 10, outputTokens: 1 }),
  ], 1);
  assert.equal(mixed.tokens, 25);
  assert.equal('cachedTokens' in mixed, false, 'an incomplete cache bucket is not reported');
});

test('PR-T2: the usage hand-off slot is per request, consumed once, and rejects noise', () => {
  clearHostUsage('request-a'); clearHostUsage('request-b');
  recordHostUsage('request-a', { tokens: 10, outputTokens: 2, costUsd: 0.0001234567, maxConcurrency: 3 });
  recordHostUsage('request-b', { tokens: 99, outputTokens: 9 });
  const a = takeHostUsage('request-a');
  assert.equal(a.tokens, 10);
  assert.equal(a.costUsd, 0.000123457, 'money keeps nanodollar precision without float noise');
  assert.equal(a.maxConcurrency, 3);
  assert.equal(takeHostUsage('request-b').tokens, 99, 'a sample belongs to exactly one request');
  assert.equal(takeHostUsage('request-a'), undefined, 'the slot is consumed, not read repeatedly');
  // A host that measured nothing records nothing: no placeholder zero ever enters the slot.
  recordHostUsage('request-c', undefined);
  recordHostUsage('request-c', {});
  recordHostUsage('request-c', { tokens: -1, outputTokens: Number.NaN });
  assert.equal(takeHostUsage('request-c'), undefined);
  // Telemetry must never throw into a business transition, whatever it is handed.
  recordHostUsage('', { tokens: 1 });
  recordHostUsage(undefined, { tokens: 1 });
  recordHostUsage('request-d', 'not an object');
  assert.equal(takeHostUsage('request-d'), undefined);
});

test('PR-T2: a cached-token bucket larger than the prompt total is rejected as contradictory', () => {
  recordHostUsage('request-e', { tokens: 5, cachedTokens: 50, outputTokens: 1 });
  const sample = takeHostUsage('request-e');
  assert.equal(sample.tokens, 5);
  assert.equal('cachedTokens' in sample, false, 'the host contradicted itself; the impossible bucket is dropped');
});

/**
 * PR-T4: the DIRECT channel and the shared slot.
 *
 * The live-network defect: a hot-reloaded DSH process can hold two module instances of the plugin's
 * `a2a-executor.js`. The instance that ran the turn wrote the usage sample into its own module-private
 * map, while `executor.js` read from a different instance and found nothing — a turn with a complete
 * `assistant/message.usage` event still reported `resultMetadata.usage === undefined`, so the workbench
 * showed 0 tokens. Two independent fixes are pinned here:
 *
 *   a) `finishTurn` puts the sample on the returned `A2ARunResult.usage` (direct), so no slot is needed;
 *   b) the slot map is keyed on `globalThis[Symbol.for(...)]`, so even the side channel is shared.
 */
test('PR-T4: the slot map is process-wide, not module-private', () => {
  const key = Symbol.for('1agents.acp.a2a.hostUsageSlots');
  const registry = globalThis[key];
  assert.ok(registry instanceof Map, 'the hand-off slot must live on globalThis under the interned symbol');

  // Write through the API, read through the raw registry — this is what a second module instance sees.
  recordHostUsage('t4-split-a', { tokens: 42, outputTokens: 4 });
  assert.equal(registry.get('t4-split-a')?.tokens, 42, 'a sample is visible to every module instance');

  // Write through the raw registry, read through the API — the other direction of the same split.
  registry.set('t4-split-b', { tokens: 24, outputTokens: 2 });
  assert.equal(takeHostUsage('t4-split-b')?.tokens, 24, 'a sample written by another instance is readable here');
  assert.equal(registry.has('t4-split-b'), false, 'reading still consumes the sample');

  // `clearHostUsage` must reach the same shared map, or a canceled turn would leak across instances.
  recordHostUsage('t4-split-c', { tokens: 9, outputTokens: 1 });
  clearHostUsage('t4-split-c');
  assert.equal(registry.has('t4-split-c'), false, 'clearing through the API clears the shared map');
});

test('PR-T4: resultOf carries no usage on its own, so the sample is attached exactly where it was measured', () => {
  // `resultOf` is a pure projection of the turn ending; it must not invent usage. The backend attaches
  // the sampled value at `finishTurn`, which is the only place that can see the turn's own events.
  const completed = resultOf({ kind: 'completed' }, 'the answer', true, 'request-t4');
  assert.equal('usage' in completed, false, 'resultOf never fabricates a usage field');
  // And the direct field, when present, survives the spread the backend performs in `finishTurn`.
  const withUsage = { ...completed, usage: { tokens: 10, outputTokens: 1 } };
  assert.equal(withUsage.usage.tokens, 10, 'the direct channel is a plain field on the result');
  assert.equal(withUsage.outcome, 'completed', 'and attaching it changes nothing else about the result');
});

/**
 * PR-T4 S4: the DIRECT channel, asserted through the REAL backend instead of a hand-built result.
 *
 * The two tests above pin the sampler (`hostUsageOf`) and the slot separately, and the third only spreads
 * a usage field onto an object it built itself. None of them would notice if `finishTurn` stopped
 * attaching the sample to the result: `resultOf` never fabricates usage, so deleting the
 * `...(usage ? { usage } : {})` spread in `finishTurn` left every earlier assertion green while the live
 * network kept reporting 0 tokens.
 *
 * This test therefore drives `DshA2ABackend.run` end to end with a minimal host stand-in (a session
 * controller, an inbox and the four `agent/*` + `session/event` hooks the backend subscribes to). No
 * `@deepseek-ai/*` package is loaded at runtime, so it runs in a checkout that has not linked DSH.
 */
const fakeHost = () => {
  const listeners = new Map();
  const emit = (type, ...args) => { for (const handler of [...(listeners.get(type) ?? [])]) handler(...args); };
  const events = [];
  const agent = {
    id: 'usage-session',
    activeTurn: undefined,
    startedTurn: false,
    session: {
      id: 'usage-session',
      header: { id: 'usage-session', cwd: '/synthetic/usage', agentPreset: 'standard' },
      // The committed event log: exactly what `finishTurn` reads its sample from.
      snapshotEvents: () => [...events],
    },
    ctx: { on: (type, handler) => {
      listeners.set(type, [...(listeners.get(type) ?? []), handler]);
      return () => listeners.set(type, (listeners.get(type) ?? []).filter(item => item !== handler));
    } },
    inbox: { remove: () => false },
    whenIdle: async () => {},
    cancel: () => {},
  };
  const prompts = [];
  const ctx = {
    sessionController: {
      resolveAgent: async id => (id === agent.id ? { agent } : { error: new Error('DSH Agent is unavailable') }),
      prompt: async request => {
        prompts.push(request);
        const message = { id: `${request.requestId}-message`, role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: 'work' }] };
        emit('agent/inbox/inserted', { agent, message });
        agent.activeTurn = 1;
        agent.startedTurn = true;
        emit('agent/inbox/claimed', { agent, message, turn: 1 });
        // The turn's own committed events, in the order a real DSH session records them.
        const committed = { type: 'assistant/message', data: { turn: 1, step: 1,
          message: { content: [{ type: 'text', text: 'the answer' }] },
          usage: { inputTokens: 700, outputTokens: 70, cacheReadTokens: 200, cacheWriteTokens: 30 } } };
        events.push(committed);
        emit('session/event', agent.session, committed);
        emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
        return { accepted: true };
      },
    },
  };
  return { backend: new DshA2ABackend(ctx), agent, prompts, emit };
};

test('PR-T4 S4: finishTurn really puts the sampled usage on the returned A2ARunResult', async () => {
  const host = fakeHost();
  const target = { sessionId: 'usage-session', cwd: '/synthetic/usage', agentPreset: 'standard' };
  const result = await host.backend.run(target, 'work', { requestId: 'request-s4-direct', signal: new AbortController().signal });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'the answer');
  // The assertion that fails the moment `finishTurn` stops attaching the sample: `resultOf` alone never
  // carries a `usage` field, so there is no other source for this value.
  assert.ok(result.usage, 'the backend must return the turn usage on the result itself (direct channel)');
  // tokens = prompt side (input + cache read + cache write); the cache read is the cached subset.
  assert.equal(result.usage.tokens, 700 + 200 + 30);
  assert.equal(result.usage.cachedTokens, 200);
  assert.equal(result.usage.outputTokens, 70);
  assert.ok(Number.isFinite(Date.parse(result.usage.sampledAt)), 'the sample is timestamped at the turn end');
  assert.equal(host.prompts.length, 1, 'exactly one turn ran');
  // The side channel is written too, under the same request identity — but the direct field is what
  // makes the sample survive a split module instance, so it must not be the only source.
  assert.equal(takeHostUsage('request-s4-direct')?.tokens, 700 + 200 + 30,
    'the slot is still recorded for older executors that only know the side channel');
});

test('PR-T4 S4: a turn with no provider usage returns no usage field at all, never a fabricated zero', async () => {
  const host = fakeHost();
  // Same host, but the committed message carries no usage bucket: the provider reported nothing.
  host.agent.session.snapshotEvents = () => [{ type: 'assistant/message', data: { turn: 1, step: 1,
    message: { content: [{ type: 'text', text: 'the answer' }] } } }];
  const target = { sessionId: 'usage-session', cwd: '/synthetic/usage', agentPreset: 'standard' };
  const result = await host.backend.run(target, 'work', { requestId: 'request-s4-empty', signal: new AbortController().signal });
  assert.equal(result.outcome, 'completed');
  assert.equal('usage' in result, false, 'an unmeasured turn must leave the field absent, not zero');
  assert.equal(takeHostUsage('request-s4-empty'), undefined, 'and nothing is recorded in the slot either');
});
