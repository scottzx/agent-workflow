import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function mount(preset, writable = true, assistantChildren, customFetch, reactHooks = {}, overrides = {}) {
  let client, command;
  const commands = new Map();
  const remoteHandlers = new Map();
  const localHandlers = new Map();
  const documentListeners = new Map();
  const openedResources = [];
  const alerts = [];
  const presets = new Map();
  const slots = new Map();
  const calls = [], blocks = new Map(), cleanups = [];
  const nativeAssistant = { options: { key: 'assistant-step', priority: 0 }, locale: 'conversation',
    inject: () => ({ hooks: { presentation: {} } }), component: () => null,
    ...(assistantChildren ? { children: assistantChildren } : {}) };
  const nativeBash = { options: { key: 'bash' }, component: () => null };
  const entries = key => key === 'conversation.chat.node' ? [nativeAssistant] : [nativeBash];
  const native = { writable, blocked: writable ? undefined : 'active-writer', configOptions: [{ id: 'native-model', category: 'model', type: 'select', currentValue: 'b', options: [{ group: 'family', name: 'Family', options: [{ value: 'b', name: 'Native B' }] }] }] };
  runInNewContext(readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL('../dist/client.js', import.meta.url), 'utf8'), {
    AbortController,
    URL,
    setInterval: () => 0, clearInterval: () => {},
    window: { alert: message => alerts.push(message), __ModuleLoader__: { load: module => { client = module.factory(() => ({ createElement: (type, props, ...children) => ({ type, props, children }), ...reactHooks })); } } },
    document: {
      createElement: () => ({ remove() {} }), head: { append() {} },
      addEventListener: (type, listener) => documentListeners.set(type, listener),
      removeEventListener: (type, listener) => { if (documentListeners.get(type) === listener) documentListeners.delete(type); },
    },
    fetch: async (url, options) => {
      if (url === '/api/1agents-acp/presets') {
        if (overrides.catalogFetch) return overrides.catalogFetch();
        return { ok: true, json: async () => ({ agents: [
          { id: 'antigravity', label: 'Antigravity', type: 'antigravity' },
          { id: 'agy2', label: 'Antigravity · 账号2', type: 'antigravity' },
          { id: 'pi', label: 'Pi', type: 'pi' },
          { id: 'grok-build', label: 'Grok', type: 'grok-build' },
        ] }) };
      }
      calls.push([url, options]); if (customFetch) return customFetch(url, options); return { ok: true, json: async () => native };
    },
  });
  const ctx = {
    uiConversation: { events: { register: () => {} } },
    effect: setup => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); }, on: (name, handler) => localHandlers.set(name, handler),
    conversation: { blocks: { set: (id, block) => blocks.set(id, block) } },
    locale: { register: () => {}, bind: () => key => key === 'toolGroup' ? '已调用 {count} 个工具' : key },
    slots: { entries, inject: (_key, setup) => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); }, register: (options, component) => {
      if (entries(options.name).some(entry => entry.options.key === options.key && (entry.options.priority ?? 0) === (options.priority ?? 0))) throw new Error('duplicate slot priority');
      const key = options.key ?? options.name; slots.set(key, { options, component });
      return () => slots.delete(key);
    } },
    sessions: {
      list: { getSnapshot: () => ({ byId: overrides.sessionList ?? { main: { id: 'main', cwd: '/work', retainedBy: { mainView: 1 } } } }) },
      binding: id => ({ session: { projections: { faceOf: name => ({ subscribe: () => () => {}, getSnapshot: () => name === "modelSelection" ? overrides.modelSelection?.(id) : (presets.get(id) ?? preset) }) } } }), subagentAddress: id => overrides.subagentAddress?.(id),
    },
    sidebarRight: { openResource: overrides.openResource ?? ((...args) => openedResources.push(args)) },
    remote: {
      $on: (name, handler) => remoteHandlers.set(name, handler),
      models: {
        catalog: async () => overrides.modelCatalog ? overrides.modelCatalog() : ({ ok: true, value: { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'dsh-model', name: 'DSH model' }] }] } }),
      },
      session: {
        selectModel: async value => { calls.push(value); return overrides.selectModel ? overrides.selectModel(value) : { ok: true }; },
      },
    },
    commandUi: { register: value => { commands.set(value.name, value); if (value.name === 'acp-model') command = value; } },
  };
  assert.equal(client.inject.includes('remote.models'), false, 'client leaves DSH model catalog to native ui-model-selection');
  assert.equal(client.inject.includes('remote.session'), false, 'client leaves DSH session model selection to native ui-model-selection');
  client.apply(ctx);
  return { command, commands, calls, slots, blocks, native, nativeAssistant, nativeBash, openedResources, alerts, documentListenerCount: () => documentListeners.size,
    emitDocumentClick: (href, options = {}) => {
      let prevented = false;
      documentListeners.get('click')?.({ button: 0, defaultPrevented: false, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
        target: { closest: () => ({ getAttribute: () => href }) }, preventDefault: () => { prevented = true; }, ...options });
      return prevented;
    },
    emitLocal: name => localHandlers.get(name)?.(), emitRemote: (name, ...args) => remoteHandlers.get(name)?.(...args), setPreset: (id, value) => presets.set(id, value), dispose: () => { for (const cleanup of cleanups) cleanup(); } };
}

