import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createA2AServer } from '../src/a2a/server.js';
import { RemoteAgentGateway, serveA2AGateway } from '../src/a2a/gateway.js';
import {
  DispatchPreflightError,
  OptionCatalogCache,
  resolveAcpOptionChoice,
  validateDispatchOptionsAgainstCatalog,
} from '../src/a2a/dispatch-preflight.js';
import type {
  A2ABackend,
  A2AOptionCatalog,
  A2AOptionCatalogInput,
  A2APrepareInput,
  A2ARunResult,
  A2ATarget,
} from '../src/a2a/types.js';
import type { A2AModelCatalog } from '../src/a2a/model-catalog.js';
import { testCapacity } from './capacity-fixture.js';

const STANDARD_MODEL_CATALOG: A2AModelCatalog = {
  default: { provider: 'magpie', model: 'group/daily-choice' },
  groups: [
    {
      id: 'magpie',
      name: 'Magpie',
      models: [
        { id: 'group/daily-choice', name: 'Daily Choice · routing group', routingGroup: true },
        { id: 'group/免费低能', name: '免费低能', routingGroup: true },
        { id: 'gemini-helium', name: 'Gemini Helium' },
        {
          id: 'deepseek-v4',
          name: 'DeepSeek V4',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'medium',
          },
        },
      ],
    },
  ],
  failures: [],
};

const STANDARD_OPTION_CATALOG: A2AOptionCatalog = {
  kind: 'standard',
  preset: 'standard',
  default: STANDARD_MODEL_CATALOG.default,
  groups: STANDARD_MODEL_CATALOG.groups,
};

const ACP_OPTION_CATALOG: A2AOptionCatalog = {
  kind: 'acp',
  preset: 'oneagents-acp-antigravity',
  agent: 'antigravity',
  current: {
    modeId: 'default',
    options: [
      { id: 'model', value: 'gemini-helium' },
      { id: 'thought_level', value: 'medium' },
    ],
  },
  modes: [
    { id: 'default', name: 'Default' },
    { id: 'plan', name: 'Plan Mode' },
  ],
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'gemini-helium',
      options: [
        { value: 'gemini-helium', name: 'Gemini Helium' },
        { value: 'gemini-neon', name: 'Gemini Neon' },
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
};

class PreflightBackend implements A2ABackend {
  readonly prepares: A2APrepareInput[] = [];
  readonly runs: Array<{ target: A2ATarget; prompt: string }> = [];
  optionCatalogCalls = 0;
  modelCatalogCalls = 0;
  mode: 'full' | 'model_only' | 'unsupported' | 'timeout' | 'server_error' = 'full';
  optionCatalogDelayMs = 0;
  customPresetCatalogs = new Map<string, A2AOptionCatalog>();

  async modelCatalog(): Promise<A2AModelCatalog> {
    this.modelCatalogCalls += 1;
    if (this.mode === 'timeout') {
      await new Promise(resolve => setTimeout(resolve, this.optionCatalogDelayMs || 600));
    }
    if (this.mode === 'server_error') throw new Error('upstream model catalog failure');
    return structuredClone(STANDARD_MODEL_CATALOG);
  }

  async optionCatalog(input: A2AOptionCatalogInput): Promise<A2AOptionCatalog> {
    this.optionCatalogCalls += 1;
    if (this.mode === 'timeout') {
      await new Promise(resolve => setTimeout(resolve, this.optionCatalogDelayMs || 600));
    }
    if (this.mode === 'server_error') {
      throw new Error('backend exploded');
    }
    const preset = input.agentPreset ?? 'standard';
    if (this.customPresetCatalogs.has(preset)) {
      return structuredClone(this.customPresetCatalogs.get(preset)!);
    }
    if (preset === 'standard') return structuredClone(STANDARD_OPTION_CATALOG);
    if (preset === 'oneagents-acp-antigravity') return structuredClone(ACP_OPTION_CATALOG);
    throw Object.assign(
      new Error(`Agent preset "${preset}" is not enabled on this host`),
      {
        code: 'UNKNOWN_AGENT_PRESET',
        availablePresets: ['standard', 'oneagents-acp-antigravity'],
      },
    );
  }

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.prepares.push(structuredClone(input));
    const sessionId = input.sessionId ?? `sess-${this.prepares.length}`;
    if (input.awaitOptions) {
      const optionCatalog = input.agentPreset?.startsWith('oneagents-acp-')
        ? structuredClone(ACP_OPTION_CATALOG)
        : structuredClone(STANDARD_OPTION_CATALOG);
      return {
        sessionId,
        cwd: input.cwd!,
        ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
        optionCatalog,
      };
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
    return { outcome: 'completed', text: `ok:${prompt.slice(0, 40)}` };
  }
}

async function setup(
  t: TestContext,
  options?: {
    backendMode?: PreflightBackend['mode'];
    optionCatalogCacheTtlMs?: number;
    optionCatalogTimeoutMs?: number;
    now?: () => number;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-preflight-'));
  const backend = new PreflightBackend();
  backend.mode = options?.backendMode ?? 'full';
  const exposedBackend: A2ABackend = options?.backendMode === 'model_only'
    ? {
        modelCatalog: () => backend.modelCatalog(),
        prepare: input => backend.prepare(input),
        run: (target, prompt) => backend.run(target, prompt),
      }
    : options?.backendMode === 'unsupported'
      ? {
          prepare: input => backend.prepare(input),
          run: (target, prompt) => backend.run(target, prompt),
        }
      : backend;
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
    backend: exposedBackend,
    token: 'test-token',
    stateDirectory: join(dir, 'a2a'),
    publicUrl: url,
    capacity,
  });
  gateway = new RemoteAgentGateway(
    {
      stateDirectory: join(dir, 'client'),
      port: 0,
      remotes: { local: { url, token: 'test-token' } },
      pollIntervalMs: 50,
      capacityDirectory: capacity.directory,
      ...(options?.optionCatalogCacheTtlMs !== undefined ? { optionCatalogCacheTtlMs: options.optionCatalogCacheTtlMs } : {}),
      ...(options?.optionCatalogTimeoutMs !== undefined ? { optionCatalogTimeoutMs: options.optionCatalogTimeoutMs } : {}),
    },
    options?.now ? { now: options.now } : {},
  );
  return { dir, backend, gateway, url };
}

