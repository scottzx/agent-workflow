import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeStore } from '@1agents/acp-service/runtime';
import {
  compactSessionRecordForThinIndex,
  createThinSessionStore,
  supportsNativeResume,
} from '../src/thin-session-store.js';

function heavySessionRecord(resumable: boolean) {
  const bigText = 'payload-'.repeat(2_000);
  const messages = [];
  for (let i = 0; i < 12; i++) {
    messages.push({
      User: {
        id: `dsh-req-${i}`,
        content: [{ Text: `Prompt ${i}` }],
      },
    });
    messages.push({
      Agent: {
        content: [
          { Thinking: { text: `Thinking ${i} ${bigText}`, signature: null } },
          {
            ToolUse: {
              id: `call_${i}`,
              name: 'Edit',
              raw_input: JSON.stringify({ Path: '/repo/a.ts', Content: bigText }),
              input: { Path: '/repo/a.ts', Content: bigText },
              is_input_complete: true,
              kind: 'edit',
            },
          },
          { Text: `Final answer ${i}` },
        ],
        tool_results: {
          [`call_${i}`]: {
            tool_use_id: `call_${i}`,
            tool_name: 'Edit',
            is_error: false,
            content: { Text: bigText },
            output: bigText,
          },
        },
      },
    });
  }
  return {
    schema: 'acpx.session.v1',
    acpxRecordId: 'rec-1',
    acpSessionId: 'native-1',
    agentCommand: '/usr/local/bin/agy acp',
    cwd: '/repo',
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUsedAt: '2026-12-01T00:01:00.000Z',
    lastSeq: 12,
    closed: false,
    title: null,
    eventLog: {
      active_path: '/tmp/rec-1.stream.ndjson',
      segment_count: 1,
      max_segment_bytes: 10_485_760,
      max_segments: 1,
    },
    updated_at: '2026-12-01T00:01:00.000Z',
    cumulative_token_usage: {},
    request_token_usage: {},
    agentCapabilities: resumable ? { sessionCapabilities: { resume: {} } } : { loadSession: true },
    acpx: {
      turn_results: {
        'dsh-req-11': {
          status: 'completed',
          prompt_message_id: 'dsh-req-11',
          started_at: '2026-12-01T00:00:10.000Z',
        },
      },
    },
    messages,
  };
}

test('supportsNativeResume detects camelCase and snake_case resume capabilities', () => {
  assert.equal(supportsNativeResume({ agentCapabilities: { sessionCapabilities: { resume: {} } } }), true);
  assert.equal(supportsNativeResume({ agent_capabilities: { session_capabilities: { resume: {} } } }), true);
  assert.equal(supportsNativeResume({ agentCapabilities: { loadSession: true } }), false);
  assert.equal(supportsNativeResume(undefined), false);
});

test('thin compaction strips ToolUse, Thinking, and tool_results on native-resumable sessions without mutating input', () => {
  const source = heavySessionRecord(true);
  const originalBytes = JSON.stringify(source).length;

  const compacted = compactSessionRecordForThinIndex(source, { mode: 'thin' });
  const compactedBytes = JSON.stringify(compacted).length;

  // Massive storage reduction (> 95%) while keeping control-plane fields & turn reconciliation intact.
  assert.ok(compactedBytes < originalBytes * 0.05, `expected >95% reduction, got ${compactedBytes} / ${originalBytes}`);
  assert.equal(compacted.acpxRecordId, 'rec-1');
  assert.equal(compacted.acpSessionId, 'native-1');
  assert.deepEqual(compacted.acpx, source.acpx);
  // Kept only the tail window (20 messages = 10 turns).
  assert.equal(compacted.messages.length, 20);
  // Latest turn prompt & final answer remain intact for reconcileTurnJournal / runtimeTurnContent.
  const lastUser = compacted.messages.at(-2) as { User: { id: string; content: { Text: string }[] } };
  const lastAgent = compacted.messages.at(-1) as { Agent: { content: unknown[]; tool_results: Record<string, unknown> } };
  assert.equal(lastUser.User.id, 'dsh-req-11');
  assert.equal(lastUser.User.content[0].Text, 'Prompt 11');
  assert.deepEqual(lastAgent.Agent.content, [{ Text: 'Final answer 11' }]);
  assert.deepEqual(lastAgent.Agent.tool_results, {});

  // In-memory caller record is never mutated.
  const sourceLastAgent = source.messages.at(-1) as { Agent: { content: unknown[]; tool_results: Record<string, unknown> } };
  assert.equal(sourceLastAgent.Agent.content.length, 3);
  assert.ok(Object.keys(sourceLastAgent.Agent.tool_results).length === 1);
});

