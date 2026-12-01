import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactRemoteTool,
  MAX_TOOL_CONTENT_ITEMS,
  MAX_TOOL_INPUT_FIELD_CHARS,
  MAX_TOOL_LOCATIONS,
  MAX_TOOL_TEXT_CHARS,
  mergeTool,
  shouldEmitToolUpdate,
} from '../dist/tool-events.js';

test('compactRemoteTool bounds huge content and diff payloads and drops redundant rawOutput', () => {
  const huge = 'x'.repeat(20_000);
  const tool = {
    toolCallId: 'call-1',
    title: 'Edit huge file',
    name: 'Edit',
    kind: 'edit',
    status: 'completed',
    rawInput: {
      Path: '/repo/src/deep/path/file.ts',
      toolSummary: 'Update file',
      Content: huge,
      Replacement: huge,
    },
    content: [
      { type: 'content', content: { type: 'text', text: huge } },
      { type: 'diff', path: 'file.ts', oldText: huge, newText: huge },
    ],
    rawOutput: huge,
    locations: Array.from({ length: 30 }, (_, i) => ({ path: `/repo/f${i}.ts` })),
  };

  const compacted = compactRemoteTool(tool);
  // Routing & display metadata stays intact.
  assert.equal(compacted.rawInput.Path, '/repo/src/deep/path/file.ts');
  assert.equal(compacted.rawInput.toolSummary, 'Update file');
  // Oversized input fields are bounded with an explicit truncation marker.
  assert.ok(compacted.rawInput.Content.length < MAX_TOOL_INPUT_FIELD_CHARS + 64);
  assert.match(compacted.rawInput.Content, /\[truncated, \d+ chars omitted\]$/);
  assert.ok(compacted.rawInput.Replacement.length < MAX_TOOL_INPUT_FIELD_CHARS + 64);
  // Content text & diff are bounded.
  assert.ok(compacted.content[0].content.text.length < MAX_TOOL_TEXT_CHARS + 64);
  assert.match(compacted.content[0].content.text, /\[truncated, \d+ chars omitted\]$/);
  assert.ok(compacted.content[1].oldText.length < MAX_TOOL_TEXT_CHARS + 64);
  assert.ok(compacted.content[1].newText.length < MAX_TOOL_TEXT_CHARS + 64);
  // Redundant rawOutput is omitted when content already carries display output.
  assert.equal(compacted.rawOutput, undefined);
  // Locations are bounded.
  assert.equal(compacted.locations.length, MAX_TOOL_LOCATIONS);
  // Original tool object is not mutated.
  assert.equal(tool.rawOutput.length, 20_000);
  assert.equal(tool.rawInput.Content.length, 20_000);
});

test('compactRemoteTool retains bounded rawOutput when content is absent and caps content items', () => {
  const onlyRaw = compactRemoteTool({
    toolCallId: 'call-2',
    status: 'completed',
    rawOutput: 'y'.repeat(10_000),
  });
  assert.ok(typeof onlyRaw.rawOutput === 'string');
  assert.ok(onlyRaw.rawOutput.length < MAX_TOOL_TEXT_CHARS + 64);
  assert.match(onlyRaw.rawOutput, /\[truncated, \d+ chars omitted\]$/);

  const manyItems = compactRemoteTool({
    toolCallId: 'call-3',
    status: 'completed',
    content: Array.from({ length: 20 }, (_, i) => ({
      type: 'content',
      content: { type: 'text', text: `line-${i}` },
    })),
  });
  assert.equal(manyItems.content.length, MAX_TOOL_CONTENT_ITEMS);
});

test('compactRemoteTool does not split UTF-16 surrogate pairs when truncating', () => {
  // Construct a string where an emoji pair straddles the MAX_TOOL_TEXT_CHARS boundary.
  const text = `${'a'.repeat(MAX_TOOL_TEXT_CHARS - 1)}😀tail`;
  const compacted = compactRemoteTool({ toolCallId: 'call-emoji', status: 'completed', rawOutput: text });
  const prefix = compacted.rawOutput.split('\n…')[0];
  const lastCodeUnit = prefix.charCodeAt(prefix.length - 1);
  assert.equal(lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff, false);
});

test('shouldEmitToolUpdate deduplicates identical snapshots and suppresses regressive pending churn', () => {
  const start = compactRemoteTool(mergeTool(undefined, {
    sessionUpdate: 'tool_call',
    toolCallId: 'exec-1',
    title: 'git status',
    kind: 'execute',
    status: 'in_progress',
    rawInput: { CommandLine: 'git status' },
  }));
  assert.equal(shouldEmitToolUpdate(undefined, start), true);

  // Antigravity pattern: in_progress -> pending -> in_progress -> completed -> completed.
  const regressedPending = compactRemoteTool(mergeTool(start, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'pending',
  }));
  assert.equal(shouldEmitToolUpdate(start, regressedPending), false);

  const duplicateInProgress = compactRemoteTool(mergeTool(regressedPending, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'in_progress',
  }));
  assert.equal(shouldEmitToolUpdate(start, duplicateInProgress), false);

  const completed = compactRemoteTool(mergeTool(duplicateInProgress, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'completed',
    rawOutput: 'On branch main',
  }));
  assert.equal(shouldEmitToolUpdate(start, completed), true);

  const duplicateCompleted = compactRemoteTool(mergeTool(completed, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'completed',
  }));
  assert.equal(shouldEmitToolUpdate(completed, duplicateCompleted), false);

  // Stale non-terminal update after settlement is ignored.
  const staleAfterCompleted = compactRemoteTool({ ...completed, status: 'in_progress' });
  assert.equal(shouldEmitToolUpdate(completed, staleAfterCompleted), false);
});

test('compactRemoteTool strictly bounds non-text content payloads (image, audio, resource blob, terminal)', () => {
  const mega = 'A'.repeat(3_000_000);
  const tool = {
    toolCallId: 'call-binary',
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'image', mimeType: 'image/png', data: mega } },
      { type: 'content', content: { type: 'audio', mimeType: 'audio/wav', data: mega } },
      { type: 'content', content: { type: 'resource', resource: { uri: 'file:///a.bin', blob: mega, text: mega } } },
      { type: 'terminal', terminalId: 'term-1', output: mega },
    ],
  };

  const compacted = compactRemoteTool(tool);
  const serializedBytes = JSON.stringify(compacted).length;
  assert.ok(serializedBytes < 16_384, `expected bounded payload < 16 KiB, got ${serializedBytes}`);
  assert.equal(compacted.content[0].content.data, '[omitted, 3000000 chars]');
  assert.equal(compacted.content[1].content.data, '[omitted, 3000000 chars]');
  assert.equal(compacted.content[2].content.resource.blob, '[omitted, 3000000 chars]');
  assert.ok(compacted.content[2].content.resource.text.length < MAX_TOOL_TEXT_CHARS + 64);
  assert.ok(compacted.content[3].output.length < MAX_TOOL_TEXT_CHARS + 64);
  // Original tool object is never mutated.
  assert.equal(tool.content[0].content.data.length, 3_000_000);
});

test('compactRemoteTool preserves rawOutput when content only carries empty text blocks', () => {
  const compacted = compactRemoteTool({
    toolCallId: 'call-empty-text',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '   ' } }],
    rawOutput: 'FULL OUTPUT',
  });
  assert.equal(compacted.content, undefined);
  assert.equal(compacted.rawOutput, 'FULL OUTPUT');
});