test('standard preflight: validates provider, model (including Chinese 免费低能 & routing groups), alias, and reasoning effort', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-std';
  const targetId = 'host:local';

  // 1. Valid Chinese routing group by exact id
  const okCnId = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/免费低能' },
    todo: { todoId: 'std-cn-1', title: 'CN Model ID', goal: '验证中文路由组 group/免费低能 可以通过前置校验' },
  }) as Record<string, unknown>;
  assert.equal(okCnId.started, true);
  assert.equal(backend.prepares.at(-1)?.model, 'group/免费低能');

  // 2. Valid Chinese model matched by display name ("免费低能" -> canonical "group/免费低能")
  const okCnName = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: '免费低能' },
    todo: { todoId: 'std-cn-2', title: 'CN Model Name', goal: '验证中文模型显示名 免费低能 归一化为规范 id 后派发' },
  }) as Record<string, unknown>;
  assert.equal(okCnName.started, true);
  assert.equal(backend.prepares.at(-1)?.model, 'group/免费低能');

  // 3. Valid model + valid reasoning effort
  const okReasoning = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4', reasoning: 'high' },
    todo: { todoId: 'std-rsn-1', title: 'Valid Reasoning', goal: '验证合法 reasoning effort high 通过前置校验' },
  }) as Record<string, unknown>;
  assert.equal(okReasoning.started, true);
  assert.equal(backend.prepares.at(-1)?.model, 'deepseek-v4');
  assert.equal(backend.prepares.at(-1)?.reasoning, 'high');

  const preparesBeforeFailures = backend.prepares.length;

  // 4. Invalid model -> fail-fast UNKNOWN_MODEL_OR_GROUP with Chinese candidate preserved in summary
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      selectedOptions: { kind: 'standard', provider: 'magpie', model: '不存在的中文模型' },
      todo: { todoId: 'std-bad-1', title: 'Bad Model', goal: '验证不存在的模型名在前置校验同步抛错不建脏单' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_MODEL_OR_GROUP');
      assert.match(err.message, /magpie\/不存在的中文模型/);
      assert.match(err.message, /magpie\/group\/免费低能/);
      return true;
    },
  );

  // 5. Invalid provider -> fail-fast UNKNOWN_MODEL_OR_GROUP
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      selectedOptions: { kind: 'standard', provider: 'missing-provider', model: 'deepseek-v4' },
      todo: { todoId: 'std-bad-2', title: 'Bad Provider', goal: '验证不存在的 provider 在前置校验直接拒绝' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_MODEL_OR_GROUP',
  );

  // 6. Invalid reasoning effort -> fail-fast UNKNOWN_REASONING_EFFORT with available efforts
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4', reasoning: 'ultra' },
      todo: { todoId: 'std-bad-3', title: 'Bad Reasoning', goal: '验证非法 reasoning effort 在前置校验同步拒绝' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_REASONING_EFFORT');
      assert.match(err.message, /ultra/);
      assert.match(err.message, /low, medium, high/);
      return true;
    },
  );

  assert.equal(backend.prepares.length, preparesBeforeFailures, 'invalid standard dispatches must never reach remote prepare');
});

test('acp preflight: normalizes gemini/helium aliases & thinking_level, rejects invalid modeId and options on dispatch and continue', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-acp';
  const targetId = 'host:local';
  const preset = 'oneagents-acp-antigravity';

  // 1. Valid ACP dispatch with alias `gemini` -> `gemini-helium` and legacy `thinking_level` -> `thought_level`
  const okAlias = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: preset,
    selectedOptions: {
      kind: 'acp',
      modeId: 'plan',
      options: [
        { id: 'model', value: 'gemini' },
        { id: 'thinking_level', value: 'high' },
      ],
    },
    todo: { todoId: 'acp-ok-1', title: 'ACP Alias', goal: '验证 ACP gemini 别名归一为 gemini-helium 与 thought_level 迁移' },
  }) as Record<string, any>;
  assert.equal(okAlias.started, true);
  assert.deepEqual(backend.prepares.at(-1)?.acpOptions, {
    modeId: 'plan',
    options: [
      { id: 'model', value: 'gemini-helium' },
      { id: 'thought_level', value: 'high' },
    ],
  });
  assert.deepEqual(okAlias.appliedOptions, {
    kind: 'acp',
    modeId: 'plan',
    options: [
      { id: 'model', value: 'gemini-helium' },
      { id: 'thought_level', value: 'high' },
    ],
  });

  // 2. Valid ACP dispatch with `helium` alias -> `gemini-helium`
  const okHelium = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: preset,
    selectedOptions: {
      kind: 'acp',
      options: [{ id: 'model', value: 'helium' }],
    },
    todo: { todoId: 'acp-ok-2', title: 'ACP Helium', goal: '验证 ACP helium 别名同样归一为 gemini-helium' },
  }) as Record<string, any>;
  assert.equal(okHelium.started, true);
  assert.deepEqual(backend.prepares.at(-1)?.acpOptions, {
    options: [{ id: 'model', value: 'gemini-helium' }],
  });

  // 3. Invalid modeId -> INVALID_ACP_MODE
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: preset,
      selectedOptions: { kind: 'acp', modeId: 'turbo' },
      todo: { todoId: 'acp-bad-mode', title: 'Bad Mode', goal: '验证非法 ACP modeId 在前置校验直接拒绝' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'INVALID_ACP_MODE');
      assert.match(err.message, /turbo/);
      assert.match(err.message, /default, plan/);
      return true;
    },
  );

  // 4. Invalid option id -> INVALID_ACP_OPTION
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: preset,
      selectedOptions: { kind: 'acp', options: [{ id: 'unknown_knob', value: 'x' }] },
      todo: { todoId: 'acp-bad-id', title: 'Bad Opt ID', goal: '验证未知 ACP option id 在前置校验直接拒绝' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'INVALID_ACP_OPTION');
      assert.match(err.message, /unknown_knob/);
      assert.match(err.message, /model, thought_level/);
      return true;
    },
  );

  // 5. Invalid option value on execution_continue after select -> fails fast without creating a 2nd attempt
  const paused = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: preset,
    optionMode: 'select',
    todo: { todoId: 'acp-cont-1', title: 'ACP Continue', goal: '验证 continue 选参失败不建脏 attempt 且允许重试成功' },
  }) as Record<string, any>;
  assert.equal(paused.awaitingOptions, true);
  const attemptsBeforeBadContinue = gateway.ledger.get(origin, paused.jobId).attempts.length;
  assert.equal(attemptsBeforeBadContinue, 1);

  await assert.rejects(
    gateway.invoke('execution_continue', {
      originSessionId: origin,
      jobId: paused.jobId,
      input: {
        selectedOptions: {
          kind: 'acp',
          options: [{ id: 'thought_level', value: 'extreme' }],
        },
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'INVALID_ACP_OPTION');
      assert.match(err.message, /extreme/);
      assert.match(err.message, /low, medium, high/);
      return true;
    },
  );

  assert.equal(
    gateway.ledger.get(origin, paused.jobId).attempts.length,
    attemptsBeforeBadContinue,
    'failed continue preflight must not create a dirty attempt',
  );

  // Retry continue with valid option -> succeeds!
  const resumed = await gateway.invoke('execution_continue', {
    originSessionId: origin,
    jobId: paused.jobId,
    input: {
      selectedOptions: {
        kind: 'acp',
        options: [{ id: 'model', value: 'gemini' }, { id: 'thought_level', value: 'low' }],
      },
    },
  }) as Record<string, any>;
  assert.equal(resumed.started, true);
  assert.equal(gateway.ledger.get(origin, paused.jobId).attempts.length, 2);
});

