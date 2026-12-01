import test from 'node:test';
import assert from 'node:assert/strict';
import { AcpSubagentMirror } from '../dist/subagent-mirror.js';

function assertLosslessJson(value, path = '$', ancestors = new Set()) {
  if (value === null) return;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return;
  if (type === 'number') {
    assert.ok(Number.isFinite(value), `${path}: non-finite number ${String(value)}`);
    assert.equal(Object.is(value, -0), false, `${path}: negative zero`);
    return;
  }
  assert.equal(type, 'object', `${path}: non-JSON type ${type}`);
  assert.equal(ancestors.has(value), false, `${path}: cyclic reference`);
  ancestors.add(value);
  if (Array.isArray(value)) {
    assert.equal(Object.getPrototypeOf(value), Array.prototype, `${path}: non-plain array prototype`);
    for (let i = 0; i < value.length; i += 1) {
      assert.ok(Object.prototype.hasOwnProperty.call(value, i), `${path}[${i}]: sparse array hole`);
      assertLosslessJson(value[i], `${path}[${i}]`, ancestors);
    }
  } else {
    assert.equal(Object.getPrototypeOf(value), Object.prototype, `${path}: non-plain object prototype`);
    for (const [k, v] of Object.entries(value)) {
      assert.notEqual(v, undefined, `${path}.${k}: explicit undefined property`);
      assertLosslessJson(v, `${path}.${k}`, ancestors);
    }
  }
  ancestors.delete(value);
}

function createFakeHost() {
  const sessions = new Map();
  const persisted = new Map();

  function makeSession(id, meta = {}) {
    const events = [];
    const header = {
      version: 4,
      id,
      createdAt: 1700000000000,
      isSeeded: false,
      ...meta,
    };
    const session = {
      id,
      header,
      events,
      append(type, data) {
        assertLosslessJson(data, `${id}:${type}`);
        const ev = { type, seq: events.length + 1, time: 1700000000000 + events.length + 1, data };
        events.push(ev);
        return ev;
      },
      snapshotEvents(fromOffset = 0) {
        return events.slice(fromOffset);
      },
    };
    sessions.set(id, session);
    return session;
  }

  const parentSession = makeSession('parent-session-1', {
    cwd: '/repo/project',
    delegationDepth: 0,
  });

  const ctx = {
    sessions: {
      get: id => sessions.get(id),
      create: (id, { meta }) => makeSession(id, meta),
    },
    sessionPersistence: {
      async create(header, options) {
        const record = { header, options, appended: [], flushed: false, closed: false };
        persisted.set(header.id, record);
        return {
          async append(events) { record.appended.push(...events); },
          async flush() { record.flushed = true; },
          async close() { record.closed = true; },
        };
      },
    },
  };

  const parentAgent = {
    id: 'parent-session-1',
    session: parentSession,
    ctx: {
      get(key) {
        if (key === 'agentPresets') return { composedPreset: () => 'antigravity-preset' };
        return undefined;
      },
    },
  };

  return { ctx, parentAgent, parentSession, sessions, persisted };
}

