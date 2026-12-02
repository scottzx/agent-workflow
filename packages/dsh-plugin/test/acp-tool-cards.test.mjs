import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/** Mount the built client bundle with the host services the ACP rows use. */
function mount({ extraToolViews = [] } = {}) {
  let client;
  const slots = new Map();
  const registered = [];
  const nativeBash = { options: { key: 'bash' }, component: () => null };
  const nativeEdit = {
    options: { key: 'edit' },
    // Mirrors DSH FileMutationRow -> contentKilobytes(block) calling args.has/complete/stringLength.
    component: ({ block }) => {
      const fields = ['content', 'old_string', 'new_string'];
      const open = fields.find(key => block.args.has(key) && !block.args.complete(key));
      const completed = fields.reduce((total, key) => (key !== open && block.args.complete(key)
        ? total + (block.args.stringLength(key, { step: 1024 }) ?? 0)
        : total), 0);
      return { kind: 'file-mutation', hasAny: fields.some(key => block.args.has(key)), completed };
    },
  };
  const nativeAssistant = {
    options: { key: 'assistant-step', priority: 0 },
    locale: 'conversation',
    component: () => null,
    inject: () => ({ hooks: { presentation: {} }, resolveFilePath: path => path }),
  };
  const entries = key => {
    if (key === 'conversation.chat.node') return [nativeAssistant];
    if (key === 'tool.call.toolview') return [nativeBash, nativeEdit, ...extraToolViews];
    return [];
  };
  class MockComponent {
    constructor(props) { this.props = props; }
  }
  runInNewContext(readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8'), {
    AbortController,
    setInterval: () => 0,
    clearInterval: () => {},
    window: {
      __ModuleLoader__: {
        load: module => {
          client = module.factory(() => ({
            Component: MockComponent,
            createElement: (type, props, ...children) => ({ type, props, children }),
            Fragment: 'fragment',
            useEffect: () => {},
            useRef: () => ({ current: null }),
            useState: value => [value, () => {}],
            useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
          }));
        },
      },
    },
    document: { createElement: () => ({ remove() {} }), head: { append() {} } },
    fetch: async () => ({ ok: true, json: async () => ({ writable: true, commands: [], configOptions: [] }) }),
  });
  const ctx = {
    uiConversation: { events: { register: definition => registered.push(definition) } },
    effect: setup => { const cleanup = setup(); if (cleanup) cleanup(); },
    on: () => {},
    conversation: { blocks: { set: () => {} } },
    locale: { register: () => {}, bind: namespace => key => `${namespace}:${key}` },
    slots: {
      entries,
      inject: (_key, setup) => { setup(); },
      register: (options, component) => {
        slots.set(options.key ?? options.name, { options, component });
        return () => slots.delete(options.key ?? options.name);
      },
    },
    sessions: { binding: () => undefined, subagentAddress: () => undefined },
    remote: { $on: () => {}, $host: { home: '/home/scott' }, session: {} },
    commandUi: { register: () => {} },
  };
  client.apply(ctx);
  return { slots, registered };
}

const observation = (index, tool) => ({
  index,
  data: { turn: 1, step: 1, requestId: 'dsh-request', sequence: index + 1, tool },
  seq: index + 2,
  time: 1000 + index,
  updatedAt: 1000 + index,
});
const bashTool = { toolCallId: 'exec-1', name: 'Bash', title: 'git status', status: 'completed', kind: 'execute', rawInput: { CommandLine: 'git status' } };

function assistantProps(overrides = {}) {
  return {
    node: {
      kind: 'assistant-step',
      data: {
        turn: 1,
        step: 1,
        status: 'settled',
        blocks: [
          { kind: 'reasoning', text: 'Checking the repository.' },
          { kind: 'text', text: '' },
          { kind: 'text', text: 'Done.' },
        ],
        finalNode: { messageId: 'answer' },
      },
    },
    sessionId: 'session-1',
    useTurnData: () => ({ steps: [{ step: '1', visible: true, tools: [observation(1, bashTool)] }] }),
    renderFactorySlot: (name, owner) => ({ type: 'factory', props: { name, owner } }),
    useDisclosure: () => ({ expanded: false, toggle: () => {} }),
    openFile: () => {},
    loadImage: () => {},
    ...overrides,
  };
}