test('preset & kind validation: unknown agentPreset and kind mismatch (including catalog-reported kind)', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-preset-kind';
  const targetId = 'host:local';

  // 1. Unknown agentPreset -> UNKNOWN_AGENT_PRESET with availablePresets hint
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: 'oneagents-acp-ghost',
      selectedOptions: { kind: 'acp', options: [{ id: 'model', value: 'gemini-helium' }] },
      todo: { todoId: 'bad-preset-1', title: 'Bad Preset', goal: '验证远端不存在的 agentPreset 直接拦截并提示可用 preset' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /oneagents-acp-ghost/);
      assert.match(err.message, /standard, oneagents-acp-antigravity/);
      return true;
    },
  );

  // 2. Kind mismatch: standard selectedOptions against ACP preset
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/daily-choice' },
      todo: { todoId: 'bad-kind-1', title: 'Bad Kind 1', goal: '验证 standard 选项配 ACP 预设抛出 OPTION_KIND_MISMATCH' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'OPTION_KIND_MISMATCH',
  );

  // 3. Kind mismatch: acp selectedOptions against standard preset
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: 'standard',
      selectedOptions: { kind: 'acp', modeId: 'default' },
      todo: { todoId: 'bad-kind-2', title: 'Bad Kind 2', goal: '验证 acp 选项配 standard 预设抛出 OPTION_KIND_MISMATCH' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'OPTION_KIND_MISMATCH',
  );

  // 4. Kind mismatch driven by actual remote catalog kind (custom preset name returning acp catalog)
  backend.customPresetCatalogs.set('custom-acp-alias', {
    ...ACP_OPTION_CATALOG,
    preset: 'custom-acp-alias',
  });
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      agentPreset: 'custom-acp-alias',
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/daily-choice' },
      todo: { todoId: 'bad-kind-3', title: 'Bad Kind 3', goal: '验证远端目录实际 kind 与 selectedOptions.kind 不一致时抛出 OPTION_KIND_MISMATCH' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'OPTION_KIND_MISMATCH',
  );

  assert.equal(backend.prepares.length, 0);
  assert.equal(gateway.ledger.list(origin).length, 0);
});

test('unaffected paths: optionMode=select and fixed resident_agent bypass remote preflight; confirmDefault=true validates preset only', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-unaffected';
  const targetId = 'host:local';

  // 1. optionMode="select" pauses in awaiting_options_confirmation without hitting /option-catalog
  const paused = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    optionMode: 'select',
    todo: { todoId: 'sel-1', title: 'Select Mode', goal: '验证 optionMode=select 照常停在 awaiting_options_confirmation' },
  }) as Record<string, any>;
  assert.equal(paused.awaitingOptions, true);
  assert.equal(paused.displayState, 'awaiting_options_confirmation');
  assert.equal(backend.optionCatalogCalls, 0);

  // 2. selectedOptions.confirmDefault=true on continue validates preset existence via /option-catalog (and caches it)
  // while skipping model/option detail validation
  const resumed = await gateway.invoke('execution_continue', {
    originSessionId: origin,
    jobId: paused.jobId,
    input: { selectedOptions: { kind: 'standard', confirmDefault: true } },
  }) as Record<string, any>;
  assert.equal(resumed.started, true);
  assert.equal(backend.optionCatalogCalls, 1);
  assert.equal(backend.prepares.at(-1)?.provider, undefined);
  assert.equal(backend.prepares.at(-1)?.model, undefined);

  // 3. selectedOptions.confirmDefault=true on direct dispatch reuses cached catalog for the same preset
  const directDefault = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', confirmDefault: true },
    todo: { todoId: 'def-1', title: 'Confirm Default', goal: '验证 confirmDefault=true 直派命中短 TTL 缓存并跳过模型细项校验' },
  }) as Record<string, any>;
  assert.equal(directDefault.started, true);
  assert.equal(backend.optionCatalogCalls, 1);
  assert.equal(backend.prepares.at(-1)?.provider, undefined);
  assert.equal(backend.prepares.at(-1)?.model, undefined);

  // 4. Fixed role target (resident_agent) skips remote preflight even after cache clear
  gateway.clearOptionCatalogCache();
  await gateway.invoke('execution_target_create', {
    targetId: 'role:fixed-dev',
    kind: 'resident_agent',
    name: 'Fixed Dev Role',
    connectionId: 'remote:local',
    binding: { cwd: dir, agentPreset: 'standard', roleId: 'dev' },
  });
  const fixedRes = await gateway.invoke('execution_submit', {
    originSessionId: origin,
    targetId: 'role:fixed-dev',
    input: { prompt: '执行固定角色任务，跳过动态宿主目录校验' },
  }) as Record<string, any>;
  assert.ok(fixedRes.jobId);
  assert.equal(backend.optionCatalogCalls, 1);
});

