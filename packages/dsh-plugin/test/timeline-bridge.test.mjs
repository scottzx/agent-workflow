import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  createTimelineBridge,
  DSH_TIMELINE_TOOL_NAMES,
  dshToolToMcpInputSchema,
  isDshTimelineToolName,
} from '../dist/timeline-bridge.js';
import { PM_TIMELINE_DISABLED_ERROR, ReviewHandBack, TIMELINE_MCP_PATH } from '../dist/review.js';

const ORIGIN = 'http://127.0.0.1:57111';
const SESSION = 'sess-timeline-1';
const SUBAGENT = 'sess-timeline-worker';

function makeTimelineTool(name, calls, overrides = {}) {
  return {
    name,
    description: `Manage ${name}`,
    parameters: {
      action: { type: 'string', required: true, description: 'Operation', enum: ['set', 'patch'] },
      tasks: {
        type: 'array',
        description: 'Task nodes',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', required: true },
            title: { type: 'string', required: true },
            weight: { type: 'number' },
          },
        },
      },
    },
    output: {
      render: (_args, value) => [{ type: 'text', text: `rendered:${JSON.stringify(value)}` }],
    },
    async execute(args, exec) {
      calls.push({ name, args, agentId: exec?.agent?.id, sessionId: exec?.sessionId });
      return { ok: true, tool: name, count: Array.isArray(args.tasks) ? args.tasks.length : 0 };
    },
    ...overrides,
  };
}

