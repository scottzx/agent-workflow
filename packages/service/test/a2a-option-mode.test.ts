import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { testCapacity } from './capacity-fixture.js';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import type { A2ABackend, A2AOptionCatalog, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

class OptionModeBackend implements A2ABackend {
  readonly prepares: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string }> = [];

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(structuredClone(input));
    const sessionId = input.sessionId ?? `sess-${this.prepares.length}`;
    if (input.awaitOptions) {
      const optionCatalog: A2AOptionCatalog = input.agentPreset?.startsWith('oneagents-acp-')
        ? {
            kind: 'acp',
            preset: input.agentPreset,
            agent: input.agentPreset.slice('oneagents-acp-'.length),
            current: {
              modeId: 'default',
              options: [
                { id: 'model', value: 'gemini-4-hydrogen' },
                { id: 'thought_level', value: 'medium' },
              ],
            },
            modes: [{ id: 'default', name: 'Default' }],
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'gemini-4-hydrogen',
                options: [
                  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                ],
              },
              {
                id: 'thought_level',
                name: 'Thinking Level',
                currentValue: 'medium',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          }
        : {
            kind: 'standard',
            preset: input.agentPreset ?? 'standard',
            default: { provider: 'magpie', model: 'group/daily-choice' },
            groups: [
              {
                id: 'magpie',
                name: 'Magpie',
                models: [
                  { id: 'group/daily-choice', name: 'Daily Choice', routingGroup: true },
                  {
                    id: 'group/deepseek-v4.1',
                    name: 'DeepSeek V4.1',
                    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
                  },
                ],
              },
            ],
          };
      return { sessionId, cwd: input.cwd!, ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}), optionCatalog };
    }
    return {
      sessionId,
      cwd: input.cwd!,
      ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
      ...(input.provider ? { provider: input.provider, model: input.model } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      ...(input.acpOptions ? { acpOptions: input.acpOptions } : {}),
    };
  }

  async run(target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    this.runs.push({ target: structuredClone(target), prompt });
    return { outcome: 'completed', text: `ran:${prompt.slice(0, 64)}` };
  }
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'a2a-option-mode-'));
  const backend = new OptionModeBackend();
  const capacity = testCapacity(dir);
  let a2a: Awaited<ReturnType<typeof createA2AServer>>;
  const server: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') a2a.cardHandler(req, res);
    else void a2a.handler(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  let gateway: RemoteAgentGateway | undefined;
  t.after(async () => {
    await gateway?.close();
    await a2a?.close();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  a2a = await createA2AServer({
    backend,
    token: 'secret-token',
    stateDirectory: join(dir, 'a2a'),
    publicUrl: url,
    capacity,
  });
  gateway = new RemoteAgentGateway({
    stateDirectory: join(dir, 'client'),
    port: 0,
    remotes: {
      'scott-mac-dsh': { url, token: 'secret-token' },
    },
    pollIntervalMs: 50,
    capacityDirectory: capacity.directory,
  });
  return { dir, backend, gateway };
}

test('standard preset: select pauses in input_required, continue starts with selected model, last reuses per-session memory and isolates other sessions', async t => {
  const { dir, backend, gateway } = await setup(t);
  const targetId = 'host:scott-mac-dsh';

  // 1. Session A dispatches with optionMode="select" -> pauses in input_required without running prompt.
  const step1 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-A',
    targetId,
    cwd: dir,
    optionMode: 'select',
    todo: { todoId: 'std-1', title: 'Standard Select', goal: '检查项目配置并返回只读摘要信息' },
  }) as Record<string, any>;

  assert.equal(step1.executionStatus, 'input_required');
  assert.equal(step1.awaitingOptions, true);
  assert.equal(step1.optionSelection?.kind, 'standard');
  assert.deepEqual(step1.optionSelection?.current, { provider: 'magpie', model: 'group/daily-choice' });
  assert.equal(backend.runs.length, 0, 'select preheat must not run the prompt');

  // 2. Session A confirms with explicit standard model via execution_continue (prompt omitted!).
  const step2 = await gateway.invoke('execution_continue', {
    originSessionId: 'session-A',
    jobId: step1.jobId,
    input: {
      selectedOptions: {
        kind: 'standard',
        provider: 'magpie',
        model: 'group/deepseek-v4.1',
        reasoning: 'high',
      },
    },
  }) as Record<string, any>;

  assert.equal(step2.started, true);
  assert.equal(step2.optionSource, 'explicit_selected');
  assert.equal(typeof step2.notice, 'string');
  assert.equal(backend.runs.length, 1);
  assert.equal(backend.runs[0]!.target.provider, 'magpie');
  assert.equal(backend.runs[0]!.target.model, 'group/deepseek-v4.1');
  assert.equal(backend.runs[0]!.target.reasoning, 'high');

  // 3. Session A dispatches a second task with optionMode="last" -> reuses session_saved immediately!
  const step3 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-A',
    targetId,
    cwd: dir,
    optionMode: 'last',
    todo: { todoId: 'std-2', title: 'Standard Last', goal: '沿用本会话上次选定的标准模型直接执行' },
  }) as Record<string, any>;

  assert.equal(step3.started, true);
  assert.equal(step3.optionSource, 'session_saved');
  assert.equal(step3.awaitingOptions, undefined);
  assert.equal(backend.runs.length, 2);
  assert.equal(backend.runs[1]!.target.model, 'group/deepseek-v4.1');
  assert.equal(backend.runs[1]!.target.reasoning, 'high');

  // 4. Session B dispatches with optionMode="last" -> NO saved preference for Session B, falls back to input_required!
  const stepB = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-B',
    targetId,
    cwd: dir,
    optionMode: 'last',
    todo: { todoId: 'std-b1', title: 'Session B Last', goal: '验证跨会话不会泄漏 Session A 的记忆配置' },
  }) as Record<string, any>;

  assert.equal(stepB.executionStatus, 'input_required');
  assert.equal(stepB.awaitingOptions, true);
  assert.equal(stepB.optionSelection?.kind, 'standard');
  assert.equal(backend.runs.length, 2, 'Session B must pause for confirmation and not run immediately');
});