test('short-TTL cache: hits avoid duplicate remote lookups, clearOptionCatalogCache and TTL expiry refresh, model-catalog fallback caches too', async t => {
  let clock = 1_000_000;
  const { dir, backend, gateway } = await setup(t, {
    optionCatalogCacheTtlMs: 30_000,
    now: () => clock,
  });
  const origin = 'origin-cache';
  const targetId = 'host:local';

  // 1st standard dispatch -> miss (calls = 1)
  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/daily-choice' },
    todo: { todoId: 'cache-1', title: 'Cache 1', goal: '验证首次 standard 派单拉取远端目录并写入短 TTL 缓存' },
  });
  assert.equal(backend.optionCatalogCalls, 1);

  // 2nd standard dispatch within TTL -> hit (still calls = 1)
  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/免费低能' },
    todo: { todoId: 'cache-2', title: 'Cache 2', goal: '验证 TTL 内第二次 standard 派单命中缓存不重复请求远端' },
  });
  assert.equal(backend.optionCatalogCalls, 1);

  // Different preset key (ACP) -> miss (calls = 2), then hit (still calls = 2)
  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', modeId: 'default', options: [{ id: 'model', value: 'gemini' }] },
    todo: { todoId: 'cache-3', title: 'Cache 3', goal: '验证不同 preset 按 (remote, agentPreset) 维度独立缓存' },
  });
  assert.equal(backend.optionCatalogCalls, 2);

  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', modeId: 'plan', options: [{ id: 'thought_level', value: 'high' }] },
    todo: { todoId: 'cache-4', title: 'Cache 4', goal: '验证同一 ACP preset 再次派单命中缓存' },
  });
  assert.equal(backend.optionCatalogCalls, 2);

  // Explicit clear forces fresh query (calls = 3)
  gateway.clearOptionCatalogCache();
  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4', reasoning: 'low' },
    todo: { todoId: 'cache-5', title: 'Cache 5', goal: '验证 clearOptionCatalogCache 后重新拉取远端目录' },
  });
  assert.equal(backend.optionCatalogCalls, 3);

  // Advance clock past TTL -> refreshes (calls = 4)
  clock += 31_000;
  await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4', reasoning: 'medium' },
    todo: { todoId: 'cache-6', title: 'Cache 6', goal: '验证超过 TTL 后缓存失效并重新查询远端目录' },
  });
  assert.equal(backend.optionCatalogCalls, 4);

  // Legacy host supporting only /model-catalog: validates standard models and caches result
  const legacy = await setup(t, { backendMode: 'model_only', optionCatalogCacheTtlMs: 30_000 });
  await legacy.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-legacy',
    targetId: 'host:local',
    cwd: legacy.dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'group/免费低能' },
    todo: { todoId: 'legacy-1', title: 'Legacy 1', goal: '验证旧宿主仅支持 /model-catalog 时仍可校验并缓存' },
  });
  assert.equal(legacy.backend.modelCatalogCalls, 1);

  await legacy.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-legacy',
    targetId: 'host:local',
    cwd: legacy.dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4', reasoning: 'high' },
    todo: { todoId: 'legacy-2', title: 'Legacy 2', goal: '验证 /model-catalog 回退路径同样命中短 TTL 缓存' },
  });
  assert.equal(legacy.backend.modelCatalogCalls, 1);

  await assert.rejects(
    legacy.gateway.invoke('async_todo_dispatch', {
      originSessionId: 'origin-legacy',
      targetId: 'host:local',
      cwd: legacy.dir,
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'does-not-exist' },
      todo: { todoId: 'legacy-3', title: 'Legacy Bad', goal: '验证 /model-catalog 回退路径同样拦截非法模型' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_MODEL_OR_GROUP',
  );
});

test('safe degradation: remote timeout, 5xx, and unsupported catalog never block normal dispatch', async t => {
  // 1. Timeout on /option-catalog -> degrades cleanly within optionCatalogTimeoutMs and dispatches
  const timedOut = await setup(t, { backendMode: 'timeout', optionCatalogTimeoutMs: 120 });
  timedOut.backend.optionCatalogDelayMs = 800;
  const start = Date.now();
  const resTimeout = await timedOut.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-timeout',
    targetId: 'host:local',
    cwd: timedOut.dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'anything-for-remote' },
    todo: { todoId: 'deg-timeout', title: 'Degrade Timeout', goal: '验证远端目录查询超时时安全降级放行给远端执行' },
  }) as Record<string, any>;
  const elapsed = Date.now() - start;
  assert.equal(resTimeout.started, true);
  assert.ok(elapsed < 700, `expected preflight timeout degradation fast (<700ms), got ${elapsed}ms`);
  assert.equal(timedOut.backend.prepares.length, 1);
  assert.equal(timedOut.backend.prepares[0]?.provider, 'magpie');
  assert.equal(timedOut.backend.prepares[0]?.model, 'anything-for-remote');

  // 2. Server 502 error -> degrades cleanly and dispatches
  const errored = await setup(t, { backendMode: 'server_error' });
  const resErr = await errored.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-5xx',
    targetId: 'host:local',
    cwd: errored.dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', options: [{ id: 'model', value: 'custom-unverified' }] },
    todo: { todoId: 'deg-5xx', title: 'Degrade 5xx', goal: '验证远端目录接口返回 502 时安全降级不阻断派单' },
  }) as Record<string, any>;
  assert.equal(resErr.started, true);
  assert.equal(errored.backend.prepares.length, 1);

  // 3. Remote does not implement /option-catalog or /model-catalog (501) -> degrades cleanly
  const unsupported = await setup(t, { backendMode: 'unsupported' });
  const resUnsupported = await unsupported.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-501',
    targetId: 'host:local',
    cwd: unsupported.dir,
    selectedOptions: { kind: 'standard', provider: 'magpie', model: 'custom-model' },
    todo: { todoId: 'deg-501', title: 'Degrade 501', goal: '验证远端不支持目录接口时安全降级放行' },
  }) as Record<string, any>;
  assert.equal(resUnsupported.started, true);
  assert.equal(unsupported.backend.prepares.length, 1);
});

