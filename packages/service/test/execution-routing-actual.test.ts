import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JobLedger, actualRoutingOf, routingProvenanceOf,
  type AttemptRoutingRecord, type LedgerState,
} from '../src/execution/ledger.js';

const target = {
  targetId: 'host:remote', configVersion: 3, connectionId: 'remote:drill', connectionVersion: 7,
  provider: 'a2a', remote: 'drill',
};
const baseInput = { originSessionId: 'root', targetSnapshot: target, input: { prompt: 'route proof', cwd: '/project' } };

function fixture() {
  let saved: LedgerState | undefined;
  const ledger = new JobLedger(undefined, next => { saved = structuredClone(next); });
  return { ledger, saved: () => saved! };
}

function route(overrides: Partial<AttemptRoutingRecord> = {}): AttemptRoutingRecord {
  return {
    selected: { provider: 'magpie', model: 'deepseek-flash', deliveryMode: 'workspace_files' },
    fallbacks: [{ from: 'magpie/group/deepseek-v4.1', to: 'magpie/deepseek-flash', trigger: 'http_429', elapsedMs: 12 }],
    elapsedMs: 34,
    ...overrides,
  };
}

function dispatch(ledger: JobLedger) {
  const prepared = ledger.prepare(baseInput);
  ledger.markDispatching(prepared.attempt.attemptId);
  return prepared;
}

test('accept is the sole writer of an actual route, freezing target/connection/policy provenance', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  const policyDigest = 'a'.repeat(64);
  ledger.accept(attempt.attemptId, { provider: 'a2a', remote: 'drill', taskId: 'task-1' },
    { executionStatus: 'working', routing: route({ policyDigest }) });

  const stored = ledger.getAttempt(attempt.attemptId);
  assert.equal(stored.routing?.routeSource, 'actual');
  assert.equal(routingProvenanceOf(stored.routing), 'actual');
  assert.ok(actualRoutingOf(stored));
  assert.equal(stored.routing?.targetId, target.targetId);
  assert.equal(stored.routing?.connectionId, target.connectionId);
  assert.equal(stored.routing?.connectionVersion, target.connectionVersion);
  assert.equal(stored.routing?.policyDigest, policyDigest);
  assert.deepEqual(stored.routing?.selected, route().selected);
  assert.equal(stored.routing?.fallbacks.length, 1);
  assert.equal(stored.routing?.fallbacks[0]?.trigger, 'http_429');
  assert.equal(stored.routing?.elapsedMs, 34);
  assert.ok(ledger.events('root', attempt.jobId).some(event => event.type === 'attempt.routing_actual'));
});

test('a declared fallback stays declared through submission_unknown and pre-Task rejection', () => {
  const unknown = fixture();
  const first = dispatch(unknown.ledger);
  unknown.ledger.recordDeclaredRouting(first.attempt.attemptId, route(), 'b'.repeat(64));
  unknown.ledger.markUnknown(first.attempt.attemptId, 'response lost');
  let stored = unknown.ledger.getAttempt(first.attempt.attemptId);
  assert.equal(stored.submissionStatus, 'submission_unknown');
  assert.equal(stored.routing?.routeSource, 'declared');
  assert.equal(stored.routing?.policyDigest, 'b'.repeat(64));
  assert.equal(actualRoutingOf(stored), undefined);

  const rejected = fixture();
  const second = rejected.ledger.prepare(baseInput);
  rejected.ledger.recordDeclaredRouting(second.attempt.attemptId, route());
  rejected.ledger.knownNotSubmitted(second.attempt.attemptId, { executionStatus: 'rejected', diagnostic: 'admission refused' });
  stored = rejected.ledger.getAttempt(second.attempt.attemptId);
  assert.equal(stored.submissionStatus, 'known_not_submitted');
  assert.equal(stored.routing?.routeSource, 'declared');
  assert.equal(actualRoutingOf(stored), undefined);
});

test('observe cannot promote a declared route to actual, and refuses a forged replacement', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  ledger.recordDeclaredRouting(attempt.attemptId, route());
  ledger.accept(attempt.attemptId, { taskId: 'task-2' }, { executionStatus: 'working' });
  // Acceptance without routing facts must not silently promote the earlier declaration.
  assert.equal(ledger.getAttempt(attempt.attemptId).routing?.routeSource, 'declared');

  ledger.observe(attempt.attemptId, {
    executionStatus: 'completed',
    routing: route({ routeSource: 'actual', selected: { provider: 'x', model: 'forged' } }),
  });
  const stored = ledger.getAttempt(attempt.attemptId);
  assert.equal(stored.routing?.routeSource, 'declared');
  assert.equal(stored.routing?.selected.model, 'deepseek-flash', 'a forged actual must not replace declared facts');
  assert.equal(actualRoutingOf(stored), undefined);
  assert.ok(ledger.events('root', attempt.jobId).some(event => event.type === 'attempt.routing_guard'));
});