test('the client registers the remote Tool projection and replaces the Assistant row', () => {
  const { slots, registered } = mount();
  assert.equal(registered.length, 1);
  assert.equal(registered[0].kind, 'oneagents-acp-tools');
  assert.equal(registered[0].target, 'chat');
  const row = slots.get('assistant-step');
  assert.ok(row !== undefined);
  // A smaller priority wins the cell, so the plugin's row replaces the host's.
  assert.equal(row.options.priority, -1);
  const cards = slots.get('acp-tool-calls');
  assert.ok(cards !== undefined);
  assert.equal(cards.options.locale, row.options.locale);
  assert.equal(cards.options.inject, row.options.inject);
});

test('a remote call is drawn after the thinking it followed, inside the same row', () => {
  const { slots } = mount();
  const row = slots.get('assistant-step').component;
  const element = row(assistantProps({ groupPart: 'reasoning' }));
  const rendered = element.type(element.props);
  const segments = rendered.children[0];
  assert.equal(segments.length, 2);
  const [thinking, boundary] = segments.map(segment => segment.children[0]);
  // The host's own row drew the thinking.
  assert.equal(thinking.props.node.data.blocks.length, 1);
  assert.equal(thinking.props.node.data.blocks[0].kind, 'reasoning');
  // The host's Bash row is wrapped by ToolCardBoundary so failures never abdicate assistant-step.
  const card = boundary.children[0];
  assert.equal(card.props.toolName, 'bash');
  assert.equal(card.props.callId, 'dsh-request:exec-1');
  assert.equal(card.props.phase, 'result');
  assert.equal(card.props.block.call.argsRaw, '{"command":"git status"}');
  assert.equal(card.props.home, '/home/scott');
  assert.equal(typeof card.props.t, 'function');
  assert.equal(card.props.t('row'), 'conversation:row');
});

test('an edit remote call satisfies DSH FileMutationRow args.has without crashing', () => {
  const { slots } = mount();
  const row = slots.get('assistant-step').component;
  const editTool = {
    toolCallId: 'edit-1',
    name: 'Edit',
    title: 'File src/app.ts',
    status: 'completed',
    kind: 'edit',
    rawInput: { Path: '/repo/src/app.ts', Target: 'old', Replacement: 'newer' },
  };
  const element = row(assistantProps({
    groupPart: 'reasoning',
    useTurnData: () => ({ steps: [{ step: '1', visible: true, tools: [observation(1, editTool)] }] }),
  }));
  const rendered = element.type(element.props);
  const boundary = rendered.children[0][1].children[0];
  const card = boundary.children[0];
  assert.equal(card.props.toolName, 'edit');
  const result = card.type(card.props);
  assert.deepEqual(result, { kind: 'file-mutation', hasAny: true, completed: 8 });
});

test('a throwing host Tool view degrades to GenericToolRow inside ToolCardBoundary', () => {
  const broken = {
    options: { key: 'read' },
    component: () => { throw new Error('host view mismatch'); },
  };
  const { slots } = mount({ extraToolViews: [broken] });
  const row = slots.get('assistant-step').component;
  const readTool = {
    toolCallId: 'read-1',
    name: 'Read',
    title: 'File README.md',
    status: 'completed',
    kind: 'read',
    rawInput: { Path: '/repo/README.md' },
  };
  const element = row(assistantProps({
    groupPart: 'reasoning',
    useTurnData: () => ({ steps: [{ step: '1', visible: true, tools: [observation(1, readTool)] }] }),
  }));
  const rendered = element.type(element.props);
  const boundaryEl = rendered.children[0][1].children[0];
  const Boundary = boundaryEl.type;
  assert.equal(Boundary.getDerivedStateFromError(new Error('boom')).failed, true);
  const instance = new Boundary({ ...boundaryEl.props, children: boundaryEl.children[0] });
  assert.equal(instance.render(), boundaryEl.children[0]);
  instance.state = Boundary.getDerivedStateFromError(new Error('boom'));
  const fallbackEl = instance.render();
  const fallback = fallbackEl.type(fallbackEl.props);
  assert.equal(fallback.props['data-oneagents-acp-tool'], '');
  assert.equal(fallback.children[0].children[0], 'read');
});