test('the bundled client bridges Antigravity file URLs to the Sidebar and removes the listener on unload', async () => {
  const f = mount('oneagents-acp-agy2');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.documentListenerCount(), 1);
  assert.equal(f.emitDocumentClick('file:///work/docs/a%20b.md#L12'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.openedResources)), [[
    'dsh-resource://file/session/main/docs/a%20b.md',
    { params: { line: 12 } },
  ]]);
  f.dispose();
  assert.equal(f.documentListenerCount(), 0);
  assert.equal(f.emitDocumentClick('file:///work/docs/a%20b.md'), false);
});

test('the bundled client bridges Pi file URLs the same way as Antigravity', async () => {
  const f = mount('oneagents-acp-pi');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitDocumentClick('file:///work/README.md'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.openedResources)), [[
    'dsh-resource://file/session/main/README.md',
  ]]);
  f.dispose();
});

test('the bundled client leaves Grok file URLs untouched', async () => {
  const f = mount('oneagents-acp-grok-build');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitDocumentClick('file:///work/a.md'), false);
  assert.deepEqual(f.openedResources, []);
  f.dispose();
});

test('a failed catalog refresh clears stale Antigravity authorization', async () => {
  let fail = false;
  const f = mount('oneagents-acp-agy2', true, undefined, undefined, {}, {
    catalogFetch: async () => {
      if (fail) throw new Error('catalog offline');
      return { ok: true, json: async () => ({ agents: [
        { id: 'agy2', label: 'Antigravity · 账号2', type: 'antigravity' },
      ] }) };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitDocumentClick('file:///work/a.md'), true);
  fail = true;
  f.emitLocal('connection/reset');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitDocumentClick('file:///work/a.md'), false);
  assert.equal(f.openedResources.length, 1);
  f.dispose();
});

test('the bundled client shows a visible error when the Sidebar cannot open a file', async () => {
  const f = mount('oneagents-acp-agy2', true, undefined, undefined, {}, {
    openResource: () => { throw new Error('no file tab'); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.emitDocumentClick('file:///work/a.md'), true);
  assert.deepEqual(f.alerts, ['fileOpenError']);
  f.dispose();
});

test('/acp-model in ACP sessions uses native grouped options and forwards the native config id', async () => {
  const { command, commands, calls } = mount('oneagents-acp-codex');
  assert.equal(commands.has('model'), false, 'native /model must remain owned by ui-model-selection');
  const context = { sessionId: 'acp-session' };
  assert.equal(command.available(context), true);
  assert.equal(command.description(), 'description');
  const options = await command.ui.options(context);
  assert.equal(options[0].label, 'Native B');
  assert.equal(options[0].active, true);
  await command.ui.onSelect(options[0], context);
  assert.deepEqual(JSON.parse(calls[1][1].body), { configId: 'native-model', value: 'b' });
});

test('standard sessions leave /model and conversation.input.model to native ui-model-selection', async () => {
  const { command, commands, slots } = mount('standard');
  assert.equal(commands.has('model'), false);
  assert.equal(slots.has('conversation.input.model'), false);
  const context = { sessionId: 'dsh-session' };
  assert.equal(command.available(context), false);
  assert.equal((await command.ui.options(context)).length, 0);
});


test('native writer contention disables only its composer, then clears after restoration and on unload', async () => {
  const f = mount('oneagents-acp-codex', false);
  const context = { sessionId: 'busy-session' };
  await f.command.ui.options(context);
  assert.equal(f.blocks.get(context.sessionId).reason, 'activeWriter');
  assert.equal(f.blocks.has('other-session'), false);
  f.native.writable = true;
  await f.command.ui.options(context);
  assert.equal(f.blocks.get(context.sessionId), undefined);
  f.native.writable = false;
  await f.command.ui.options(context);
  f.dispose();
  assert.equal(f.blocks.get(context.sessionId), undefined);
});

test('the client keeps one assistant row and projects remote tools into it', () => {
  for (const preset of ['standard', 'oneagents-acp-codex']) {
    const f = mount(preset);
    const assistant = f.slots.get('assistant-step');
    assert.ok(assistant !== undefined);
    assert.equal(assistant.options.priority, -1);
    assert.ok(f.slots.has('acp-tool-calls'));
    f.dispose();
  }
});

test('standard selection clears ACP loading before the projection catches up', async () => {
  const f = mount('oneagents-acp-codex');
  const context = { sessionId: 'switching' };
  await f.command.ui.options(context);
  f.emitRemote('agent-preset/selected', context.sessionId, 'standard');
  assert.equal(f.blocks.get(context.sessionId), undefined);
  f.setPreset(context.sessionId, 'standard');
  assert.equal(f.command.available(context), false);
  assert.equal((await f.command.ui.options(context)).length, 0);
  f.dispose();
});

test('an in-flight ACP failure cannot restore a block after switching to standard', async () => {
  let rejectFetch;
  const response = new Promise((resolve, reject) => { rejectFetch = reject; });
  const f = mount('oneagents-acp-codex', true, undefined, () => response);
  const context = { sessionId: 'pending-switch' };
  const loading = f.command.ui.options(context);
  assert.equal(f.blocks.get(context.sessionId).reason, 'loading');
  f.emitRemote('agent-preset/selected', context.sessionId, 'standard');
  const atSelection = f.blocks.get(context.sessionId);
  f.setPreset(context.sessionId, 'standard');
  rejectFetch(new Error('old ACP request failed'));
  assert.equal((await loading).length, 0);
  assert.equal(atSelection, undefined);
  assert.equal(f.blocks.get(context.sessionId), undefined);
  f.dispose();
});

test('preset selection invalidates only the selected session', async () => {
  const f = mount('oneagents-acp-codex', false);
  await f.command.ui.options({ sessionId: 'first' });
  await f.command.ui.options({ sessionId: 'second' });
  assert.equal(f.blocks.get('second').reason, 'activeWriter');
  f.emitRemote('agent-preset/selected', 'first', 'standard');
  assert.equal(f.blocks.get('first'), undefined);
  assert.equal(f.blocks.get('second').reason, 'activeWriter');
  f.dispose();
});

test('a late ACP success cannot restore writer contention in standard mode', async () => {
  let resolveFetch;
  const response = new Promise(resolve => { resolveFetch = resolve; });
  const f = mount('oneagents-acp-codex', false, undefined, () => response);
  const context = { sessionId: 'pending-success' };
  const loading = f.command.ui.options(context);
  const signal = f.calls[0][1].signal;
  f.emitRemote('agent-preset/selected', context.sessionId, 'standard');
  assert.equal(signal.aborted, true);
  f.setPreset(context.sessionId, 'standard');
  resolveFetch({ ok: true, json: async () => f.native });
  assert.equal((await loading).length, 0);
  assert.equal(f.blocks.get(context.sessionId), undefined);
  assert.equal((await f.command.ui.options(context)).length, 0);
  f.dispose();
});

for (const outcome of ['success', 'failure']) test('a late ACP configuration ' + outcome + ' is ignored after switching mode', async () => {
  let settle;
  const response = new Promise((resolve, reject) => { settle = outcome === 'success' ? resolve : reject; });
  const f = mount('oneagents-acp-codex', false, undefined, () => response);
  const context = { sessionId: 'config-' + outcome };
  const updating = f.command.ui.onSelect({ id: JSON.stringify(['native-model', 'b']) }, context);
  assert.equal(f.calls[0][1].method, 'POST');
  f.emitRemote('agent-preset/selected', context.sessionId, 'standard');
  f.setPreset(context.sessionId, 'standard');
  settle(outcome === 'success' ? { ok: true, json: async () => f.native } : new Error('old configuration failed'));
  await updating;
  assert.equal(f.blocks.get(context.sessionId), undefined);
  assert.equal((await f.command.ui.options(context)).length, 0);
  f.dispose();
});

test('a current ACP configuration failure remains visible to the caller', async () => {
  const f = mount('oneagents-acp-codex', true, undefined, async () => { throw new Error('configuration failed'); });
  await assert.rejects(f.command.ui.onSelect({ id: JSON.stringify(['native-model', 'b']) }, { sessionId: 'current-config' }), /configuration failed/);
  f.dispose();
});

function hookRenderer() {
  const values = [], effects = [];
  let index = 0, pending = [];
  const hooks = {
    useState(initial) {
      const key = index++;
      if (!(key in values)) values[key] = initial;
      return [values[key], value => { values[key] = value; }];
    },
    useRef(initial) {
      const key = index++;
      if (!(key in values)) values[key] = { current: initial };
      return values[key];
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useEffect(setup, dependencies) {
      const key = index++;
      const previous = effects[key];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        pending.push(() => {
          previous?.cleanup?.();
          effects[key] = { dependencies, cleanup: setup() };
        });
      }
    },
  };
  return {
    hooks,
    render(component, props) {
      index = 0;
      pending = [];
      const tree = component(props);
      for (const effect of pending) effect();
      return tree;
    },
  };
}

test('configuration busy clears after a same-mode reconnect without showing the old failure', async () => {
  const renderer = hookRenderer();
  let rejectPost;
  const response = new Promise((_resolve, reject) => { rejectPost = reject; });
  const f = mount('oneagents-acp-codex', true, undefined, async (_url, options) =>
    options.method === 'POST' ? response : { ok: true, json: async () => f.native }, renderer.hooks);
  const context = { sessionId: 'reconnect-controls' };
  const component = f.slots.get('conversation.input.right').component;
  const render = () => renderer.render(component, context);
  await f.command.ui.options(context);
  const updating = render().props.onConfigure('native-model', 'b');
  assert.equal(render().props.busy, true);
  f.emitLocal('connection/reset');
  render();
  rejectPost(new Error('old configuration failed'));
  await updating;
  await f.command.ui.options(context);
  const tree = render();
  assert.equal(tree.props.busy, false);
  assert.equal(tree.props.error, '');
  f.dispose();
});

test('a previous mode configuration cannot clear a newer configuration busy state', async () => {
  const renderer = hookRenderer();
  const posts = [];
  const f = mount('oneagents-acp-codex', true, undefined, async (_url, options) => {
    if (options.method === 'POST') return new Promise(resolve => posts.push(resolve));
    return { ok: true, json: async () => f.native };
  }, renderer.hooks);
  const context = { sessionId: 'switch-controls' };
  const component = f.slots.get('conversation.input.right').component;
  const render = () => renderer.render(component, context);
  await f.command.ui.options(context);
  const first = render().props.onConfigure('native-model', 'b');
  f.emitRemote('agent-preset/selected', context.sessionId, 'standard');
  f.setPreset(context.sessionId, 'standard');
  render();
  f.emitRemote('agent-preset/selected', context.sessionId, 'oneagents-acp-codex');
  f.setPreset(context.sessionId, 'oneagents-acp-codex');
  render();
  await f.command.ui.options(context);
  const second = render().props.onConfigure('native-model', 'b');
  posts[0]({ ok: true, json: async () => f.native });
  await first;
  let tree = render();
  assert.equal(tree.props.busy, true);
  assert.equal(tree.props.error, '');
  posts[1]({ ok: true, json: async () => f.native });
  await second;
  tree = render();
  assert.equal(tree.props.busy, false);
  assert.equal(tree.props.error, '');
  f.dispose();
});

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.children) findNodes(node.children, predicate, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.children) return textOf(node.children);
  return "";
}

test("conversation.input.right mounts ACP controls without touching native conversation.input.model", () => {
  const f = mount("standard");
  assert.equal(f.slots.has("conversation.input.model"), false);
  const entry = f.slots.get("conversation.input.right");
  assert.equal(entry.options.id, "oneagents-acp-model");
  assert.equal(entry.options.inject("s1").available, true);
  const hooks = hookRenderer();
  const std = mount("standard", true, undefined, undefined, hooks.hooks);
  const stdEntry = std.slots.get("conversation.input.right");
  assert.equal(hooks.render(stdEntry.component, { ...stdEntry.options.inject("s1"), locked: false }), null);
  std.dispose();
  f.dispose();

  const sub = mount("oneagents-acp-codex", true, undefined, undefined, {}, { subagentAddress: () => ({ id: "sub" }) });
  assert.equal(sub.slots.get("conversation.input.right").options.inject("s2").available, false);
  sub.dispose();
});

test("ACP external Agent session renders official capsule trigger and two-level popover for model, thought_level, and mode", async () => {
  const outer = hookRenderer();
  const inner = hookRenderer();
  let activeHooks = outer.hooks;
  const antigravityCaps = {
    agent: "antigravity",
    writable: true,
    configOptions: [
      {
        id: "model",
        category: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { group: "gemini", name: "Gemini", options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-pro", name: "Gemini Pro" },
          ] },
          { group: "claude", name: "Claude", options: [
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            { value: "gpt-oss-120b", name: "GPT OSS 120B" },
          ] },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        name: "Thought Level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
    modes: {
      currentModeId: "agent",
      availableModes: [
        { id: "agent", name: "Agent" },
        { id: "plan", name: "Plan" },
      ],
    },
  };
  const reactHooks = {
    Fragment: Symbol.for("react.fragment"),
    useState: init => activeHooks.useState(init),
    useRef: init => activeHooks.useRef(init),
    useSyncExternalStore: (sub, snap) => activeHooks.useSyncExternalStore(sub, snap),
    useEffect: (fn, deps) => activeHooks.useEffect(fn, deps),
    useLayoutEffect: (fn, deps) => activeHooks.useEffect(fn, deps),
    useId: () => ":acp1:",
    useMemo: fn => fn(),
  };
  const f = mount("oneagents-acp-antigravity", true, undefined, async (_url, options) => {
    if (options?.method === "POST") {
      const body = JSON.parse(options.body);
      if (body.configId === "thought_level") antigravityCaps.configOptions[1].currentValue = body.value;
      if (body.configId === "$mode") antigravityCaps.modes.currentModeId = body.value;
      if (body.configId === "model") antigravityCaps.configOptions[0].currentValue = body.value;
    }
    return { ok: true, json: async () => structuredClone(antigravityCaps) };
  }, reactHooks);

  const entry = f.slots.get("conversation.input.right");
  const injected = entry.options.inject("acp-1");
  await f.command.ui.options({ sessionId: "acp-1" });

  const renderAcp = () => {
    const outerTree = outer.render(entry.component, { ...injected, locked: false });
    const AcpSelect = outerTree.type;
    const prev = activeHooks;
    activeHooks = inner.hooks;
    try {
      return inner.render(AcpSelect, outerTree.props);
    } finally {
      activeHooks = prev;
    }
  };

  // Trigger capsule displays current model and thought level.
  let tree = renderAcp();
  assert.equal(tree.props["data-oneagents-acp-controls"], "acp");
  const trigger = findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-trigger")[0];
  assert.ok(trigger, "ACP capsule trigger button should render");
  assert.equal(trigger.props["aria-expanded"], false);
  assert.ok(textOf(trigger).includes("Gemini 4 Neon"), "trigger should show current ACP model");
  assert.ok(textOf(trigger).includes("Medium"), "trigger should show current thought level");

  // Open root popover: Model, Thought Level, Mode cells.
  trigger.props.onClick();
  tree = renderAcp();
  const menu = findNodes(tree, n => n.props?.className === "oacp-ms-menu")[0];
  assert.ok(menu, "ACP popover menu should open");
  const cells = findNodes(menu, n => n.type === "button" && n.props?.className === "oacp-ms-cell");
  assert.equal(cells.length, 3, "root pane should list Model, Thought Level, and Mode");
  assert.ok(textOf(cells[0]).includes("Gemini 4 Neon"));
  assert.ok(textOf(cells[1]).includes("Medium"));
  assert.ok(textOf(cells[2]).includes("Agent"));

  // Drill into Model pane (> 4 options shows search box) and select Claude Opus 5.5.
  cells[0].props.onClick();
  tree = renderAcp();
  assert.equal(findNodes(tree, n => n.props?.role === "searchbox").length, 1, "model list with >4 items should show search box");
  const modelOptions = findNodes(tree, n => n.type === "button" && n.props?.role === "menuitemradio");
  assert.equal(modelOptions.length, 5);
  modelOptions[2].props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const lastPost = f.calls.filter(([, opts]) => opts?.method === "POST").at(-1);
  assert.deepEqual(JSON.parse(lastPost[1].body), { configId: "model", value: "claude-opus-5-5" });

  // Reopen root pane, drill into Thought Level, select High.
  tree = renderAcp();
  findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-trigger")[0].props.onClick();
  tree = renderAcp();
  findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-cell")[1].props.onClick();
  tree = renderAcp();
  const effortOptions = findNodes(tree, n => n.type === "button" && n.props?.role === "menuitemradio");
  assert.deepEqual(effortOptions.map(b => textOf(b)), ["Low", "Medium", "High"]);
  effortOptions[2].props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const effortPost = f.calls.filter(([, opts]) => opts?.method === "POST").at(-1);
  assert.deepEqual(JSON.parse(effortPost[1].body), { configId: "thought_level", value: "high" });

  // Reopen root pane, drill into Mode, select Plan.
  tree = renderAcp();
  findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-trigger")[0].props.onClick();
  tree = renderAcp();
  findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-cell")[2].props.onClick();
  tree = renderAcp();
  const modeOptions = findNodes(tree, n => n.type === "button" && n.props?.role === "menuitemradio");
  assert.deepEqual(modeOptions.map(b => textOf(b)), ["Agent", "Plan"]);
  modeOptions[1].props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  const modePost = f.calls.filter(([, opts]) => opts?.method === "POST").at(-1);
  assert.deepEqual(JSON.parse(modePost[1].body), { configId: "$mode", value: "plan" });

  // Trigger reflects updated model and thought level.
  tree = renderAcp();
  const updatedTrigger = findNodes(tree, n => n.type === "button" && n.props?.className === "oacp-ms-trigger")[0];
  assert.ok(textOf(updatedTrigger).includes("Claude Opus 5.5"));
  assert.ok(textOf(updatedTrigger).includes("High"));
  f.dispose();
});

test("unified client mounts A2A Workbench sidebar panel when /workbench/ui/api/session is served and hides it on 404", async () => {
  for (const [status, expected] of [[200, true], [401, true], [404, false]]) {
    let client;
    const slots = new Map();
    const cleanups = [];
    const opened = [];
    const messageListeners = new Set();
    const hooks = hookRenderer();
    runInNewContext(readFileSync(process.env.ACP_CLIENT_BUNDLE ?? new URL("../dist/client.js", import.meta.url), "utf8"), {
      AbortController,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      location: { origin: "http://127.0.0.1:3466" },
      window: {
        __ModuleLoader__: {
          load: mod => {
            client = mod.factory(() => ({
              createElement: (type, props, ...children) => ({ type, props, children }),
              ...hooks.hooks,
            }));
          },
        },
        addEventListener: (_type, fn) => messageListeners.add(fn),
        removeEventListener: (_type, fn) => messageListeners.delete(fn),
      },
      document: { createElement: () => ({ remove() {} }), head: { append() {} } },
      fetch: async () => ({ status, ok: status >= 200 && status < 300, json: async () => ({}) }),
    });
    const ctx = {
      effect: setup => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); return cleanup ?? (() => {}); },
      on: () => {},
      inject: (_deps, fn) => fn(ctx),
      conversation: { blocks: { set: () => {} } },
      locale: { register: () => {}, bind: () => key => key },
      slots: {
        entries: key => key === "conversation.chat.node" ? [{ options: { key: "assistant-step", priority: 0 }, locale: "conversation", inject: () => ({ hooks: { presentation: {} } }), component: () => null }] : [],
        inject: (_key, setup) => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); return cleanup ?? (() => {}); },
        register: (options, component) => {
          const key = options.key ?? options.id ?? options.name;
          slots.set(`${options.name}:${key}`, { options, component });
          return () => slots.delete(`${options.name}:${key}`);
        },
      },
      sessions: { binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => "standard" }) } } }), subagentAddress: () => undefined },
      remote: { $on: () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, session: { selectModel: async () => ({ ok: true }) } },
      commandUi: { register: () => {} },
      uiWorkspace: { openSession: id => opened.push(id) },
    };
    client.apply(ctx);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(slots.has("main:oneagents-a2a-workbench"), expected, `status=${status} main slot`);
    assert.equal(slots.has("sidebar.panellist:oneagents-a2a-workbench"), expected, `status=${status} sidebar slot`);
    if (expected) {
      const panel = hooks.render(slots.get("main:oneagents-a2a-workbench").component, {});
      assert.equal(panel.type, "iframe");
      assert.equal(panel.props.src, "/workbench/ui/");
      const fakeFrameWindow = {};
      panel.props.ref.current = { contentWindow: fakeFrameWindow };
      for (const listener of messageListeners) {
        listener({ origin: "http://127.0.0.1:3466", source: fakeFrameWindow, data: { type: "1agents:open-session", sessionId: "session-42" } });
      }
      assert.deepEqual(opened, ["session-42"]);
    }
    for (const cleanup of cleanups.reverse()) cleanup();
    assert.equal(slots.has("main:oneagents-a2a-workbench"), false);
  }
});