test('thin compaction bounds ToolUse.input and clears tool_results on non-resumable fallback sessions', () => {
  const source = heavySessionRecord(false);
  const compacted = compactSessionRecordForThinIndex(source, { mode: 'thin' });
  const lastAgent = compacted.messages.at(-1) as {
    Agent: {
      content: Array<{ Thinking?: { text: string }; ToolUse?: { raw_input: string; input: { Content: string } }; Text?: string }>;
      tool_results: Record<string, unknown>;
    };
  };
  assert.equal(lastAgent.Agent.content.length, 3);
  assert.ok(lastAgent.Agent.content[0].Thinking!.text.length <= 2000);
  assert.ok(lastAgent.Agent.content[1].ToolUse!.raw_input.length <= 2048);
  assert.ok(lastAgent.Agent.content[1].ToolUse!.input.Content.length <= 1024);
  assert.equal(lastAgent.Agent.content[2].Text, 'Final answer 11');
  assert.deepEqual(lastAgent.Agent.tool_results, {});
});

test('createThinSessionStore compacts on save and rebind, passes load through, and honors mode=full', async () => {
  const saved: unknown[] = [];
  const rebound: Array<[string, unknown]> = [];
  const inner = {
    async load(id: string) { return { acpxRecordId: id }; },
    async save(record: Record<string, unknown>) { saved.push(record); },
    async rebind(sourceId: string, record: Record<string, unknown>) { rebound.push([sourceId, record]); },
  };

  const thinStore = createThinSessionStore(inner, { mode: 'thin' });
  const source = heavySessionRecord(true);
  await thinStore.save(source);
  await thinStore.rebind!('old-id', source);
  assert.deepEqual(await thinStore.load('rec-1'), { acpxRecordId: 'rec-1' });
  assert.equal(saved.length, 1);
  assert.equal(rebound.length, 1);
  assert.equal((saved[0] as { messages: unknown[] }).messages.length, 20);
  assert.equal((rebound[0][1] as { messages: unknown[] }).messages.length, 20);

  const fullStore = createThinSessionStore(inner, { mode: 'full' });
  await fullStore.save(source);
  assert.equal(saved[1], source);
});

test('compactSessionRecordForThinIndex is idempotent and honors ACP_SESSION_STORE_MODE=full env var', async () => {
  const source = heavySessionRecord(true);
  const once = compactSessionRecordForThinIndex(source, { mode: 'thin' });
  const twice = compactSessionRecordForThinIndex(once, { mode: 'thin' });
  assert.deepEqual(twice, once);

  const prev = process.env.ACP_SESSION_STORE_MODE;
  process.env.ACP_SESSION_STORE_MODE = 'full';
  try {
    const saved: unknown[] = [];
    const envStore = createThinSessionStore({
      async load() { return undefined; },
      async save(record: Record<string, unknown>) { saved.push(record); },
    });
    await envStore.save(source);
    assert.equal(saved[0], source);
  } finally {
    if (prev === undefined) delete process.env.ACP_SESSION_STORE_MODE;
    else process.env.ACP_SESSION_STORE_MODE = prev;
  }
});

test('thin session records round-trip through real FileSessionStore serialize/parse without returning undefined', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'thin-session-store-'));
  try {
    const runtimeStore = createRuntimeStore({ stateDir });
    const thinStore = createThinSessionStore(runtimeStore, { mode: 'thin' });
    const source = heavySessionRecord(true);

    await thinStore.save(source as never);
    const loaded = await thinStore.load('rec-1');

    assert.ok(loaded, 'FileSessionStore.load must parse thin compacted record instead of returning undefined');
    assert.equal(loaded.acpxRecordId, 'rec-1');
    assert.equal(loaded.acpSessionId, 'native-1');
    assert.equal(loaded.messages.length, 20);
    assert.deepEqual(loaded.acpx, source.acpx);
    const lastAgent = loaded.messages.at(-1) as { Agent: { content: unknown[]; tool_results: Record<string, unknown> } };
    assert.deepEqual(lastAgent.Agent.content, [{ Text: 'Final answer 11' }]);
    assert.deepEqual(lastAgent.Agent.tool_results, {});
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
