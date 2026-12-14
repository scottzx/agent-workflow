import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractManualRecoverySummary,
  installA2AManualRecoveryObserver,
} from '../dist/a2a-executor.js';

function makeEventCtx() {
  const listeners = new Set();
  return {
    on(eventName, fn) {
      if (eventName !== 'session/event') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(session, event) {
      for (const fn of [...listeners]) fn(session, event);
    },
  };
}

function makeSession(id, events) {
  return {
    id,
    snapshotEvents: () => events,
  };
}

test('extractManualRecoverySummary extracts final answer for human-initiated turns and rejects A2A turns', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'initial task' }], source: { kind: 'user', rpcId: 'a2a-deadbeef' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '', acpResult: { turn: 1, finalAnswer: '' } }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user', rpcId: 'b6e09b0b-9b39-4e04-ab1f-4210ee013ab0' } } },
    { seq: 7, type: 'user/message', data: { id: 'u3', role: 'user', content: [], source: { kind: 'user-approval' } } },
    { seq: 8, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'working', acpStream: { turn: 2, messagePhase: 'commentary' } }, { type: 'text', text: '', acpResult: { turn: 2, finalAnswer: '已完成构建和部署' } }] } } },
    { seq: 9, type: 'assistant/message', data: { turn: 2, message: { content: [] } } },
    { seq: 10, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ];

  assert.equal(extractManualRecoverySummary(events, 1), undefined, 'A2A-dispatched turn is ignored');
  assert.equal(extractManualRecoverySummary(events, 2), '已完成构建和部署', 'human retry turn extracts authoritative acpResult.finalAnswer');
});

test('installA2AManualRecoveryObserver auto-syncs completed human retries on failed A2A sessions and filters non-matching turns', async () => {
  const ctx = makeEventCtx();
  const calls = [];
  let taskState = 'TASK_STATE_FAILED';
  let running = false;
  let activeA2A = false;
  let failNext = false;

  const dispose = installA2AManualRecoveryObserver(ctx, {
    getHost: () => ({
      sessionTask: id => (id === 'sess-a2a' ? { state: taskState, running } : undefined),
    }),
    recoverFailed: async (sessionId, summary) => {
      calls.push({ sessionId, summary });
      if (failNext) {
        failNext = false;
        throw new Error('ARTIFACTS_INVALID');
      }
      taskState = 'TASK_STATE_COMPLETED';
    },
    hasActiveA2AExecution: () => activeA2A,
  });

  const humanTurnEvents = (turn, answer) => [
    { seq: 1, type: 'turn/start', data: { turn } },
    { seq: 2, type: 'user/message', data: { id: `u-${turn}`, role: 'user', content: [{ type: 'text', text: '重试一下' }], source: { kind: 'user', rpcId: `ui-${turn}` } } },
    { seq: 3, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: answer }] } } },
    { seq: 4, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
  ];

  // Ignored: non-A2A session
  ctx.emit(makeSession('sess-ordinary', humanTurnEvents(1, 'ok')), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  // Ignored: non-completed turn/end
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(2, 'partial')), { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } });
  // Ignored: active A2A execution or running task
  activeA2A = true;
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(2, 'ok')), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  activeA2A = false;
  running = true;
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(2, 'ok')), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  running = false;
  assert.equal(calls.length, 0);

  // Transient error on turn 2 does not mark turn handled and leaves task failed for next turn.
  failNext = true;
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(2, 'first try')), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal(taskState, 'TASK_STATE_FAILED');

  // Turn 3 succeeds -> recovers task to COMPLETED and deduplicates repeated turn/end.
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(3, '重试成功，已安装到设备')), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(3, '重试成功，已安装到设备')), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { sessionId: 'sess-a2a', summary: '重试成功，已安装到设备' });
  assert.equal(taskState, 'TASK_STATE_COMPLETED');

  // Subsequent follow-up turn on an already-COMPLETED session is NOT auto-resubmitted.
  ctx.emit(makeSession('sess-a2a', humanTurnEvents(4, 'follow-up explanation')), { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 2);

  dispose();
});
