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
import { hostUsageOf } from '../dist/a2a-executor.js';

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
