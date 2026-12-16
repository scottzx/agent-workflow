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

function createFakeHost(options = {}) {
  const sessions = new Map();
  const persisted = new Map();
  const deletedSessionIds = [];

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
      append(type, data, opts) {
        if (options.failParentCatalog && id === 'parent-session-1' && type === 'subagent/catalog') {
          throw new Error('catalog write failed');
        }
        if (options.requireSurfaceOp && (type === 'user/message' || type === 'assistant/message') && opts?.surfaceOp !== 'append') {
          throw new Error(`session event "${type}" is surface-eligible and requires a surfaceOp marker`);
        }
        if (options.failAssistantMessage && type === 'assistant/message') {
          throw new Error('simulated assistant/message rejection');
        }
        assertLosslessJson(data, `${id}:${type}`);
        const ev = { type, seq: events.length + 1, time: 1700000000000 + events.length + 1, data, ...(opts ? { surfaceOp: opts.surfaceOp } : {}) };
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
      delete: id => { deletedSessionIds.push(id); return sessions.delete(id); },
    },
    sessionPersistence: {
      async create(header, createOpts) {
        const record = { header, options: createOpts, appended: [], flushed: false, closed: false };
        persisted.set(header.id, record);
        return {
          async append(events) { record.appended.push(...events); },
          async flush() {
            if (options.hangFlush) return new Promise(() => {});
            record.flushed = true;
          },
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

  return { ctx, parentAgent, parentSession, sessions, persisted, deletedSessionIds };
}

test('AcpSubagentMirror eagerly mirrors invoke_subagent and binds UUID-prefixed child tool events without duplicates', async () => {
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

  // Child session is already created & cataloged immediately on invoke_subagent.
  const childId = 'acp-sub-inv-1';
  assert.ok(sessions.get(childId), 'child session should exist immediately on invoke_subagent');
  assert.equal(parentSession.events.length, 1);

  const subUuid = '11111111-2222-4333-8444-555555555555';

  // Unprefixed parent tool is not intercepted.
  assert.equal(
    mirror.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read_file', status: 'in_progress' }, 1),
    false,
  );

  // Prefixed subagent tool calls bind to the eagerly created child (no duplicate session).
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

  // Exactly 2 sessions exist in total: parent + 1 child (no duplicate created for subUuid).
  assert.equal(sessions.size, 2);
  const child = sessions.get(childId);
  assert.ok(child);
  assert.equal(child.header.origin, 'subagent');
  assert.equal(child.header.parentSession, 'parent-session-1');
  assert.equal(child.header.cwd, '/repo/project');
  assert.equal(child.header.agentPreset, 'antigravity-preset');
  assert.equal(child.header.delegationDepth, 1);

  // Parent session received exactly one valid subagent/catalog entry.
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

test('AcpSubagentMirror mirrors async invoke_subagent even when zero prefixed child tool events arrive', async () => {
  const { ctx, parentAgent, parentSession, sessions, persisted } = createFakeHost();
  const mirror = new AcpSubagentMirror(ctx, parentAgent, 'req-async');

  mirror.noteParentInvoke({
    toolCallId: 'call_17847140444304689929',
    title: 'Run invoke_subagent',
    status: 'completed',
    rawInput: {
      Role: 'OpenMotion README Researcher',
      TypeName: 'research',
      Prompt: 'Search OpenMotion README via search_web',
    },
  });

  await mirror.finishAll('completed');

  const childId = 'acp-sub-call_17847140444304689929';
  const child = sessions.get(childId);
  assert.ok(child, 'async subagent should still produce a DSH child session');
  assert.deepEqual(child.events.map(e => e.type), [
    'turn/start',
    'subagent/descriptor',
    'user/message',
    'turn/end',
  ]);
  assert.equal(parentSession.events.length, 1);
  assert.equal(parentSession.events[0].data.label, 'OpenMotion README Researcher');
  const store = persisted.get(childId);
  assert.ok(store);
  assert.equal(store.appended.length, 4);
  assert.equal(store.flushed, true);
  assert.equal(store.closed, true);
});

test('AcpSubagentMirror waits for Role/Prompt when an initial invoke_subagent frame lacks rawInput', async () => {
  const { ctx, parentAgent, parentSession, sessions } = createFakeHost();
  const mirror = new AcpSubagentMirror(ctx, parentAgent, 'req-late-input');

  // Frame 1: in_progress without rawInput yet — must not lock in generic "ACP Subagent" label.
  mirror.noteParentInvoke({
    toolCallId: 'call-late-1',
    title: 'Run invoke_subagent',
    status: 'in_progress',
  });
  assert.equal(sessions.size, 1, 'must defer child creation until rawInput arrives or call settles');

  // Frame 2: update arrives with Role/Prompt — now creates child with real metadata.
  mirror.noteParentInvoke({
    toolCallId: 'call-late-1',
    title: 'Run invoke_subagent',
    status: 'in_progress',
    rawInput: {
      Role: 'Late Metadata Researcher',
      TypeName: 'research',
      Prompt: 'Inspect delayed prompt',
    },
  });
  await mirror.finishAll('completed');

  const child = sessions.get('acp-sub-call-late-1');
  assert.ok(child);
  assert.equal(parentSession.events.length, 1);
  assert.equal(parentSession.events[0].data.label, 'Late Metadata Researcher');
  assert.equal(child.events[2].type, 'user/message');
  assert.equal(child.events[2].data.content[0].text, 'Inspect delayed prompt');
});

test('AcpSubagentMirror bounds finishAll persistence teardown and cleans up orphan handles on catalog failure', async () => {
  // S1 regression: a hung persistence flush must not stall finishAll past persistenceTimeoutMs.
  const hung = createFakeHost({ hangFlush: true });
  const slowMirror = new AcpSubagentMirror(hung.ctx, hung.parentAgent, 'req-slow', { persistenceTimeoutMs: 40 });
  slowMirror.noteParentInvoke({
    toolCallId: 'inv-slow',
    title: 'Run invoke_subagent',
    rawInput: { Role: 'Slow Worker', TypeName: 'research', Prompt: 'Do work' },
  });
  const t0 = Date.now();
  await slowMirror.finishAll('completed');
  assert.ok(Date.now() - t0 < 500, 'finishAll must resolve promptly when persistence flush hangs');

  // S2 regression: if catalog registration fails after session creation, close persistence handle and delete session.
  const broken = createFakeHost({ failParentCatalog: true });
  const brokenMirror = new AcpSubagentMirror(broken.ctx, broken.parentAgent, 'req-broken');
  brokenMirror.noteParentInvoke({
    toolCallId: 'inv-broken',
    title: 'Run invoke_subagent',
    rawInput: { Role: 'Broken Worker', TypeName: 'research', Prompt: 'Fail catalog' },
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(broken.deletedSessionIds, ['acp-sub-inv-broken']);
  assert.equal(broken.persisted.get('acp-sub-inv-broken')?.closed, true);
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

test('AcpSubagentMirror passes surfaceOp: append on DSH 0.3 surface events and always closes step/start on failure', async () => {
  // 1. DSH 0.3 strict surfaceOp requirement for user/message and assistant/message.
  const host1 = createFakeHost({ requireSurfaceOp: true });
  const mirror1 = new AcpSubagentMirror(host1.ctx, host1.parentAgent, 'req-v4');
  mirror1.noteParentInvoke({
    toolCallId: 'inv-v4',
    title: 'Run invoke_subagent',
    rawInput: { Role: 'V4 校验子智能体', Prompt: 'Inspect surfaceOp compliance' },
  });
  const subUuid = '11111111-2222-4333-8444-555555555555';
  mirror1.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: `${subUuid}:t1`, title: 'read_file', status: 'completed' }, 1);
  await mirror1.finishAll('completed');

  const child1 = [...host1.sessions.values()].find(s => s.id.startsWith('acp-sub-'));
  assert.ok(child1, 'child session created');
  const userMsg = child1.events.find(e => e.type === 'user/message');
  const asstMsg = child1.events.find(e => e.type === 'assistant/message');
  assert.equal(userMsg?.surfaceOp, 'append', 'user/message must include surfaceOp: append');
  assert.equal(asstMsg?.surfaceOp, 'append', 'assistant/message must include surfaceOp: append');
  assert.equal(child1.events.filter(e => e.type === 'step/start').length, 1);
  assert.equal(child1.events.filter(e => e.type === 'step/end').length, 1);

  // 2. If assistant/message still throws after step/start, step/end is guaranteed to close the step.
  const host2 = createFakeHost({ requireSurfaceOp: true, failAssistantMessage: true });
  const mirror2 = new AcpSubagentMirror(host2.ctx, host2.parentAgent, 'req-err');
  mirror2.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: `${subUuid}:t2`, title: 'read_file', status: 'completed' }, 1);
  mirror2.handleToolEvent({ sessionUpdate: 'tool_call', toolCallId: `${subUuid}:t3`, title: 'grep', status: 'completed' }, 2);
  await mirror2.finishAll('completed');

  const child2 = host2.sessions.get(`acp-sub-${subUuid}`);
  let openStep = null;
  for (const ev of child2.events) {
    if (ev.type === 'step/start') {
      assert.equal(openStep, null, 'must never open a new step while a previous step is unclosed');
      openStep = ev.data.step;
    } else if (ev.type === 'step/end') {
      assert.equal(ev.data.step, openStep, 'step/end must match the open step');
      openStep = null;
    } else if (ev.type === 'turn/end') {
      assert.equal(openStep, null, 'no step may remain open when turn/end is written');
    }
  }
});
