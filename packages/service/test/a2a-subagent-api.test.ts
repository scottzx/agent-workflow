import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Task, TaskState } from '@a2a-js/sdk';
import { ServerCallContext } from '@a2a-js/sdk/server';
import { FileA2AStore } from '../src/a2a/store.js';
import { a2aListSessions } from '../src/a2a/resubmit.js';
import { listWorkbenchTasks, workbenchSnapshot } from '../src/execution/workbench.js';
import type { LedgerState } from '../src/execution/ledger.js';

const dshContext = () => new ServerCallContext({ requestedVersion: '1.0', user: { isAuthenticated: true, userName: 'dsh-a2a' } });
const otherContext = () => new ServerCallContext({ requestedVersion: '1.0', user: { isAuthenticated: true, userName: 'someone-else' } });

test('FileA2AStore.listSessionIds and a2aListSessions return scoped deduplicated sessions with running flags', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'a2a-list-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FileA2AStore(dir);
  t.after(() => store.close());

  const ctx = dshContext();
  store.saveTarget('ctx-1', { sessionId: 'sess-1', cwd: '/tmp' }, ctx);
  store.saveTarget('ctx-other', { sessionId: 'sess-foreign', cwd: '/tmp' }, otherContext());

  const task1 = Task.fromJSON({
    id: 'task-1',
    contextId: 'ctx-1',
    status: { state: TaskState.TASK_STATE_WORKING, timestamp: '2026-12-01T12:00:00.000Z' },
    metadata: { '1agents': { sessionId: 'sess-1' } },
  });
  const task2 = Task.fromJSON({
    id: 'task-2',
    contextId: 'ctx-2',
    status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: '2026-12-01T11:00:00.000Z' },
    metadata: { '1agents': { sessionId: 'sess-2' } },
  });
  await store.taskStore.save(task1, ctx);
  await store.taskStore.save(task2, ctx);

  const ids = store.listSessionIds(ctx).sort();
  assert.deepEqual(ids, ['sess-1', 'sess-2']);

  const listed = a2aListSessions({
    store,
    executor: { isRunning: taskId => taskId === 'task-1', releaseInput: () => {} },
  });
  assert.deepEqual([...listed.sessionIds].sort(), ['sess-1', 'sess-2']);
  assert.deepEqual(listed.runningSessionIds, ['sess-1']);
});

test('workbenchSnapshot projects backendTaskId and backendSessionId on AcpTaskSummary without breaking scoped list', () => {
  const ledger: LedgerState = {
    version: 1,
    sourceId: 'src-1',
    nextSequence: 1,
    jobs: {
      'job-a': {
        sourceId: 'src-1',
        jobId: 'job-a',
        title: 'Task A',
        originSessionId: 'origin-1',
        accessScopeRef: 'origin-1',
        originKind: 'session',
        originRef: 'origin-1',
        targetId: 'legacy:local',
        currentAttemptId: 'att-a',
        executionStatus: 'working',
        inFlightAttemptIds: ['att-a'],
        unresolvedAttemptIds: [],
        jobVersion: 1,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:05:00.000Z',
        provenance: 'native',
      },
      'job-b': {
        sourceId: 'src-1',
        jobId: 'job-b',
        title: 'Task B',
        originSessionId: 'origin-2',
        accessScopeRef: 'origin-2',
        originKind: 'session',
        originRef: 'origin-2',
        targetId: 'legacy:wsl',
        currentAttemptId: 'att-b',
        executionStatus: 'completed',
        inFlightAttemptIds: [],
        unresolvedAttemptIds: [],
        jobVersion: 1,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:06:00.000Z',
        provenance: 'native',
      },
    },
    attempts: {
      'att-a': {
        attemptId: 'att-a',
        jobId: 'job-a',
        operation: 'spawn',
        requestDigest: 'd1',
        targetId: 'legacy:local',
        provider: 'a2a',
        targetSnapshot: { targetId: 'legacy:local', remote: 'local' },
        input: {},
        backendRunRef: { provider: 'a2a', remote: 'local', taskId: 'task-a', sessionId: 'sess-a' },
        submissionStatus: 'accepted',
        executionStatus: 'working',
        stale: false,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:05:00.000Z',
      },
      'att-b': {
        attemptId: 'att-b',
        jobId: 'job-b',
        operation: 'spawn',
        requestDigest: 'd2',
        targetId: 'legacy:wsl',
        provider: 'a2a',
        targetSnapshot: { targetId: 'legacy:wsl', remote: 'wsl' },
        input: {},
        backendRunRef: { provider: 'a2a', remote: 'wsl', taskId: 'task-b', sessionId: 'sess-b' },
        submissionStatus: 'accepted',
        executionStatus: 'completed',
        stale: false,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:06:00.000Z',
      },
    },
    requests: {},
    events: [],
    acceptances: {},
  };

  const snap = workbenchSnapshot({ ledger, runs: [], reviews: [], actorId: 'owner' });
  const all = listWorkbenchTasks(snap);
  assert.equal(all.total, 2);
  const jobA = all.items.find(item => item.jobId === 'job-a');
  const jobB = all.items.find(item => item.jobId === 'job-b');
  assert.equal(jobA?.originSessionId, 'origin-1');
  assert.equal(jobA?.backendTaskId, 'task-a');
  assert.equal(jobA?.backendSessionId, 'sess-a');
  assert.equal(jobB?.originSessionId, 'origin-2');
  assert.equal(jobB?.backendTaskId, 'task-b');
  assert.equal(jobB?.backendSessionId, 'sess-b');
});
