import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactRemoteTool,
  extractQuestionItems,
  extractSubagentInvokeInfo,
  extractTodosFromPlan,
  extractTodosFromTool,
  formatQuestionAnswersForPrompt,
  isAskQuestionTool,
  isSubagentInvokeTool,
  MAX_TOOL_CONTENT_ITEMS,
  MAX_TOOL_INPUT_FIELD_CHARS,
  MAX_TOOL_LOCATIONS,
  MAX_TOOL_TEXT_CHARS,
  mergeTool,
  normalizeTodoList,
  parsePrefixedSubagentToolId,
  shouldEmitToolUpdate,
} from '../dist/tool-events.js';

/**
 * Strict validator equivalent to DSH `snapshotJsonValue`
 * (`@deepseek-ai/dsh-util-values`): only lossless JSON survives. It recursively
 * rejects undefined/function/symbol/bigint, non-finite numbers, -0, cyclic
 * references, sparse arrays, extra array properties, arrays/objects with exotic
 * prototypes, and undefined-valued object properties.
 */
function assertLosslessJson(value, path = '$', ancestors = new Set()) {
  if (value === null) return;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return;
  if (type === 'number') {
    assert.ok(Number.isFinite(value), `${path}: non-finite number ${String(value)}`);
    assert.equal(Object.is(value, -0), false, `${path}: negative zero is not lossless JSON`);
    return;
  }
  assert.equal(type, 'object', `${path}: non-JSON type ${type}`);
  assert.equal(ancestors.has(value), false, `${path}: cyclic reference is not lossless JSON`);
  ancestors.add(value);
  if (Array.isArray(value)) {
    assert.equal(Object.getPrototypeOf(value), Array.prototype, `${path}: array has a non-plain prototype`);
    assert.equal(Reflect.ownKeys(value).length, value.length + 1,
      `${path}: array has extra own keys or sparse slots`);
    for (let i = 0; i < value.length; i += 1) {
      assert.ok(Object.prototype.hasOwnProperty.call(value, i), `${path}[${i}]: sparse array hole`);
      assertLosslessJson(value[i], `${path}[${i}]`, ancestors);
    }
  } else {
    const prototype = Object.getPrototypeOf(value);
    assert.ok(prototype === Object.prototype || prototype === null, `${path}: non-plain object prototype`);
    for (const key of Reflect.ownKeys(value)) {
      assert.equal(typeof key, 'string', `${path}: symbol key ${String(key)} is not lossless JSON`);
      assert.ok(Object.prototype.propertyIsEnumerable.call(value, key), `${path}.${String(key)}: non-enumerable property`);
      const child = value[key];
      assert.notEqual(child, undefined, `${path}.${key}: undefined property value`);
      assertLosslessJson(child, `${path}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
}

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
  assertLosslessJson(compacted);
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
  assertLosslessJson(onlyRaw);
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
  assertLosslessJson(manyItems);
  assert.equal(manyItems.content.length, MAX_TOOL_CONTENT_ITEMS);
});

test('compactRemoteTool does not split UTF-16 surrogate pairs when truncating', () => {
  // Construct a string where an emoji pair straddles the MAX_TOOL_TEXT_CHARS boundary.
  const text = `${'a'.repeat(MAX_TOOL_TEXT_CHARS - 1)}😀tail`;
  const compacted = compactRemoteTool({ toolCallId: 'call-emoji', status: 'completed', rawOutput: text });
  assertLosslessJson(compacted);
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
  assertLosslessJson(start);
  assert.equal(shouldEmitToolUpdate(undefined, start), true);

  // Antigravity pattern: in_progress -> pending -> in_progress -> completed -> completed.
  const regressedPending = compactRemoteTool(mergeTool(start, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'pending',
  }));
  assertLosslessJson(regressedPending);
  assert.equal(shouldEmitToolUpdate(start, regressedPending), false);

  const duplicateInProgress = compactRemoteTool(mergeTool(regressedPending, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'in_progress',
  }));
  assertLosslessJson(duplicateInProgress);
  assert.equal(shouldEmitToolUpdate(start, duplicateInProgress), false);

  const completed = compactRemoteTool(mergeTool(duplicateInProgress, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'completed',
    rawOutput: 'On branch main',
  }));
  assertLosslessJson(completed);
  assert.equal(shouldEmitToolUpdate(start, completed), true);

  const duplicateCompleted = compactRemoteTool(mergeTool(completed, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'exec-1',
    status: 'completed',
  }));
  assertLosslessJson(duplicateCompleted);
  assert.equal(shouldEmitToolUpdate(completed, duplicateCompleted), false);

  // Stale non-terminal update after settlement is ignored.
  const staleAfterCompleted = compactRemoteTool({ ...completed, status: 'in_progress' });
  assertLosslessJson(staleAfterCompleted);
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
  assertLosslessJson(compacted);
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
  assertLosslessJson(compacted);
  assert.equal(compacted.content, undefined);
  assert.equal(compacted.rawOutput, 'FULL OUTPUT');
});

test('compactRemoteTool omits an absent oldText for new-file diffs, keeps explicit null, and handles deletions', () => {
  // Exact session-f349c643 production crash shape: a newly created file diff
  // has no `oldText` at all. Writing `oldText: undefined` broke snapshotJsonValue.
  const newFile = compactRemoteTool({
    toolCallId: 'diff-new',
    status: 'completed',
    content: [{ type: 'diff', path: 'docs/design/uiux-v2-prototype/app.js', newText: 'console.log(1)' }],
  });
  assertLosslessJson(newFile);
  assert.equal(Object.hasOwn(newFile.content[0], 'oldText'), false);
  assert.equal(newFile.content[0].newText, 'console.log(1)');
  assert.equal(newFile.content[0].path, 'docs/design/uiux-v2-prototype/app.js');

  // Explicit null oldText must survive as null, not be dropped.
  const explicitNull = compactRemoteTool({
    toolCallId: 'diff-null',
    status: 'completed',
    content: [{ type: 'diff', path: 'a.ts', oldText: null, newText: 'created' }],
  });
  assertLosslessJson(explicitNull);
  assert.equal(Object.hasOwn(explicitNull.content[0], 'oldText'), true);
  assert.equal(explicitNull.content[0].oldText, null);
  assert.equal(explicitNull.content[0].newText, 'created');

  // Deleted file: has oldText, no newText — the newText key must be absent.
  const deleted = compactRemoteTool({
    toolCallId: 'diff-delete',
    status: 'completed',
    content: [{ type: 'diff', path: 'a.ts', oldText: 'goodbye' }],
  });
  assertLosslessJson(deleted);
  assert.equal(Object.hasOwn(deleted.content[0], 'newText'), false);
  assert.equal(deleted.content[0].oldText, 'goodbye');
});

test('compactRemoteTool normalizes malformed values into strict lossless JSON without throwing', () => {
  const circular = { name: 'loop' };
  circular.self = circular;
  const tool = {
    toolCallId: 'call-malformed',
    title: 'Weird tool',
    status: 'completed',
    // location with an undefined optional field
    locations: [{ path: '/a.ts', line: undefined }],
    rawInput: {
      ok: 'value',
      missing: undefined,
      notANumber: NaN,
      infinite: Infinity,
      negInfinity: -Infinity,
      negativeZero: -0,
      big: 1n,
      holey: [, 'x'], // sparse array
      loop: circular, // circular reference
      when: new Date('2026-01-02T03:04:05.000Z'),
      failure: new Error('boom'),
    },
    content: [
      // nested annotations with an undefined value
      { type: 'content', content: { type: 'text', text: 'hello', annotations: { audience: undefined } } },
      // diff with both sides explicitly undefined
      { type: 'diff', path: '/b.ts', oldText: undefined, newText: undefined },
    ],
  };

  const compacted = compactRemoteTool(tool);
  assert.doesNotThrow(() => assertLosslessJson(compacted));

  // Numbers normalized: NaN/Infinity → null, -0 → 0.
  assert.equal(compacted.rawInput.notANumber, null);
  assert.equal(compacted.rawInput.infinite, null);
  assert.equal(compacted.rawInput.negInfinity, null);
  assert.equal(Object.is(compacted.rawInput.negativeZero, 0), true);
  // bigint → string; function/undefined keys dropped entirely.
  assert.equal(compacted.rawInput.big, '1');
  assert.equal(Object.hasOwn(compacted.rawInput, 'missing'), false);
  // Sparse array holes become null; cycles become a marker string.
  assert.deepEqual(compacted.rawInput.holey, [null, 'x']);
  assert.equal(compacted.rawInput.loop.self, '[circular]');
  // Exotic objects are safely extracted, never passed through.
  assert.equal(compacted.rawInput.when, '2026-01-02T03:04:05.000Z');
  assert.equal(compacted.rawInput.failure, 'Error: boom');
  // Undefined optional location fields are dropped.
  assert.equal(Object.hasOwn(compacted.locations[0], 'line'), false);
  // Nested annotations keep an object but never hold an undefined value.
  assert.equal(Object.hasOwn(compacted.content[0].content, 'annotations'), true);
  assert.equal(Object.hasOwn(compacted.content[0].content.annotations, 'audience'), false);
  // A diff with both sides undefined keeps neither key.
  assert.equal(Object.hasOwn(compacted.content[1], 'oldText'), false);
  assert.equal(Object.hasOwn(compacted.content[1], 'newText'), false);
});

test('compactRemoteTool and mergeTool never emit a non-string toolCallId (M1 regression)', () => {
  // toolCallId undefined -> the key must be absent, never written as undefined.
  const undef = compactRemoteTool({
    toolCallId: undefined,
    status: 'completed',
    rawOutput: 'out',
  });
  assertLosslessJson(undef);
  assert.equal(Object.hasOwn(undef, 'toolCallId'), false);

  // A non-string toolCallId (object) must not pass through.
  const objectId = compactRemoteTool({
    toolCallId: { nested: true },
    status: 'completed',
    rawOutput: 'out',
  });
  assertLosslessJson(objectId);
  assert.equal(Object.hasOwn(objectId, 'toolCallId'), false);

  // A finite number is coerced to its string form (still lossless JSON).
  const numericId = compactRemoteTool({ toolCallId: 123, status: 'completed', rawOutput: 'out' });
  assertLosslessJson(numericId);
  assert.equal(numericId.toolCallId, '123');

  // A valid string id round-trips unchanged.
  const stringId = compactRemoteTool({ toolCallId: 'call-keep', status: 'completed' });
  assertLosslessJson(stringId);
  assert.equal(stringId.toolCallId, 'call-keep');

  // mergeTool keeps the previous valid id when the update omits it.
  const previous = mergeTool(undefined, {
    sessionUpdate: 'tool_call',
    toolCallId: 'exec-keep',
    status: 'in_progress',
    rawInput: { CommandLine: 'ls' },
  });
  assert.equal(previous.toolCallId, 'exec-keep');

  const mergedUndefined = mergeTool(previous, {
    sessionUpdate: 'tool_call_update',
    toolCallId: undefined,
    status: 'completed',
  });
  assertLosslessJson(mergedUndefined);
  assert.equal(mergedUndefined.toolCallId, 'exec-keep');
  assert.equal(mergedUndefined.status, 'completed');

  // A non-string update id must not clobber the previous valid id either.
  const mergedObject = mergeTool(previous, {
    sessionUpdate: 'tool_call_update',
    toolCallId: { bad: true },
    status: 'completed',
  });
  assertLosslessJson(mergedObject);
  assert.equal(mergedObject.toolCallId, 'exec-keep');
});

test('compactRemoteTool preserves nested ask_question options (depth >= 3) as lossless JSON', () => {
  const tool = {
    toolCallId: 'ask-1',
    title: 'Run ask_question',
    status: 'pending',
    kind: 'other',
    rawInput: {
      questions: [
        {
          question: '聊天页默认直达对话且左抽屉全宽时，底部 4-Tab 栏该如何显示？',
          is_multi_select: false,
          options: [
            '(Recommended) 在聊天气泡下方隐藏',
            '保留底部 Tab 栏',
            '仅在抽屉展开时显示',
          ],
        },
        {
          id: 'layout',
          question: '选择要启用的模块',
          multiSelect: true,
          options: [
            { label: '任务栏', description: '实时同步 update_steps' },
            { label: '子智能体', description: '镜像调研子智能体会话' },
          ],
        },
      ],
    },
  };

  const compacted = compactRemoteTool(tool);
  assertLosslessJson(compacted);
  assert.deepEqual(compacted.rawInput.questions[0].options, [
    '(Recommended) 在聊天气泡下方隐藏',
    '保留底部 Tab 栏',
    '仅在抽屉展开时显示',
  ]);
  assert.deepEqual(compacted.rawInput.questions[1].options, [
    { label: '任务栏', description: '实时同步 update_steps' },
    { label: '子智能体', description: '镜像调研子智能体会话' },
  ]);
});

test('todo extraction normalizes update_steps, todo_write, and ACP plan updates', () => {
  assert.deepEqual(
    normalizeTodoList([
      { title: 'Read files', status: 'done' },
      { title: 'Edit plugin', status: 'in_progress' },
      { title: 'Skipped step', status: 'skipped' },
      { title: 'Failed step', status: 'failed' },
      { content: 'Run tests', status: 'pending' },
      { content: '   ', status: 'pending' },
    ]),
    [
      { content: 'Read files', status: 'completed' },
      { content: 'Edit plugin', status: 'in_progress' },
      { content: 'Skipped step', status: 'completed' },
      { content: 'Failed step', status: 'pending' },
      { content: 'Run tests', status: 'pending' },
    ],
  );

  const fromUpdateSteps = extractTodosFromTool({
    toolCallId: 'steps-1',
    title: 'Run update_steps',
    rawInput: {
      steps: [
        { title: 'Survey code', status: 'done' },
        { title: 'Write tests', status: 'in_progress' },
      ],
    },
  });
  assertLosslessJson(fromUpdateSteps);
  assert.deepEqual(fromUpdateSteps, [
    { content: 'Survey code', status: 'completed' },
    { content: 'Write tests', status: 'in_progress' },
  ]);

  assert.equal(
    extractTodosFromTool({ toolCallId: 'bash-1', title: 'Run bash', rawInput: { command: 'ls' } }),
    undefined,
  );

  const fromPlan = extractTodosFromPlan({
    sessionUpdate: 'plan',
    entries: [
      { content: 'Plan step 1', status: 'completed', priority: 'high' },
      { content: 'Plan step 2', status: 'in_progress', priority: 'medium' },
    ],
  });
  assertLosslessJson(fromPlan);
  assert.deepEqual(fromPlan, [
    { content: 'Plan step 1', status: 'completed' },
    { content: 'Plan step 2', status: 'in_progress' },
  ]);

  // Explicit empty lists return [] so callers can clear an existing Tasks panel.
  assert.deepEqual(
    extractTodosFromTool({ toolCallId: 'steps-empty', title: 'Run update_steps', rawInput: { steps: [] } }),
    [],
  );
  assert.deepEqual(
    extractTodosFromPlan({ sessionUpdate: 'plan', entries: [] }),
    [],
  );
});

test('ask_question extraction and answer prompt formatting support Antigravity and Grok shapes', () => {
  const tool = {
    toolCallId: 'ask-2',
    title: 'Run ask_question',
    status: 'pending',
    rawInput: {
      questions: [
        {
          question: 'Deploy target?',
          is_multi_select: false,
          options: ['Staging', 'Production'],
        },
        {
          id: 'q-1',
          question: 'Enable checks?',
          header: 'Checks',
          multiSelect: true,
          options: [{ label: 'Lint', description: 'Run eslint' }, { label: 'Tests' }],
        },
      ],
    },
  };
  assert.equal(isAskQuestionTool(tool), true);
  assert.equal(isAskQuestionTool({ toolCallId: 'r-1', title: 'read_file' }), false);

  const items = extractQuestionItems(tool);
  assertLosslessJson(items);
  assert.deepEqual(items, [
    {
      id: 'q-1',
      question: 'Deploy target?',
      options: [{ label: 'Staging' }, { label: 'Production' }],
      multiSelect: false,
    },
    {
      id: 'q-1-2',
      question: 'Enable checks?',
      header: 'Checks',
      options: [{ label: 'Lint', description: 'Run eslint' }, { label: 'Tests' }],
      multiSelect: true,
    },
  ]);

  assert.equal(
    formatQuestionAnswersForPrompt([items[0]], [{ id: 'q-1', selected: ['Staging'] }]),
    'Staging',
  );
  assert.equal(
    formatQuestionAnswersForPrompt(items, [
      { id: 'q-1', selected: ['Staging'] },
      { id: 'q-1-2', selected: ['Lint'], custom: 'Also typecheck' },
    ]),
    '1. Deploy target?\nAnswer: Staging\n\n2. Enable checks?\nAnswer: Lint, Also typecheck',
  );
});

test('subagent helpers parse UUID-prefixed child tool ids and extract invoke_subagent metadata', () => {
  const uuid = 'A1B2C3D4-E5F6-4789-ABCD-0123456789AB';
  assert.deepEqual(parsePrefixedSubagentToolId(`${uuid}:grep_search_1`), {
    subagentId: uuid.toLowerCase(),
    innerToolCallId: 'grep_search_1',
  });
  assert.equal(parsePrefixedSubagentToolId('not-a-uuid:grep_search_1'), null);
  assert.equal(parsePrefixedSubagentToolId('plain-tool-id'), null);

  const invokeTool = {
    toolCallId: 'inv-1',
    title: 'Run invoke_subagent',
    rawInput: {
      Role: '调研子智能体',
      TypeName: 'research',
      Prompt: 'Inspect DSH UI components',
      Model: 'flash',
    },
  };
  assert.equal(isSubagentInvokeTool(invokeTool), true);
  const info = extractSubagentInvokeInfo(invokeTool);
  assertLosslessJson(info);
  assert.deepEqual(info, {
    toolCallId: 'inv-1',
    label: '调研子智能体',
    role: '调研子智能体',
    typeName: 'research',
    prompt: 'Inspect DSH UI components',
    model: 'flash',
  });
  assert.equal(extractSubagentInvokeInfo({ title: 'Run invoke_subagent', rawInput: {} }), undefined);
});