test('zero side effects on failure: no ledger job/attempt, todo stays open (not blocked), no async failure notice, HTTP /invoke returns structured 400', async t => {
  const { dir, backend, url } = await setup(t);
  const origin = 'origin-zero-side-effects';
  const targetId = 'host:local';
  const capacity = testCapacity(dir);
  const served = await serveA2AGateway({
    stateDirectory: join(dir, 'served-client'),
    port: 0,
    remotes: { local: { url, token: 'test-token' } },
    pollIntervalMs: 50,
    capacityDirectory: capacity.directory,
  });
  t.after(async () => { await served.close(); });
  const gateway = served.gateway;

  // Seed a board todo in active (non-blocked) state
  await gateway.invoke('async_todo_upsert', {
    originSessionId: origin,
    items: [{ todoId: 'todo-clean-1', title: 'Clean Todo', goal: '验证前置校验失败后待办保持 active 且不建脏账本记录' }],
  });
  const todoBefore = gateway.ledger.getAsyncTodo(origin, 'todo-clean-1');
  assert.ok(todoBefore);
  assert.equal(todoBefore.lifecycle, 'active');

  // Invoke over HTTP /invoke to verify structured 400 error serialization
  const httpResp = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'async_todo_dispatch',
      params: {
        originSessionId: origin,
        targetId,
        cwd: dir,
        todoId: 'todo-clean-1',
        selectedOptions: { kind: 'standard', provider: 'magpie', model: 'totally-invalid-model' },
      },
    }),
  });
  assert.equal(httpResp.status, 400);
  const body = await httpResp.json() as { code?: string; error?: string; message?: string; details?: Record<string, unknown> };
  assert.equal(body.code, 'UNKNOWN_MODEL_OR_GROUP');
  assert.match(body.message ?? '', /totally-invalid-model/);
  assert.ok(Array.isArray(body.details?.available));

  // Also test unknown preset against the same board todo
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      todoId: 'todo-clean-1',
      agentPreset: 'oneagents-acp-missing',
      selectedOptions: { kind: 'acp', modeId: 'default' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_AGENT_PRESET',
  );

  // Verify ZERO side effects
  const ledgerState = gateway.ledger.readonlyState();
  assert.equal(Object.keys(ledgerState.jobs).length, 0, 'no ledger job may be created');
  assert.equal(Object.keys(ledgerState.attempts).length, 0, 'no ledger attempt may be created');
  assert.equal(backend.prepares.length, 0, 'remote prepare must never be called');
  assert.equal(backend.runs.length, 0, 'remote run must never be called');

  const todoAfter = gateway.ledger.getAsyncTodo(origin, 'todo-clean-1');
  assert.ok(todoAfter);
  assert.equal(todoAfter.lifecycle, 'active', 'todo must remain active and never become blocked');
  assert.notEqual(todoAfter.lifecycle, 'blocked');
  assert.equal(todoAfter.jobs.length, 0, 'todo must not be bound to any job');

  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId: origin }) as { notices: unknown[] };
  assert.equal(inbox.notices.length, 0, 'no async failure notice may be emitted');
});

test('unit: OptionCatalogCache does not cache unavailable/unknown_preset and coalesces concurrent fetches', async () => {
  const now = 1000;
  const cache = new OptionCatalogCache({ ttlMs: 5000, now: () => now });
  let calls = 0;

  const unavailable = await cache.getOrFetch('k1', async () => {
    calls += 1;
    return { status: 'unavailable', reason: 'timeout' };
  });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(cache.size(), 0);

  // Concurrent calls coalesce into a single fetch
  const [a, b] = await Promise.all([
    cache.getOrFetch('k1', async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { status: 'ok', catalog: STANDARD_OPTION_CATALOG };
    }),
    cache.getOrFetch('k1', async () => {
      calls += 1;
      return { status: 'ok', catalog: STANDARD_OPTION_CATALOG };
    }),
  ]);
  assert.equal(a.status, 'ok');
  assert.equal(b.status, 'ok');
  assert.equal(calls, 2);
  assert.equal(cache.size(), 1);

  // Validate pure helper directly on unknown_preset without availablePresets
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'r1',
      agentPreset: 'bad',
      lookup: { status: 'unknown_preset', preset: 'bad', message: 'preset not found' },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_AGENT_PRESET',
  );

  // S4: unknown_preset must NOT be cached
  const callsBeforeUnknown = calls;
  const unknown1 = await cache.getOrFetch('k-unknown', async () => {
    calls += 1;
    return { status: 'unknown_preset', preset: 'ghost' };
  });
  const unknown2 = await cache.getOrFetch('k-unknown', async () => {
    calls += 1;
    return { status: 'unknown_preset', preset: 'ghost' };
  });
  assert.equal(unknown1.status, 'unknown_preset');
  assert.equal(unknown2.status, 'unknown_preset');
  assert.equal(calls - callsBeforeUnknown, 2, 'unknown_preset must never be cached');
  assert.equal(cache.get('k-unknown'), undefined);

  // S5: clear() during in-flight fetch prevents stale write-back and forces a fresh fetch
  let resolveStale!: () => void;
  const staleGate = new Promise<void>(resolve => { resolveStale = resolve; });
  let fetchCount = 0;
  const stalePromise = cache.getOrFetch('k-race', async () => {
    fetchCount += 1;
    await staleGate;
    return { status: 'ok', catalog: { ...STANDARD_OPTION_CATALOG, preset: 'stale-version' } };
  });
  cache.clear();
  const freshPromise = cache.getOrFetch('k-race', async () => {
    fetchCount += 1;
    return { status: 'ok', catalog: { ...STANDARD_OPTION_CATALOG, preset: 'fresh-version' } };
  });
  const freshRes = await freshPromise;
  assert.equal(freshRes.status, 'ok');
  assert.equal(freshRes.catalog.preset, 'fresh-version');
  resolveStale();
  await stalePromise;
  assert.equal(fetchCount, 2, 'clear() must evict in-flight entry so post-clear caller fetches fresh');
  assert.equal(cache.get('k-race')?.preset, 'fresh-version', 'stale pre-clear fetch must not overwrite fresh cache entry');
});

