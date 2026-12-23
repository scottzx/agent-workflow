import assert from 'node:assert/strict';
import test from 'node:test';
import { JobLedger, type LedgerState } from '../src/execution/ledger.js';
import {
  computeDispatchPolicyDigest, consumeFrozenDispatchPolicy, DispatchPolicyError,
  dispatchPolicyFailureOf, freezeDispatchPolicySnapshot, validateFrozenDispatchPolicy,
  type FrozenDispatchPolicy, type FrozenDispatchPolicySnapshot,
} from '../src/execution/dispatch-policy.js';

function snapshot(): FrozenDispatchPolicySnapshot {
  return {
    schemaVersion: 1,
    slotSource: 'routing',
    slot: {
      primary: { provider: 'worker', model: 'group/deepseek-v4.1', deliveryMode: 'workspace_git', readOnly: false, family: 'deepseek' },
      fallbacks: [{ provider: 'reviewer', model: 'group/grok', deliveryMode: 'workspace_git', readOnly: true, family: 'grok' }],
      fallbackOn: ['quota', 'timeout'],
      maxFallbackDurationMs: 60000,
    },
    peer: { source: 'peerJobId', endpoint: { provider: 'worker', model: 'group/claude', family: 'claude' }, family: 'claude' },
    deliveryMode: 'workspace_git',
    readOnly: false,
    lifecycleMode: 'trial',
    target: { targetId: 'target-a', configVersion: 2, connectionId: 'conn-a', connectionVersion: 1 },
    rejections: [],
  };
}
const frozenPolicy = (): FrozenDispatchPolicy => freezeDispatchPolicySnapshot(snapshot());
const baseInput = {
  originSessionId: 'root',
  targetSnapshot: { targetId: 'target-a', configVersion: 2, connectionId: 'conn-a', connectionVersion: 1 },
  input: { prompt: 'dispatch policy fixture' },
};
function fixture() {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  return { ledger, saved: () => saved };
}
function caught(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  assert.fail('expected a rejection');
}
function policyError(error: unknown): DispatchPolicyError {
  assert.ok(error instanceof DispatchPolicyError, `expected DispatchPolicyError, got ${String(error)}`);
  return error;
}

test('prepare persists the frozen snapshot and digest on Job/Attempt and survives restart', () => {
  const f = fixture(), policy = frozenPolicy();
  const prepared = f.ledger.prepare({ ...baseInput, dispatchPolicy: policy });
  assert.deepEqual(prepared.attempt.dispatchPolicy, policy);
  assert.deepEqual(prepared.job.dispatchPolicy, policy);
  assert.deepEqual(f.saved()?.attempts[prepared.attempt.attemptId]?.dispatchPolicy, policy);
  assert.deepEqual(f.saved()?.jobs[prepared.job.jobId]?.dispatchPolicy, policy);

  const restored = new JobLedger(f.saved(), () => {});
  assert.deepEqual(restored.getAttempt(prepared.attempt.attemptId).dispatchPolicy, policy);
  assert.deepEqual(restored.get('root', prepared.job.jobId).dispatchPolicy, policy);

  const split = f.ledger.prepare({ ...baseInput, dispatchPolicySnapshot: snapshot(), policyDigest: policy.policyDigest });
  assert.deepEqual(split.attempt.dispatchPolicy, policy);
});

test('tampered digest, changed frozen policy and mixed input shapes fail closed with structured errors', () => {
  const f = fixture(), policy = frozenPolicy();
  const tampered = structuredClone(policy);
  tampered.slot.primary.model = 'tampered/model';
  const mismatch = policyError(caught(() => f.ledger.prepare({ ...baseInput, dispatchPolicy: tampered })));
  assert.equal(mismatch.code, 'POLICY_DIGEST_MISMATCH');
  assert.equal(mismatch.failure.expectedDigest, tampered.policyDigest);
  assert.equal(mismatch.failure.actualDigest, computeDispatchPolicyDigest(tampered));
  assert.deepEqual(dispatchPolicyFailureOf(mismatch), mismatch.failure);
  assert.equal(f.saved(), undefined, 'a rejected prepare must not persist a Job/Attempt');
  assert.deepEqual(f.ledger.snapshot().jobs, {});

  const mixed = policyError(caught(() => f.ledger.prepare({ ...baseInput, dispatchPolicy: policy, policyDigest: policy.policyDigest })));
  assert.equal(mixed.code, 'POLICY_CONFLICT');

  const first = f.ledger.prepare({ ...baseInput, dispatchPolicy: policy });
  const changed = structuredClone(policy);
  changed.slot.primary.model = 'another/model';
  changed.policyDigest = computeDispatchPolicyDigest(changed);
  const conflict = policyError(caught(() => f.ledger.prepare({ ...baseInput, jobId: first.job.jobId, dispatchPolicy: changed })));
  assert.equal(conflict.code, 'POLICY_CONFLICT');
  assert.equal(conflict.failure.expectedDigest, policy.policyDigest);
  assert.equal(conflict.failure.actualDigest, changed.policyDigest);
});