function invoke(handler, { method = 'POST', headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = headers;
  req.socket = { remoteAddress };
  const res = {
    statusCode: 0,
    headers: {},
    text: '',
    writeHead(status, incoming) { this.statusCode = status; if (incoming) Object.assign(this.headers, incoming); return this; },
    setHeader(name, value) { this.headers[name] = value; },
    end(chunk) { if (chunk !== undefined) this.text += String(chunk); },
  };
  return Promise.resolve(handler(req, res)).then(() => ({
    status: res.statusCode,
    json: res.text ? JSON.parse(res.text) : undefined,
  }));
}

async function openReview(t) {
  const root = await mkdtemp(join(tmpdir(), 'timeline-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const review = await ReviewHandBack.open(join(root, 'review.secret'));
  const entry = review.mcpServer(SESSION, ORIGIN, {
    transport: 'stdio',
    timeline: { url: new URL(TIMELINE_MCP_PATH, ORIGIN).href },
  });
  const env = Object.fromEntries(entry.env.map(item => [item.name, item.value]));
  return { review, token: env.ONEAGENTS_REVIEW_TOKEN, entry };
}

test('allowlist accepts only the 5 DSH timeline_* tools and never todo_write or bash', () => {
  for (const name of DSH_TIMELINE_TOOL_NAMES) assert.equal(isDshTimelineToolName(name), true);
  assert.equal(isDshTimelineToolName('todo_write'), false);
  assert.equal(isDshTimelineToolName('bash'), false);
  assert.equal(isDshTimelineToolName('todo_update'), false);
  assert.equal(isDshTimelineToolName(null), false);
});

test('dshToolToMcpInputSchema converts DSH defineTool parameters and preserves required + nested items', () => {
  const tool = makeTimelineTool('timeline_tree', []);
  const schema = dshToolToMcpInputSchema(tool);
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['action']);
  assert.deepEqual(schema.properties.action.enum, ['set', 'patch']);
  assert.equal(schema.properties.tasks.type, 'array');
  assert.deepEqual(schema.properties.tasks.items.required, ['id', 'title']);

  // Also honors a tool exposing toJsonSchema() directly.
  const built = dshToolToMcpInputSchema({
    toJsonSchema: () => ({ type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }),
  });
  assert.deepEqual(built, { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] });
});

test('bridge exposes timeline_* only when host enables DSH Timeline, never falls back to todo_write, and respects subagent restrictions', async () => {
  const calls = [];
  const timelineTools = new Map(DSH_TIMELINE_TOOL_NAMES.map(name => [name, makeTimelineTool(name, calls)]));
  const hostRegistry = new Map([
    ...timelineTools,
    ['todo_write', { name: 'todo_write', description: 'Legacy flat todo', parameters: {} }],
    ['bash', { name: 'bash', description: 'Shell', parameters: {} }],
  ]);

  // 1) Host WITHOUT timeline (only legacy todo_write + bash) -> empty list, no fallback!
  const legacyCtx = {
    tools: { get: name => (name === 'todo_write' || name === 'bash' ? hostRegistry.get(name) : undefined) },
    agents: { get: () => undefined },
  };
  const legacyBridge = createTimelineBridge(legacyCtx);
  assert.deepEqual(legacyBridge.listTools(SESSION), []);
  await assert.rejects(() => legacyBridge.callTool(SESSION, 'todo_write', {}), /Unsupported DSH Timeline tool/);
  await assert.rejects(() => legacyBridge.callTool(SESSION, 'timeline_tree', {}), /not enabled or is restricted/);

  // 2) Host WITH timeline enabled: main agent sees 5 timeline_* tools, subagent restricted via agent.ctx.tools sees 0!
  const mainAgent = {
    id: SESSION,
    ctx: { tools: { get: name => hostRegistry.get(name) } },
  };
  const subAgent = {
    id: SUBAGENT,
    ctx: { tools: { get: name => (DSH_TIMELINE_TOOL_NAMES.includes(name) ? undefined : hostRegistry.get(name)) } },
  };
  const ctx = {
    tools: { get: name => hostRegistry.get(name) },
    agents: { get: id => (id === SESSION ? mainAgent : id === SUBAGENT ? subAgent : undefined) },
  };
  const bridge = createTimelineBridge(ctx);

  const mainList = bridge.listTools(SESSION);
  assert.deepEqual(mainList.map(item => item.name), [...DSH_TIMELINE_TOOL_NAMES]);
  assert.ok(mainList[0].description.includes('DSH 本会话时间轴任务树'));

  // Subagent mask is strictly honored — NEVER falls back to root ctx.tools!
  assert.deepEqual(bridge.listTools(SUBAGENT), []);
  await assert.rejects(() => bridge.callTool(SUBAGENT, 'timeline_tree', {}), /not enabled or is restricted/);

  // Non-allowlisted host tools are always rejected.
  await assert.rejects(() => bridge.callTool(SESSION, 'bash', { cmd: 'ls' }), /Unsupported DSH Timeline tool/);

  // Real execution passes owning agent and renders output blocks.
  const out = await bridge.callTool(SESSION, 'timeline_tree', { action: 'set', tasks: [{ id: 't1', title: 'Step 1' }] });
  assert.equal(out, 'rendered:{"ok":true,"tool":"timeline_tree","count":1}');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, SESSION);
  assert.equal(calls[0].sessionId, SESSION);
});

test('bridge prefers scoped registry.execute() pipeline with DSH ToolBatchInput contract and unwraps cause', async () => {
  const executed = [];
  const tool = makeTimelineTool('timeline_tasks', []);
  const ctx = {
    agents: {
      get: id => ({
        id,
        ctx: {
          tools: {
            get: name => (name === 'timeline_tasks' ? tool : undefined),
            async execute(input) {
              executed.push({ calls: input.calls, agentId: input.agent?.id, hasSignal: Boolean(input.signal) });
              return {
                results: [{
                  callId: input.calls[0].id,
                  result: { content: [{ type: 'text', text: 'pipeline:ok' }] },
                }],
              };
            },
          },
        },
      }),
    },
  };
  const bridge = createTimelineBridge(ctx);
  const result = await bridge.callTool(SESSION, 'timeline_tasks', { action: 'patch' });
  assert.equal(result, 'pipeline:ok');
  assert.equal(executed.length, 1);
  assert.equal(executed[0].agentId, SESSION);
  assert.equal(executed[0].hasSignal, true);
  assert.equal(executed[0].calls[0].name, 'timeline_tasks');
  assert.equal(typeof executed[0].calls[0].arguments, 'string');
  assert.deepEqual(JSON.parse(executed[0].calls[0].arguments), { action: 'patch' });

  const failingCtx = {
    agents: {
      get: id => ({
        id,
        ctx: {
          tools: {
            get: name => (name === 'timeline_tasks' ? tool : undefined),
            async execute() {
              throw new Error('Tool batch execution failed', { cause: new TypeError('inner failure detail') });
            },
          },
        },
      }),
    },
  };
  await assert.rejects(
    () => createTimelineBridge(failingCtx).callTool(SESSION, 'timeline_tasks', { action: 'patch' }),
    /Tool batch execution failed: inner failure detail/,
  );
});