test('S1: top-level input.reasoning is preserved and validated when selectedOptions.standard omits reasoning', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-s1-reasoning';
  const targetId = 'host:local';

  // Valid top-level reasoning combined with selectedOptions.standard (no reasoning inside selectedOptions)
  const ok = await gateway.invoke('execution_submit', {
    originSessionId: origin,
    targetId,
    input: {
      cwd: dir,
      prompt: '保留顶层 reasoning 并在前置校验中验证',
      reasoning: 'high',
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4' },
    },
  }) as Record<string, unknown>;
  assert.equal(ok.started, true);
  assert.equal(backend.prepares.at(-1)?.model, 'deepseek-v4');
  assert.equal(backend.prepares.at(-1)?.reasoning, 'high');

  const preparesBefore = backend.prepares.length;

  // Invalid top-level reasoning combined with selectedOptions.standard must fail fast with UNKNOWN_REASONING_EFFORT
  await assert.rejects(
    gateway.invoke('execution_submit', {
      originSessionId: origin,
      targetId,
      input: {
        cwd: dir,
        prompt: '非法顶层 reasoning 不得被静默丢弃',
        reasoning: 'ultra',
        selectedOptions: { kind: 'standard', provider: 'magpie', model: 'deepseek-v4' },
      },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_REASONING_EFFORT',
  );
  assert.equal(backend.prepares.length, preparesBefore);
});

test('S2 & S3: empty/missing catalog.modes rejects modeId, details lists are sanitized & capped at 12, and ambiguous alias suffix is refused', () => {
  const noModesCatalog: A2AOptionCatalog = {
    ...ACP_OPTION_CATALOG,
    modes: [],
  };
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'local',
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'acp', modeId: 'plan' },
      lookup: { status: 'ok', catalog: noModesCatalog },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'INVALID_ACP_MODE');
      assert.deepEqual(err.details?.availableModes, []);
      return true;
    },
  );

  const undefinedModesCatalog: A2AOptionCatalog = {
    kind: 'acp',
    preset: 'oneagents-acp-antigravity',
    agent: 'antigravity',
    current: { options: [] },
    configOptions: [],
  };
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'local',
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'acp', modeId: 'default' },
      lookup: { status: 'ok', catalog: undefinedModesCatalog },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'INVALID_ACP_MODE',
  );

  // S3: details arrays sanitized (control chars stripped) and capped at 12
  const manyOptions = Array.from({ length: 20 }, (_, i) => ({ value: `val\n${i}`, name: `Val ${i}` }));
  const manyModes = Array.from({ length: 20 }, (_, i) => ({ id: `mode\t${i}` }));
  const manyEfforts = Array.from({ length: 20 }, (_, i) => ({ id: `eff\r${i}`, name: `Effort ${i}` }));
  const hugeAcpCatalog: A2AOptionCatalog = {
    kind: 'acp',
    preset: 'oneagents-acp-antigravity',
    agent: 'antigravity',
    current: { options: [] },
    modes: manyModes,
    configOptions: [{ id: 'opt', options: manyOptions }],
  };
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'local',
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'acp', modeId: 'bad-mode' },
      lookup: { status: 'ok', catalog: hugeAcpCatalog },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      const modes = err.details?.availableModes as string[];
      assert.equal(modes.length, 12);
      assert.ok(modes.every(m => !/[\r\n\t]/.test(m)));
      return true;
    },
  );
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'local',
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'acp', options: [{ id: 'opt', value: 'bad-val' }] },
      lookup: { status: 'ok', catalog: hugeAcpCatalog },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      const vals = err.details?.availableValues as string[];
      assert.equal(vals.length, 12);
      assert.ok(vals.every(v => !/[\r\n\t]/.test(v)));
      return true;
    },
  );
  const hugeStandardCatalog: A2AOptionCatalog = {
    kind: 'standard',
    preset: 'standard',
    default: { provider: 'magpie', model: 'm1' },
    groups: [{ id: 'magpie', name: 'Magpie', models: [{ id: 'm1', name: 'M1', reasoning: { efforts: manyEfforts } }] }],
  };
  assert.throws(
    () => validateDispatchOptionsAgainstCatalog({
      remote: 'local',
      agentPreset: 'standard',
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'm1', reasoning: 'bad' },
      lookup: { status: 'ok', catalog: hugeStandardCatalog },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      const effs = err.details?.availableEfforts as string[];
      assert.equal(effs.length, 12);
      assert.ok(effs.every(e => !/[\r\n\t]/.test(e)));
      return true;
    },
  );

  // S3: resolveAcpOptionChoice refuses ambiguous multi-suffix alias match, accepts unique suffix match
  const ambiguousOption = {
    id: 'model',
    category: 'model',
    options: [
      { value: 'provider-a/gemini-helium' },
      { value: 'provider-b/gemini-helium' },
    ],
  };
  assert.equal(resolveAcpOptionChoice(ambiguousOption, 'gemini'), undefined);
  const uniqueSuffixOption = {
    id: 'model',
    category: 'model',
    options: [
      { value: 'provider-a/gemini-helium' },
      { value: 'provider-a/gemini-neon' },
    ],
  };
  assert.equal(resolveAcpOptionChoice(uniqueSuffixOption, 'gemini')?.value, 'provider-a/gemini-helium');
});