test('the bundled client registers /usage only for Antigravity presets and renders quota windows', async () => {
  const f = mount('oneagents-acp-agy2', true, undefined, async url => {
    if (url === '/api/1agents-acp/usage?id=main') {
      return {
        ok: true,
        json: async () => ({
          supported: true,
          ok: true,
          agent: 'agy2',
          type: 'antigravity',
          plan: 'pro',
          windows: [
            { name: '5-hour', scope: 'gemini', usedPct: 25, remainingPct: 75, resetsAt: '2026-12-13T18:00:00Z' },
          ],
          credits: 500,
        }),
      };
    }
    return { ok: true, json: async () => f.native };
  });
  await new Promise(resolve => setImmediate(resolve));
  const usageCmd = f.commands.get('usage');
  assert.ok(usageCmd, 'usage command registered');
  assert.equal(usageCmd.available({ sessionId: 'main' }), true);
  f.setPreset('other', 'oneagents-acp-grok-build');
  assert.equal(usageCmd.available({ sessionId: 'other' }), false);
  f.setPreset('std', 'standard');
  assert.equal(usageCmd.available({ sessionId: 'std' }), false);

  const rows = await usageCmd.ui.options({ sessionId: 'main' });
  assert.equal(rows.some(r => r.id === 'plan' && r.label.includes('pro')), true);
  assert.equal(rows.some(r => r.id === 'window-0' && r.label === '5-hour (gemini)'), true);
  assert.equal(rows.some(r => r.id === 'credits' && r.detail === '500'), true);
  await usageCmd.ui.onSelect(rows[0], { sessionId: 'main' });
  f.dispose();
});