test('AcpSubagentMirror creates DSH subagent child sessions, catalogs them, and persists durable steps', async () => {
  const { ctx, parentAgent, parentSession, sessions, persisted } = createFakeHost();
  const mirror = new AcpSubagentMirror(ctx, parentAgent, 'req-1');

  mirror.noteParentInvoke({
    toolCallId: 'inv-1',
    title: 'Run invoke_subagent',
    rawInput: {
      Role: '调研子智能体',
      TypeName: 'research',
      Prompt: 'Check DSH TodoPanel and SubagentHeaderLineage',
    },
  });

  const subUuid = '11111111-2222-4333-8444-555555555555';

  // Unprefixed parent tool is not intercepted.
  assert.equal(
    mirror.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read_file', status: 'in_progress' }, 1),
    false,
  );

  // Prefixed subagent tool calls are routed into the mirrored child session.
  assert.equal(
    mirror.handleToolEvent(
      {
        sessionUpdate: 'tool_call',
        toolCallId: `${subUuid}:grep-1`,
        title: 'grep_search',
        kind: 'search',
        status: 'in_progress',
        rawInput: { Query: 'TodoPanel' },
      },
      2,
    ),
    true,
  );
  assert.equal(
    mirror.handleToolEvent(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: `${subUuid}:grep-1`,
        status: 'completed',
        rawOutput: 'Found TodoPanel.tsx',
      },
      3,
    ),
    true,
  );

  // An unsettled child tool call will be flushed when finishAll runs.
  assert.equal(
    mirror.handleToolEvent(
      {
        sessionUpdate: 'tool_call',
        toolCallId: `${subUuid}:read-2`,
        title: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/repo/project/TodoPanel.tsx' },
      },
      -0,
    ),
    true,
  );

  await mirror.finishAll('completed');

  const childId = `acp-sub-${subUuid}`;
  const child = sessions.get(childId);
  assert.ok(child, 'child session should be registered in ctx.sessions');
  assert.equal(child.header.origin, 'subagent');
  assert.equal(child.header.parentSession, 'parent-session-1');
  assert.equal(child.header.cwd, '/repo/project');
  assert.equal(child.header.agentPreset, 'antigravity-preset');
  assert.equal(child.header.delegationDepth, 1);

  // Parent session received a valid subagent/catalog entry.
  assert.equal(parentSession.events.length, 1);
  assert.equal(parentSession.events[0].type, 'subagent/catalog');
  assert.deepEqual(parentSession.events[0].data, {
    version: 0,
    childId,
    childCreatedAt: 1700000000000,
    mode: 'one-shot',
    label: '调研子智能体',
  });

  // Child session contains only valid durable SessionEventMap events (never transient assistant/live-chunk).
  const eventTypes = child.events.map(e => e.type);
  assert.deepEqual(eventTypes, [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'step/start',
    'assistant/message',
    'step/end',
    'step/start',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);
  assert.deepEqual(child.events[1].data, {
    version: 3,
    mode: 'one-shot',
    provider: 'oneagents-acp-subagent',
    label: '调研子智能体',
  });
  assert.equal(child.events[2].data.content[0].text, 'Check DSH TodoPanel and SubagentHeaderLineage');
  const firstMsg = child.events[4].data.message.content[0];
  assert.equal(firstMsg.acpTool.tool.toolCallId, 'grep-1');
  assert.equal(firstMsg.acpTool.tool.status, 'completed');
  const secondMsg = child.events[7].data.message.content[0];
  assert.equal(secondMsg.acpTool.tool.toolCallId, 'read-2');
  assert.equal(Object.is(secondMsg.acpTool.sequence, 0), true);
  assert.deepEqual(child.events[9].data, { turn: 1, reason: { kind: 'completed' } });

  // Child log was persisted and flushed cleanly.
  const store = persisted.get(childId);
  assert.ok(store);
  assert.equal(store.options.inheritedEventCount, 0);
  assert.equal(store.appended.length, child.events.length);
  assert.equal(store.flushed, true);
  assert.equal(store.closed, true);
});

test('AcpSubagentMirror emits valid aborted/error TurnEndReason and falls back cleanly without host sessions', async () => {
  const { ctx, parentAgent, sessions } = createFakeHost();
  const mirror = new AcpSubagentMirror(ctx, parentAgent, 'req-2');
  const subUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(
    mirror.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: `${subUuid}:t1`, title: 'bash', status: 'in_progress' }, 1),
    true,
  );
  await mirror.finishAll('aborted');
  const child = sessions.get(`acp-sub-${subUuid}`);
  const turnEnd = child.events.at(-1);
  assert.equal(turnEnd.type, 'turn/end');
  assert.deepEqual(turnEnd.data, { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } });

  // Without ctx.sessions.create, mirroring safely falls back to parent stream (returns false).
  const noSessionsMirror = new AcpSubagentMirror({}, parentAgent, 'req-3');
  assert.equal(
    noSessionsMirror.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: `${subUuid}:t2`, title: 'bash', status: 'in_progress' }, 1),
    false,
  );
});