test('S4: execution_continue falls back to previousCatalog on legacy host when /option-catalog is unsupported and cache is empty', async t => {
  const { dir, gateway } = await setup(t, { backendMode: 'unsupported' });
  const origin = 'origin-prev-catalog';
  const targetId = 'host:local';
  const preset = 'oneagents-acp-antigravity';

  const paused = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: preset,
    optionMode: 'select',
    todo: { todoId: 'prev-cat-1', title: 'Prev Catalog Fallback', goal: '验证旧宿主无 /option-catalog 时 continue 回退到 previousCatalog 校验' },
  }) as Record<string, any>;
  assert.equal(paused.awaitingOptions, true);
  assert.equal(paused.optionSelection?.kind, 'acp');

  // Clear cache explicitly so remote /option-catalog returns 501 and fallback MUST read previousCatalog
  gateway.clearOptionCatalogCache();

  await assert.rejects(
    gateway.invoke('execution_continue', {
      originSessionId: origin,
      jobId: paused.jobId,
      input: {
        selectedOptions: {
          kind: 'acp',
          options: [{ id: 'thought_level', value: 'invalid-level' }],
        },
      },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'INVALID_ACP_OPTION',
  );
  assert.equal(gateway.ledger.get(origin, paused.jobId).attempts.length, 1, 'must not create dirty attempt on previousCatalog failure');

  // Valid continue with alias succeeds via previousCatalog
  const resumed = await gateway.invoke('execution_continue', {
    originSessionId: origin,
    jobId: paused.jobId,
    input: {
      selectedOptions: {
        kind: 'acp',
        options: [{ id: 'model', value: 'helium' }],
      },
    },
  }) as Record<string, any>;
  assert.equal(resumed.started, true);
  assert.equal(gateway.ledger.get(origin, paused.jobId).attempts.length, 2);
});