test('ACP preset: select probes configOptions without running prompt, continue applies neon + high, last reuses in same session', async t => {
  const { dir, backend, gateway } = await setup(t);
  const targetId = 'host:scott-mac-dsh';

  // 1. Dispatch to oneagents-acp-antigravity with optionMode="select"
  const step1 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-acp',
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    optionMode: 'select',
    todo: { todoId: 'acp-1', title: 'ACP Select', goal: '只读检查仓库结构并输出模块依赖关系' },
  }) as Record<string, any>;

  assert.equal(step1.executionStatus, 'input_required');
  assert.equal(step1.awaitingOptions, true);
  assert.equal(step1.optionSelection?.kind, 'acp');
  assert.equal(step1.optionSelection?.agent, 'antigravity');
  assert.equal(step1.optionSelection?.available?.configOptions?.length, 2);
  assert.equal(backend.runs.length, 0);

  // 2. Continue without prompt, specifying gemini-4-neon + thought_level: high
  const step2 = await gateway.invoke('execution_continue', {
    originSessionId: 'session-acp',
    jobId: step1.jobId,
    input: {
      selectedOptions: {
        kind: 'acp',
        options: [
          { id: 'model', value: 'gemini-4-neon' },
          { id: 'thought_level', value: 'high' },
        ],
      },
    },
  }) as Record<string, any>;

  assert.equal(step2.started, true);
  assert.equal(step2.optionSource, 'explicit_selected');
  assert.equal(backend.runs.length, 1);
  assert.deepEqual(backend.runs[0]!.target.acpOptions, {
    options: [
      { id: 'model', value: 'gemini-4-neon' },
      { id: 'thought_level', value: 'high' },
    ],
  });

  // Verify the async_todo step job transitions cleanly to completed (not stuck in working).
  await new Promise(resolve => setTimeout(resolve, 120));
  const afterComplete = await gateway.invoke('execution_get', { originSessionId: 'session-acp', jobId: step1.jobId }) as Record<string, any>;
  assert.equal(afterComplete.executionStatus, 'completed');

  // 3. Second dispatch in same session with optionMode="last" reuses neon + high directly
  const step3 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-acp',
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    optionMode: 'last',
    todo: { todoId: 'acp-2', title: 'ACP Last', goal: '沿用本会话保存的 neon 与 high 思考等级直接执行' },
  }) as Record<string, any>;

  assert.equal(step3.started, true);
  assert.equal(step3.optionSource, 'session_saved');
  assert.equal(backend.runs.length, 2);
  assert.deepEqual(backend.runs[1]!.target.acpOptions, {
    options: [
      { id: 'model', value: 'gemini-4-neon' },
      { id: 'thought_level', value: 'high' },
    ],
  });
});

test('fail-closed validations: kind mismatch, select+selectedOptions conflict, and non-awaiting continue without prompt', async t => {
  const { dir, backend, gateway } = await setup(t);
  const targetId = 'host:scott-mac-dsh';

  // Kind mismatch on dispatch leaves zero orphan runs
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: 'session-err',
      targetId,
      cwd: dir,
      agentPreset: 'oneagents-acp-antigravity',
      optionMode: 'last',
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/daily-choice' },
      todo: { todoId: 'err-1', title: 'Bad Kind', goal: '测试预设类别不匹配时必须直接拒绝派单' },
    }),
    /does not match preset/,
  );

  // select + selectedOptions conflict
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: 'session-err',
      targetId,
      cwd: dir,
      optionMode: 'select',
      selectedOptions: { kind: 'standard', confirmDefault: true },
      todo: { todoId: 'err-2', title: 'Conflict', goal: '测试 select 与 selectedOptions 同时传入时拒绝' },
    }),
    /cannot be combined/,
  );

  // Confirm default via omitted selectedOptions on awaiting_options, then normal continue without prompt must fail
  const paused = await gateway.invoke('async_todo_dispatch', {
    originSessionId: 'session-err',
    targetId,
    cwd: dir,
    optionMode: 'select',
    todo: { todoId: 'err-3', title: 'Confirm Default', goal: '测试省略 selectedOptions 确认默认配置启动' },
  }) as Record<string, any>;
  assert.equal(paused.awaitingOptions, true);

  const started = await gateway.invoke('execution_continue', {
    originSessionId: 'session-err',
    jobId: paused.jobId,
    input: {},
  }) as Record<string, any>;
  assert.equal(started.started, true);
  assert.equal(backend.runs.length, 1);

  // Now that the job is completed (NOT awaiting_options), continue without prompt MUST fail closed
  await assert.rejects(
    gateway.invoke('execution_continue', {
      originSessionId: 'session-err',
      jobId: paused.jobId,
      input: {},
    }),
    /requires a non-empty prompt/,
  );
});