test('Streamable HTTP MCP endpoint exposes timeline_* dynamically and routes calls with per-session auth', async t => {
  const { review, token } = await openReview(t);
  const calls = [];
  let enabled = false;
  const ctx = {
    agents: {
      get: id => ({
        id,
        ctx: {
          tools: {
            get: name => (enabled && isDshTimelineToolName(name) ? makeTimelineTool(name, calls) : undefined),
          },
        },
      }),
    },
  };
  const bridge = createTimelineBridge(ctx);
  const handler = review.mcpHttpHandler({
    origin: ORIGIN,
    defaultHost: 'dsh-local',
    hasA2AExecution: () => false,
    listTimelineTools: id => bridge.listTools(id),
    runTimelineTool: (id, tool, args) => bridge.callTool(id, tool, args),
  });
  const headers = { authorization: `Bearer ${token}`, 'x-oneagents-session': SESSION };

  // Disabled -> zero timeline_* tools in tools/list.
  const listOff = await invoke(handler, { headers, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(listOff.status, 200);
  assert.equal(listOff.json.result.tools.some(item => item.name.startsWith('timeline_')), false);

  // Hot-enabled -> all 5 timeline_* tools appear dynamically without restart.
  enabled = true;
  const listOn = await invoke(handler, { headers, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } });
  const names = listOn.json.result.tools.map(item => item.name);
  for (const name of DSH_TIMELINE_TOOL_NAMES) assert.ok(names.includes(name), `missing ${name}`);

  // tools/call routes into DSH host tool with authenticated sessionId.
  const called = await invoke(handler, {
    headers,
    body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'timeline_read', arguments: { action: 'set' } } },
  });
  assert.equal(called.status, 200);
  assert.equal(called.json.result.isError, undefined);
  assert.match(called.json.result.content[0].text, /"tool":"timeline_read"/);
  assert.equal(calls[0].sessionId, SESSION);
});