test('the reply row keeps the answer and leaves the call with the thinking it followed', () => {
  const { slots } = mount();
  const row = slots.get('assistant-step').component;
  const element = row(assistantProps({ groupPart: 'response' }));
  const rendered = element.type(element.props);
  const segments = rendered.children[0];
  assert.equal(segments.length, 1);
  const [answer] = segments.map(segment => segment.children[0]);
  assert.equal(answer.props.node.data.blocks.length, 1);
  assert.equal(answer.props.node.data.blocks[0].kind, 'text');
  assert.equal(answer.props.node.data.blocks[0].text, 'Done.');
});

test('a step with no remote calls strips blank text placeholders while leaving clean host rows untouched', () => {
  const { slots } = mount();
  const row = slots.get('assistant-step').component;
  // Trailing empty text block (such as acpResult) is stripped so DSH does not render a 16px blank gap.
  const withBlank = assistantProps({ groupPart: 'response', useTurnData: () => undefined });
  const strippedEl = row(withBlank);
  const stripped = strippedEl.type(strippedEl.props);
  assert.equal(typeof stripped.type, 'function');
  assert.equal(stripped.props.node.data.blocks.length, 2);
  assert.equal(stripped.props.node.data.blocks.every(block => block.kind !== 'text' || block.text.trim() !== ''), true);

  // An ordinary host step without blank text blocks passes the original node object through untouched.
  const cleanNode = {
    kind: 'assistant-step',
    data: { turn: 1, step: 1, status: 'settled', blocks: [{ kind: 'text', text: 'Normal reply.' }], finalNode: { messageId: 'm1' } },
  };
  const cleanEl = row(assistantProps({ node: cleanNode, groupPart: 'response', useTurnData: () => undefined }));
  const clean = cleanEl.type(cleanEl.props);
  assert.equal(clean.props.node, cleanNode);

  // While streaming before the first token arrives, a lone empty text block is preserved.
  const runningNode = {
    kind: 'assistant-step',
    data: { turn: 1, step: 1, status: 'running', blocks: [{ kind: 'text', text: '' }] },
  };
  const runningEl = row(assistantProps({ node: runningNode, groupPart: 'response', useTurnData: () => undefined }));
  const running = runningEl.type(runningEl.props);
  assert.equal(running.props.node, runningNode);
});

test('a remote call no host view claims falls back to the plugin row', () => {
  const { slots } = mount();
  const row = slots.get('assistant-step').component;
  const tool = { toolCallId: 'del-1', name: 'Delete', title: 'Delete a.md', status: 'completed', kind: 'delete' };
  const element = row(assistantProps({
    groupPart: 'reasoning',
    useTurnData: () => ({ steps: [{ step: '1', visible: true, tools: [observation(1, tool)] }] }),
  }));
  const rendered = element.type(element.props);
  const card = rendered.children[0][1].children[0];
  const fallback = card.type(card.props);
  assert.equal(fallback.props['data-oneagents-acp-tool'], '');
  assert.equal(fallback.children[0].children[0], 'Delete a.md');
});