test('confirmDefault=true preflight: rejects unknown ACP/missing-prefix presets with zero side effects, allows valid presets without detail checks, degrades on timeout/error, and matches execution_continue', async t => {
  const { dir, backend, gateway } = await setup(t);
  const origin = 'origin-confirm-default-preflight';
  const targetId = 'host:local';

  // Seed a board todo to assert zero side effects (no ledger job/attempt, todo stays active & not blocked)
  await gateway.invoke('async_todo_upsert', {
    originSessionId: origin,
    items: [{ todoId: 'todo-cd-1', title: 'ConfirmDefault Todo', goal: '验证 confirmDefault=true 遇未知 preset 同步拦截且不污染待办与账本' }],
  });

  // 1. confirmDefault=true + unknown ACP preset -> UNKNOWN_AGENT_PRESET with Available presets, 0 side effects
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      todoId: 'todo-cd-1',
      agentPreset: 'oneagents-acp-not-exist',
      selectedOptions: { kind: 'acp', confirmDefault: true },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /oneagents-acp-not-exist/);
      assert.match(err.message, /Available presets: standard, oneagents-acp-antigravity/);
      return true;
    },
  );
  // Repeat to verify unknown_preset is not cached
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      todoId: 'todo-cd-1',
      agentPreset: 'oneagents-acp-not-exist',
      selectedOptions: { kind: 'acp', confirmDefault: true },
    }),
    (err: unknown) => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_AGENT_PRESET',
  );
  assert.equal(backend.optionCatalogCalls, 2, 'unknown_preset must not be cached across confirmDefault dispatches');

  // 2. confirmDefault=true + missing-prefix preset ("agy2", kind standard) -> UNKNOWN_AGENT_PRESET with Available presets
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: origin,
      targetId,
      cwd: dir,
      todoId: 'todo-cd-1',
      agentPreset: 'agy2',
      selectedOptions: { kind: 'standard', confirmDefault: true },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /agy2/);
      assert.match(err.message, /Available presets: standard, oneagents-acp-antigravity/);
      return true;
    },
  );

  // Verify zero ledger jobs/attempts, todo stays active (never blocked), no prepare/run, no inbox notices
  const stateAfterRejects = gateway.ledger.readonlyState();
  assert.equal(Object.keys(stateAfterRejects.jobs).length, 0, 'no ledger job may be created');
  assert.equal(Object.keys(stateAfterRejects.attempts).length, 0, 'no ledger attempt may be created');
  assert.equal(backend.prepares.length, 0);
  assert.equal(backend.runs.length, 0);
  const todoAfterRejects = gateway.ledger.getAsyncTodo(origin, 'todo-cd-1');
  assert.ok(todoAfterRejects);
  assert.equal(todoAfterRejects.lifecycle, 'active');
  assert.notEqual(todoAfterRejects.lifecycle, 'blocked');
  assert.equal(todoAfterRejects.jobs.length, 0);
  const inbox = await gateway.invoke('remote_agent_inbox', { originSessionId: origin }) as { notices: unknown[] };
  assert.equal(inbox.notices.length, 0);

  // 3. confirmDefault=true + valid preset -> dispatches normally, skips model/option detail checks, and caches ok result
  const callsBeforeValidAcp = backend.optionCatalogCalls;
  const okAcp1 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', confirmDefault: true },
    todo: { todoId: 'cd-valid-acp-1', title: 'Valid ACP Default', goal: '验证合法 ACP preset 配 confirmDefault=true 正常派发且不强制选项细项' },
  }) as Record<string, any>;
  assert.equal(okAcp1.started, true);
  assert.equal(backend.optionCatalogCalls, callsBeforeValidAcp + 1);
  assert.equal(backend.prepares.at(-1)?.agentPreset, 'oneagents-acp-antigravity');
  assert.equal(backend.prepares.at(-1)?.acpOptions, undefined);

  // Second dispatch with same valid preset hits 45s TTL cache
  const okAcp2 = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', confirmDefault: true },
    todo: { todoId: 'cd-valid-acp-2', title: 'Valid ACP Default Cached', goal: '验证同合法 ACP preset 的 confirmDefault=true 命中短 TTL 缓存' },
  }) as Record<string, any>;
  assert.equal(okAcp2.started, true);
  assert.equal(backend.optionCatalogCalls, callsBeforeValidAcp + 1);

  // Valid custom standard preset with empty groups still passes when confirmDefault=true (detail checks skipped)
  backend.customPresetCatalogs.set('custom-empty-standard', {
    kind: 'standard',
    preset: 'custom-empty-standard',
    default: { provider: 'magpie', model: 'group/daily-choice' },
    groups: [],
  });
  const okCustomStd = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'custom-empty-standard',
    selectedOptions: { kind: 'standard', confirmDefault: true },
    todo: { todoId: 'cd-valid-std-1', title: 'Valid Custom Std Default', goal: '验证 confirmDefault=true 对合法 standard preset 跳过模型细项校验' },
  }) as Record<string, any>;
  assert.equal(okCustomStd.started, true);
  assert.equal(backend.prepares.at(-1)?.provider, undefined);
  assert.equal(backend.prepares.at(-1)?.model, undefined);

  // 4. execution_continue + confirmDefault=true:
  // 4a. optionMode="select" still pauses without preflight catalog call, then continue with confirmDefault=true succeeds
  gateway.clearOptionCatalogCache();
  const callsBeforeSelect = backend.optionCatalogCalls;
  const pausedAcp = await gateway.invoke('async_todo_dispatch', {
    originSessionId: origin,
    targetId,
    cwd: dir,
    agentPreset: 'oneagents-acp-antigravity',
    optionMode: 'select',
    todo: { todoId: 'cd-cont-acp', title: 'Continue ACP Default', goal: '验证 select 后 execution_continue 带 confirmDefault=true 行为一致' },
  }) as Record<string, any>;
  assert.equal(pausedAcp.awaitingOptions, true);
  assert.equal(backend.optionCatalogCalls, callsBeforeSelect, 'optionMode=select must not call /option-catalog');

  const resumedAcp = await gateway.invoke('execution_continue', {
    originSessionId: origin,
    jobId: pausedAcp.jobId,
    input: { selectedOptions: { kind: 'acp', confirmDefault: true } },
  }) as Record<string, any>;
  assert.equal(resumedAcp.started, true);
  assert.equal(backend.optionCatalogCalls, callsBeforeSelect + 1);
  assert.equal(backend.prepares.at(-1)?.acpOptions, undefined);

  // 4b. If a custom preset disappears on the host before execution_continue(confirmDefault=true),
  // preflight fails fast with UNKNOWN_AGENT_PRESET and creates 0 new attempts
  await new Promise(resolve => setTimeout(resolve, 120));
  const attemptsBeforeDisable = gateway.ledger.get(origin, okCustomStd.jobId).attempts.length;
  backend.customPresetCatalogs.delete('custom-empty-standard');
  gateway.clearOptionCatalogCache();
  await assert.rejects(
    gateway.invoke('execution_continue', {
      originSessionId: origin,
      jobId: okCustomStd.jobId,
      input: {
        prompt: '在 preset 下线后携带 confirmDefault=true 续派应同步拦截',
        selectedOptions: { kind: 'standard', confirmDefault: true },
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof DispatchPreflightError);
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /custom-empty-standard/);
      assert.match(err.message, /Available presets: standard, oneagents-acp-antigravity/);
      return true;
    },
  );
  assert.equal(
    gateway.ledger.get(origin, okCustomStd.jobId).attempts.length,
    attemptsBeforeDisable,
    'failed confirmDefault continue must not create a dirty attempt',
  );

  // 5. confirmDefault=true + remote catalog timeout / server error -> safe degradation
  const timedOut = await setup(t, { backendMode: 'timeout', optionCatalogTimeoutMs: 120 });
  timedOut.backend.optionCatalogDelayMs = 800;
  const start = Date.now();
  const degradedTimeout = await timedOut.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-cd-timeout',
    targetId,
    cwd: timedOut.dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', confirmDefault: true },
    todo: { todoId: 'cd-deg-timeout', title: 'Degrade ConfirmDefault Timeout', goal: '验证 confirmDefault=true 遇目录超时安全降级放行' },
  }) as Record<string, any>;
  const elapsed = Date.now() - start;
  assert.equal(degradedTimeout.started, true);
  assert.ok(elapsed < 700, `expected confirmDefault timeout degradation fast (<700ms), got ${elapsed}ms`);
  assert.equal(timedOut.backend.prepares.length, 1);

  const errored = await setup(t, { backendMode: 'server_error' });
  const degradedErr = await errored.gateway.invoke('async_todo_dispatch', {
    originSessionId: 'origin-cd-5xx',
    targetId,
    cwd: errored.dir,
    agentPreset: 'oneagents-acp-antigravity',
    selectedOptions: { kind: 'acp', confirmDefault: true },
    todo: { todoId: 'cd-deg-5xx', title: 'Degrade ConfirmDefault 5xx', goal: '验证 confirmDefault=true 遇目录 502 错误安全降级放行' },
  }) as Record<string, any>;
  assert.equal(degradedErr.started, true);
  assert.equal(errored.backend.prepares.length, 1);
});