test('stdio review-mcp fallback discovers and calls bridged timeline_* tools over loopback', async t => {
  const calls = [];
  const ctx = {
    agents: {
      get: id => ({
        id,
        ctx: {
          tools: {
            get: name => (isDshTimelineToolName(name) ? makeTimelineTool(name, calls) : undefined),
          },
        },
      }),
    },
  };
  const bridge = createTimelineBridge(ctx);
  const root = await mkdtemp(join(tmpdir(), 'timeline-stdio-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const review = await ReviewHandBack.open(join(root, 'review.secret'));
  const timelineHandler = review.timelineHandler(bridge);

  const server = createServer((req, res) => {
    if (req.url === TIMELINE_MCP_PATH) return void timelineHandler(req, res);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const spec = review.mcpServer(SESSION, origin, {
    transport: 'stdio',
    timeline: { url: new URL(TIMELINE_MCP_PATH, origin).href },
  });
  const child = spawn(spec.command, spec.args, {
    env: { ...process.env, ...Object.fromEntries(spec.env.map(item => [item.name, item.value])) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());

  const responses = [];
  let buffer = '';
  const waitForId = targetId => new Promise((resolve, reject) => {
    const check = () => {
      const idx = responses.findIndex(msg => msg.id === targetId);
      if (idx >= 0) return resolve(responses.splice(idx, 1)[0]);
    };
    const onData = chunk => {
      buffer += String(chunk);
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
      check();
    };
    child.stdout.on('data', onData);
    child.once('exit', code => reject(new Error(`stdio MCP exited early with ${code}`)));
    check();
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const listed = await waitForId(1);
  for (const name of DSH_TIMELINE_TOOL_NAMES) {
    assert.ok(listed.result.tools.some(item => item.name === name), `stdio missing ${name}`);
  }

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'timeline_pull', arguments: { action: 'set' } },
  })}\n`);
  const called = await waitForId(2);
  assert.equal(called.result.isError, undefined);
  assert.match(called.result.content[0].text, /"tool":"timeline_pull"/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, SESSION);
});

test('PM sessions hide and fail-closed reject timeline_* on both HTTP MCP and stdio loopback', async t => {
  const { review, token } = await openReview(t);
  const calls = [];
  const ctx = {
    agents: {
      get: id => ({
        id,
        ctx: {
          tools: {
            get: name => (DSH_TIMELINE_TOOL_NAMES.includes(name) ? makeTimelineTool(name, calls) : undefined),
          },
        },
      }),
    },
  };
  const bridge = createTimelineBridge(ctx);
  let pmFlag = true;
  const isPm = async () => pmFlag;

  const httpHandler = review.mcpHttpHandler({
    defaultHost: 'dsh-local',
    origin: ORIGIN,
    coordinatorPm: isPm,
    runCoordinator: async () => '{"ok":true}',
    listTimelineTools: id => bridge.listTools(id),
    runTimelineTool: (id, tool, args) => bridge.callTool(id, tool, args),
  });
  const stdioHandler = review.timelineHandler(bridge, { isPm });
  const headers = { authorization: `Bearer ${token}`, 'x-oneagents-session': SESSION, 'content-type': 'application/json' };

  // PM=true: HTTP MCP hides timeline_* (keeps coordinator Layer B tools) and rejects calls without invoking bridge.
  const pmHttpList = await invoke(httpHandler, { headers, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(pmHttpList.status, 200);
  const pmHttpNames = pmHttpList.json.result.tools.map(item => item.name);
  assert.ok(pmHttpNames.includes('todo'));
  assert.ok(pmHttpNames.includes('task'));
  for (const name of DSH_TIMELINE_TOOL_NAMES) assert.equal(pmHttpNames.includes(name), false, `HTTP PM should hide ${name}`);

  const pmHttpCall = await invoke(httpHandler, {
    headers,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'timeline_tasks', arguments: { action: 'set' } } },
  });
  assert.equal(pmHttpCall.status, 200);
  assert.equal(pmHttpCall.json.result.isError, true);
  assert.equal(pmHttpCall.json.result.content[0].text, PM_TIMELINE_DISABLED_ERROR);
  assert.equal(calls.length, 0);

  // PM=true: stdio loopback returns empty list and HTTP 403 on calls without invoking bridge.
  const pmStdioList = await invoke(stdioHandler, { headers, body: { tool: '__timeline_list__', arguments: {} } });
  assert.equal(pmStdioList.status, 200);
  assert.deepEqual(JSON.parse(pmStdioList.json.text), { tools: [] });

  const pmStdioCall = await invoke(stdioHandler, { headers, body: { tool: 'timeline_tasks', arguments: { action: 'set' } } });
  assert.equal(pmStdioCall.status, 403);
  assert.equal(pmStdioCall.json.error, PM_TIMELINE_DISABLED_ERROR);
  assert.equal(calls.length, 0);

  // PM=false: both surfaces continue exposing and executing timeline_*.
  pmFlag = false;
  const normalHttpList = await invoke(httpHandler, { headers, body: { jsonrpc: '2.0', id: 3, method: 'tools/list' } });
  const normalHttpNames = normalHttpList.json.result.tools.map(item => item.name);
  for (const name of DSH_TIMELINE_TOOL_NAMES) assert.ok(normalHttpNames.includes(name), `HTTP non-PM should keep ${name}`);

  const normalStdioList = await invoke(stdioHandler, { headers, body: { tool: '__timeline_list__', arguments: {} } });
  assert.equal(JSON.parse(normalStdioList.json.text).tools.length, DSH_TIMELINE_TOOL_NAMES.length);

  const normalStdioCall = await invoke(stdioHandler, { headers, body: { tool: 'timeline_tasks', arguments: { action: 'set' } } });
  assert.equal(normalStdioCall.status, 200);
  assert.equal(calls.length, 1);
});