test('accept promotes a declared fallback to actual with both audit events', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  ledger.recordDeclaredRouting(attempt.attemptId, route());
  ledger.accept(attempt.attemptId, { taskId: 'task-3' },
    { executionStatus: 'working', routing: route({ policyDigest: 'c'.repeat(64) }) });

  const stored = ledger.getAttempt(attempt.attemptId);
  assert.equal(stored.routing?.routeSource, 'actual');
  assert.equal(stored.routing?.policyDigest, 'c'.repeat(64));
  assert.ok(actualRoutingOf(stored));
  const types = ledger.events('root', attempt.jobId).map(event => event.type);
  assert.ok(types.includes('attempt.routing_declared'));
  assert.ok(types.includes('attempt.routing_actual'));
});

test('a proven actual route is never downgraded by a later declaration', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  ledger.accept(attempt.attemptId, { taskId: 'task-4' }, { routing: route() });
  ledger.recordDeclaredRouting(attempt.attemptId, route({ selected: { provider: 'x', model: 'forged' } }));
  const stored = ledger.getAttempt(attempt.attemptId);
  assert.equal(stored.routing?.routeSource, 'actual');
  assert.equal(stored.routing?.selected.model, 'deepseek-flash');
});

test('S1: a plain observation cannot rewrite a proven actual route, and a rejected write is guarded', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  const policyDigest = 'd'.repeat(64);
  ledger.accept(attempt.attemptId, { taskId: 'task-s1' },
    { executionStatus: 'working', routing: route({ policyDigest }) });
  const proven = ledger.getAttempt(attempt.attemptId).routing;
  assert.equal(proven?.routeSource, 'actual');

  // Different facts labelled `actual` must neither replace selected/fallbacks nor keep `actual` provenance.
  const forged = route({ routeSource: 'actual', selected: { provider: 'x', model: 'forged' }, fallbacks: [] });
  const guarded = ledger.observe(attempt.attemptId, { routing: forged });
  const stored = ledger.getAttempt(attempt.attemptId);
  assert.equal(guarded.persisted, false, 'a guarded write changes no fact');
  assert.equal(stored.routing?.routeSource, 'actual');
  assert.deepEqual(stored.routing?.selected, proven?.selected);
  assert.equal(stored.routing?.fallbacks.length, 1);
  assert.equal(stored.routing?.policyDigest, policyDigest);
  const guards = ledger.events('root', attempt.jobId).filter(event => event.type === 'attempt.routing_guard');
  assert.equal(guards.length, 1, 'the rejected write is audited once');
  assert.equal((guards[0]!.data as { reason: string }).reason, 'actual_route_cannot_be_rewritten_by_observation');

  // The same rejected payload does not spam a second guard event.
  ledger.observe(attempt.attemptId, { routing: forged });
  assert.equal(ledger.events('root', attempt.jobId).filter(event => event.type === 'attempt.routing_guard').length, 1);

  // An identical restatement of the stored facts is a silent no-op: no guard, no rewrite.
  ledger.observe(attempt.attemptId, { routing: route({ policyDigest }) });
  const restated = ledger.getAttempt(attempt.attemptId);
  assert.deepEqual(restated.routing, proven);
  assert.equal(ledger.events('root', attempt.jobId).filter(event => event.type === 'attempt.routing_guard').length, 1);
});

test('legacy records without routeSource reload as legacy/declared and never claim actual', () => {
  const f = fixture();
  const { attempt } = dispatch(f.ledger);
  const legacy = route();
  f.ledger.accept(attempt.attemptId, { taskId: 'task-5' }, { routing: legacy });

  const saved = structuredClone(f.saved());
  const stored = saved.attempts[attempt.attemptId]!;
  delete (stored.routing as { routeSource?: string }).routeSource;
  delete stored.routing?.policyDigest;
  delete stored.routing?.targetId;
  const restored = new JobLedger(saved, () => {});

  const reloaded = restored.getAttempt(attempt.attemptId);
  assert.equal(reloaded.routing?.routeSource, undefined);
  assert.equal(routingProvenanceOf(reloaded.routing), 'legacy');
  assert.equal(actualRoutingOf(reloaded), undefined);
  assert.deepEqual(reloaded.routing?.selected, legacy.selected);

  restored.observe(attempt.attemptId, { routing: route({ selected: { provider: 'x', model: 'y' } }) });
  const after = restored.getAttempt(attempt.attemptId);
  assert.equal(after.routing?.routeSource, 'declared');
  assert.equal(actualRoutingOf(after), undefined);
});

test('malformed route provenance is rejected at write boundaries', () => {
  const { ledger } = fixture();
  const { attempt } = dispatch(ledger);
  assert.throws(
    () => ledger.recordDeclaredRouting(attempt.attemptId, route({ routeSource: 'guessed' as never })),
    /routeSource/,
  );
  assert.throws(
    () => ledger.accept(attempt.attemptId, { taskId: 'task-6' },
      { routing: route({ routeSource: 'guessed' as never }) }),
    /routeSource/,
  );
});