test('update_steps mounts native DSH TodoRow with todo history while unmapped MCP tools route to DetailsRow', () => {
  const hostTodo = {
    options: { key: 'todo_write' },
    component: ({ toolName, block, useTodoHistory, useSession }) => ({
      kind: 'host-todo',
      toolName,
      args: JSON.parse(block.call.argsRaw),
      previous: useTodoHistory(map => map?.get(block.callId)),
      hasMore: useSession(s => s.hasMore),
    }),
  };
  const hostDetails = {
    options: { key: 'workflow' },
    component: ({ toolName, block }) => ({ kind: 'host-details', toolName, description: block.args.text('description') }),
  };
  const { slots } = mount({ extraToolViews: [hostTodo, hostDetails] });
  const row = slots.get('assistant-step').component;
  const firstSteps = {
    toolCallId: 'steps-1',
    name: 'Tool',
    title: 'Run update_steps',
    status: 'completed',
    kind: 'other',
    rawInput: {
      steps: [
        { status: 'in_progress', title: 'Survey code and pr-delivery rules' },
        { status: 'pending', title: 'Merge green PRs and report' },
      ],
    },
  };
  const secondSteps = {
    toolCallId: 'steps-2',
    name: 'Tool',
    title: 'Run update_steps',
    status: 'completed',
    kind: 'other',
    rawInput: {
      steps: [
        { status: 'done', title: 'Survey code and pr-delivery rules' },
        { status: 'in_progress', title: 'Merge green PRs and report' },
      ],
    },
  };
  const mcpTool = {
    toolCallId: 'mcp-1',
    name: 'Tool',
    title: 'Run mcp_oneagents-review_role_rules_get',
    status: 'completed',
    kind: 'other',
    rawInput: { phase: 'implement', roleId: 'pr-delivery', toolSummary: 'Load current pr-delivery role rules' },
  };
  const element = row(assistantProps({
    groupPart: 'reasoning',
    useTurnData: () => ({
      steps: [{ step: '1', visible: true, tools: [observation(1, firstSteps), observation(2, secondSteps), observation(3, mcpTool)] }],
    }),
  }));
  const rendered = element.type(element.props);
  const firstCard = rendered.children[0][1].children[0].children[0];
  const secondCard = rendered.children[0][2].children[0].children[0];
  const thirdCard = rendered.children[0][3].children[0].children[0];
  const firstRendered = firstCard.type(firstCard.props);
  assert.equal(firstRendered.kind, 'host-todo');
  assert.equal(firstRendered.toolName, 'todo_write');
  assert.deepEqual(firstRendered.args, {
    todos: [
      { content: 'Survey code and pr-delivery rules', status: 'in_progress' },
      { content: 'Merge green PRs and report', status: 'pending' },
    ],
  });
  assert.equal(firstRendered.previous.todos, undefined);
  assert.equal(firstRendered.hasMore, false);

  const secondRendered = secondCard.type(secondCard.props);
  assert.equal(secondRendered.kind, 'host-todo');
  assert.equal(secondRendered.toolName, 'todo_write');
  assert.deepEqual(secondRendered.args, {
    todos: [
      { content: 'Survey code and pr-delivery rules', status: 'completed' },
      { content: 'Merge green PRs and report', status: 'in_progress' },
    ],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(secondRendered.previous)), {
    todos: [
      { content: 'Survey code and pr-delivery rules', status: 'in_progress' },
      { content: 'Merge green PRs and report', status: 'pending' },
    ],
  });
  assert.equal(secondRendered.hasMore, false);
  assert.deepEqual(thirdCard.type(thirdCard.props), {
    kind: 'host-details',
    toolName: 'mcp_oneagents-review_role_rules_get',
    description: 'Load current pr-delivery role rules',
  });
});

test('ask_question mounts native DSH AskQuestionRow with normalized questions and answer payload', () => {
  const hostAsk = {
    options: { key: 'ask_user_question' },
    component: ({ toolName, block }) => ({
      kind: 'host-ask',
      toolName,
      args: JSON.parse(block.call.argsRaw),
      content: JSON.parse(JSON.stringify(block.content)),
      isError: block.isError,
      errorCode: block.error?.code,
    }),
  };
  const { slots } = mount({ extraToolViews: [hostAsk] });
  const row = slots.get('assistant-step').component;
  const answerText = JSON.stringify({ answers: [{ id: 'q-1', selected: ['隐藏'] }] });
  const askTool = {
    toolCallId: 'ask-1',
    name: 'Tool',
    title: 'Run ask_question',
    status: 'completed',
    kind: 'other',
    rawInput: {
      questions: [
        {
          question: '底部 4-Tab 栏该如何显示？',
          is_multi_select: false,
          options: ['隐藏', '保留'],
        },
      ],
    },
    content: [{ type: 'content', content: { type: 'text', text: answerText } }],
  };
  const element = row(assistantProps({
    groupPart: 'reasoning',
    useTurnData: () => ({
      steps: [{ step: '1', visible: true, tools: [observation(1, askTool)] }],
    }),
  }));
  const rendered = element.type(element.props);
  const card = rendered.children[0][1].children[0].children[0];
  assert.deepEqual(card.type(card.props), {
    kind: 'host-ask',
    toolName: 'ask_user_question',
    args: {
      questions: [
        {
          id: 'q-1',
          question: '底部 4-Tab 栏该如何显示？',
          options: [{ label: '隐藏' }, { label: '保留' }],
        },
      ],
    },
    content: [{ type: 'text', text: answerText }],
    isError: false,
    errorCode: undefined,
  });
});
