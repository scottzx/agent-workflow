import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeTaskTimeAnchor,
  attemptRoundOf,
  classifyTaskStatus,
  mapTaskToPanelStatus,
} from '../src/a2a-subagent-model.js';

test('attemptRoundOf only badges continuation rounds (attemptCount > 1)', () => {
  assert.equal(attemptRoundOf({ attemptCount: 1 }), 0);
  assert.equal(attemptRoundOf({ attemptCount: 0 }), 0);
  assert.equal(attemptRoundOf({ attemptCount: 2 }), 2);
  assert.equal(attemptRoundOf({ attemptCount: '3' }), 3);
  assert.equal(attemptRoundOf({ attemptCount: 1.9 }), 0, 'a non-integer below 2 is not a round badge');
  assert.equal(attemptRoundOf({ attemptCount: Number.NaN }), 0);
  assert.equal(attemptRoundOf(undefined), 0);
});

test('activeTaskTimeAnchor restarts only for a continue attempt, otherwise keeps createdAt/updatedAt', () => {
  const base = { createdAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T10:00:00.000Z' };
  assert.equal(activeTaskTimeAnchor({
    ...base, attemptCount: 2, currentAttemptOperation: 'continue',
    currentAttemptStartedAt: '2026-12-14T10:09:00.000Z',
  }), '2026-12-14T10:09:00.000Z');
  assert.equal(activeTaskTimeAnchor({ ...base, currentAttemptOperation: 'step_turn',
    currentAttemptStartedAt: '2026-12-14T10:09:00.000Z' }), base.createdAt, 'internal step turns do not reset the timer');
  assert.equal(activeTaskTimeAnchor({ ...base, currentAttemptOperation: 'continue' }), base.createdAt, 'missing attempt start falls back');
  assert.equal(activeTaskTimeAnchor({ updatedAt: base.updatedAt }), base.updatedAt, 'createdAt is optional');
});

test('a continued task re-enters the running bucket in both panel status vocabularies', () => {
  const continued = {
    displayStatus: 'working', executionStatus: 'working', attemptCount: 2,
    currentAttemptOperation: 'continue', currentAttemptStartedAt: '2026-12-14T10:09:00.000Z',
  };
  assert.equal(classifyTaskStatus(continued), 'working');
  assert.equal(mapTaskToPanelStatus(continued), 'running');
  assert.equal(mapTaskToPanelStatus({ ...continued, displayStatus: 'submitted', executionStatus: 'submitted' }), 'running',
    'a continued round in submitted keeps spinning in the original row');
  assert.equal(mapTaskToPanelStatus({ ...continued, displayStatus: 'not_started', executionStatus: 'not_started' }), 'running',
    'a continued round prepared but not yet admitted uses the same running bucket as submitted');
  assert.equal(mapTaskToPanelStatus({ displayStatus: 'submitted', executionStatus: 'submitted' }), 'waiting',
    'a non-continued submitted task keeps the existing waiting status');
});
