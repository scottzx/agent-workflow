import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyTurnCompletionAttribution,
  completionPolicyPatchSchema,
  decideCompletionAction,
  DEFAULT_COMPLETION_POLICY,
  resolveCompletionPolicy,
} from '../src/execution/completion-policy.js';

test('resolveCompletionPolicy merges DEFAULT <- role <- dispatch/workflow <- step', () => {
  const resolved = resolveCompletionPolicy(
    { onBackgroundPending: 'wait_then_nudge', backgroundIdleTimeoutMs: 600_000, onMissingSubmit: 'nudge_then_fail' },
    { onMissingSubmit: 'nudge_then_accept', missingSubmitMaxNudges: 2 },
    { onMissingSubmit: 'fail', onEmptyTurn: 'retry' },
  );
  assert.deepEqual(resolved, {
    ...DEFAULT_COMPLETION_POLICY,
    onBackgroundPending: 'wait_then_nudge',
    backgroundIdleTimeoutMs: 600_000,
    onMissingSubmit: 'fail',
    missingSubmitMaxNudges: 2,
    onEmptyTurn: 'retry',
  });
  assert.throws(() => completionPolicyPatchSchema.parse({ unknownKey: true }));
  assert.throws(() => completionPolicyPatchSchema.parse({ backgroundIdleTimeoutMs: 1000 }));
});

test('classifyTurnCompletionAttribution covers all 8 factual attributions with strict precedence', () => {
  assert.equal(classifyTurnCompletionAttribution({ explicitStatus: 'completed', hasProviderError: true }), 'explicit_completed');
  assert.equal(classifyTurnCompletionAttribution({ explicitStatus: 'blocked', backgroundTasksPending: true }), 'explicit_blocked');
  assert.equal(classifyTurnCompletionAttribution({ explicitStatus: 'waiting' }), 'explicit_waiting');
  assert.equal(classifyTurnCompletionAttribution({ hasProviderError: true, backgroundTasksPending: true }), 'provider_error');
  assert.equal(classifyTurnCompletionAttribution({ backgroundTasksPending: true, emptyTurn: true }), 'background_pending');
  assert.equal(classifyTurnCompletionAttribution({ hasActiveChildJobs: true, submitMode: 'explicit_submit' }), 'background_pending');
  assert.equal(classifyTurnCompletionAttribution({ emptyTurn: true, submitMode: 'explicit_submit' }), 'empty_or_truncated');
  assert.equal(classifyTurnCompletionAttribution({ truncated: true }), 'empty_or_truncated');
  assert.equal(classifyTurnCompletionAttribution({ submitMode: 'explicit_submit' }), 'missing_submit');
  assert.equal(classifyTurnCompletionAttribution({ submitMode: 'ticket_submit', ticketReady: false }), 'missing_submit');
  assert.equal(classifyTurnCompletionAttribution({ submitMode: 'ticket_submit', ticketReady: true }), 'normal_turn_end');
  assert.equal(classifyTurnCompletionAttribution({ submitMode: 'turn_end' }), 'normal_turn_end');
});

test('decideCompletionAction honors every policy slot, cap, and fallback degradation', () => {
  // Explicit outcomes.
  assert.deepEqual(
    decideCompletionAction({ attribution: 'explicit_completed', policy: DEFAULT_COMPLETION_POLICY, explicitSummary: 'all good' }),
    { kind: 'complete', source: 'explicit_submit', summary: 'all good' },
  );
  assert.equal(
    decideCompletionAction({ attribution: 'explicit_waiting', policy: DEFAULT_COMPLETION_POLICY }).kind,
    'keep_working',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'explicit_blocked', policy: DEFAULT_COMPLETION_POLICY, explicitSummary: 'need token' }).kind,
    'block',
  );

  // Background pending: keep_running vs wait_then_nudge vs fail.
  assert.deepEqual(
    decideCompletionAction({ attribution: 'background_pending', policy: DEFAULT_COMPLETION_POLICY }),
    { kind: 'keep_working', reason: 'background_pending' },
  );
  const waitPolicy = resolveCompletionPolicy({ onBackgroundPending: 'wait_then_nudge', backgroundIdleTimeoutMs: 60_000 });
  assert.equal(
    decideCompletionAction({ attribution: 'background_pending', policy: waitPolicy, elapsedSinceBackgroundWaitMs: 30_000 }).kind,
    'keep_working',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'background_pending', policy: waitPolicy, elapsedSinceBackgroundWaitMs: 60_000, nudgesUsed: 0 }).kind,
    'nudge',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'background_pending', policy: waitPolicy, elapsedSinceBackgroundWaitMs: 90_000, nudgesUsed: 1 }).kind,
    'keep_working',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'background_pending', policy: resolveCompletionPolicy({ onBackgroundPending: 'fail' }) }).kind,
    'fail',
  );

  // Missing submit modes.
  assert.equal(
    decideCompletionAction({ attribution: 'missing_submit', policy: DEFAULT_COMPLETION_POLICY, nudgesUsed: 0 }).kind,
    'nudge',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'missing_submit', policy: DEFAULT_COMPLETION_POLICY, nudgesUsed: 1 }).kind,
    'block',
  );
  assert.deepEqual(
    decideCompletionAction({ attribution: 'missing_submit', policy: resolveCompletionPolicy({ onMissingSubmit: 'accept' }) }),
    { kind: 'complete', source: 'accepted_fallback' },
  );
  assert.deepEqual(
    decideCompletionAction({ attribution: 'missing_submit', policy: resolveCompletionPolicy({ onMissingSubmit: 'nudge_then_accept' }), nudgesUsed: 1 }),
    { kind: 'complete', source: 'accepted_fallback' },
  );
  assert.equal(
    decideCompletionAction({ attribution: 'missing_submit', policy: resolveCompletionPolicy({ onMissingSubmit: 'nudge_then_fail' }), nudgesUsed: 1 }).kind,
    'fail',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'missing_submit', policy: resolveCompletionPolicy({ onMissingSubmit: 'fail' }) }).kind,
    'fail',
  );

  // Provider error: fallback_model degrades cleanly to fail when no fallback route exists.
  assert.equal(
    decideCompletionAction({ attribution: 'provider_error', policy: DEFAULT_COMPLETION_POLICY, hasFallbackRoute: true }).kind,
    'fallback_model',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'provider_error', policy: DEFAULT_COMPLETION_POLICY, hasFallbackRoute: false }).kind,
    'fail',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'provider_error', policy: resolveCompletionPolicy({ onProviderError: 'retry', providerErrorMaxRetries: 2 }), retriesUsed: 1 }).kind,
    'retry',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'provider_error', policy: resolveCompletionPolicy({ onProviderError: 'retry', providerErrorMaxRetries: 2 }), retriesUsed: 2 }).kind,
    'fail',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'provider_error', policy: resolveCompletionPolicy({ onProviderError: 'block' }) }).kind,
    'block',
  );

  // Empty / truncated turn.
  assert.equal(
    decideCompletionAction({ attribution: 'empty_or_truncated', policy: DEFAULT_COMPLETION_POLICY, nudgesUsed: 0 }).kind,
    'nudge',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'empty_or_truncated', policy: DEFAULT_COMPLETION_POLICY, nudgesUsed: 1 }).kind,
    'fail',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'empty_or_truncated', policy: resolveCompletionPolicy({ onEmptyTurn: 'retry' }), retriesUsed: 0 }).kind,
    'retry',
  );
  assert.equal(
    decideCompletionAction({ attribution: 'empty_or_truncated', policy: resolveCompletionPolicy({ onEmptyTurn: 'fail' }) }).kind,
    'fail',
  );
});