test('legacy records without policy fields keep preparing and dispatching', () => {
  const f = fixture(), first = f.ledger.prepare(baseInput);
  const legacy = structuredClone(f.saved()!);
  delete legacy.attempts[first.attempt.attemptId]!.dispatchPolicy;
  delete legacy.jobs[first.job.jobId]!.dispatchPolicy;
  const restored = new JobLedger(legacy, () => {});

  const continued = restored.prepare({ ...baseInput, jobId: first.job.jobId });
  assert.equal(continued.attempt.dispatchPolicy, undefined);
  assert.equal(continued.job.dispatchPolicy, undefined);
  assert.doesNotThrow(() => restored.markDispatching(continued.attempt.attemptId));
  assert.equal(consumeFrozenDispatchPolicy(undefined, undefined), undefined);
});

test('M1: the early replay and prepare share one request digest, and a changed policy under one clientRequestId conflicts', () => {
  const f = fixture(), policy = frozenPolicy();
  const request = { ...baseInput, clientRequestId: 'm1-replay', dispatchPolicy: policy };
  const first = f.ledger.prepare(request);

  // The gateway's early read-only replay runs BEFORE the frozen policy exists: it must compute the
  // same request digest as the prepare that stored the policy, or every retry looks like a conflict.
  const earlyReplay = f.ledger.replay({ ...baseInput, clientRequestId: 'm1-replay' });
  assert.equal(earlyReplay?.idempotent, true);
  assert.equal(earlyReplay?.job.jobId, first.job.jobId);
  assert.equal(earlyReplay?.attempt.attemptId, first.attempt.attemptId);

  // A prepare that carries the same policy replays the very same Job/Attempt.
  const same = f.ledger.prepare(request);
  assert.equal(same.idempotent, true);
  assert.equal(same.attempt.attemptId, first.attempt.attemptId);
  assert.equal(same.job.jobId, first.job.jobId);

  // Same clientRequestId, same request input, different frozen policy: fail closed with POLICY_CONFLICT.
  const changed = structuredClone(policy);
  changed.slot.primary.model = 'another/model';
  changed.policyDigest = computeDispatchPolicyDigest(changed);
  const conflict = policyError(caught(() => f.ledger.prepare({ ...request, dispatchPolicy: changed })));
  assert.equal(conflict.code, 'POLICY_CONFLICT');
  assert.equal(conflict.failure.expectedDigest, policy.policyDigest);
  assert.equal(conflict.failure.actualDigest, changed.policyDigest);

  // The legacy no-policy path keeps its plain idempotency and never sees a policy conflict.
  const legacyFirst = f.ledger.prepare({ ...baseInput, clientRequestId: 'm1-legacy' });
  const legacyReplay = f.ledger.prepare({ ...baseInput, clientRequestId: 'm1-legacy' });
  assert.equal(legacyReplay.idempotent, true);
  assert.equal(legacyReplay.attempt.attemptId, legacyFirst.attempt.attemptId);
  assert.equal(legacyReplay.attempt.dispatchPolicy, undefined);
});

test('canonical digest is stable across key order and JSON round-trip, and rejects credentials', () => {
  const original = snapshot();
  const reordered = Object.fromEntries(Object.entries(original).reverse()) as FrozenDispatchPolicySnapshot;
  assert.equal(computeDispatchPolicyDigest(original), computeDispatchPolicyDigest(reordered));
  assert.equal(freezeDispatchPolicySnapshot(original).policyDigest, freezeDispatchPolicySnapshot(reordered).policyDigest);

  const policy = frozenPolicy();
  assert.deepEqual(validateFrozenDispatchPolicy(JSON.parse(JSON.stringify(policy))), policy);
  assert.equal(consumeFrozenDispatchPolicy(policy, JSON.parse(JSON.stringify(policy)))?.policyDigest, policy.policyDigest);

  const withCredential = { ...snapshot(), token: 'leak' } as FrozenDispatchPolicySnapshot;
  assert.equal(policyError(caught(() => freezeDispatchPolicySnapshot(withCredential))).code, 'POLICY_INVALID');
});

test('consume boundary re-verifies the persisted snapshot before dispatch', () => {
  const f = fixture(), policy = frozenPolicy();
  const prepared = f.ledger.prepare({ ...baseInput, dispatchPolicy: policy });
  const stored = structuredClone(f.saved()!);
  stored.attempts[prepared.attempt.attemptId]!.dispatchPolicy!.slot.primary.model = 'tampered/model';
  const restored = new JobLedger(stored, () => {});
  const mismatch = policyError(caught(() => restored.markDispatching(prepared.attempt.attemptId)));
  assert.equal(mismatch.code, 'POLICY_DIGEST_MISMATCH');
  assert.equal(mismatch.failure.field, 'policyDigest');
});
