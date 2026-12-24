import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createA2AServer,
  DispatchPreflightError,
  RemoteAgentGateway,
} from '@1agents/acp-service/a2a';
import { DshA2ABackend } from '../dist/a2a-executor.js';
import { mountDshA2A } from '../dist/a2a.js';

function createMockCtx({ registeredPresets = [] } = {}) {
  const presetSet = new Set(registeredPresets);
  const agentPresets = {
    resolve: async preset => (presetSet.has(preset) ? { id: preset } : undefined),
    list: () => [...presetSet],
  };
  const modelController = {
    catalog: async () => ({
      default: { provider: 'magpie', model: 'group/daily-choice' },
      groups: [
        {
          id: 'magpie',
          name: 'Magpie',
          models: [
            { id: 'group/daily-choice', name: 'Daily Choice · routing group' },
            { id: 'group/免费低能', name: '免费低能' },
            {
              id: 'deepseek-v4',
              name: 'DeepSeek V4',
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'high', name: 'High' },
                ],
                defaultEffort: 'low',
              },
            },
          ],
        },
      ],
      failures: [{ id: 'broken-provider', name: 'Broken Provider' }],
    }),
  };
  const services = { modelController, agentPresets };
  return {
    modelController,
    agentPresets,
    get: name => services[name],
  };
}

const ACP_CATALOG = {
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
    { id: 'plan', name: 'Plan' },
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

test('DshA2ABackend.optionCatalog covers standard, ACP, registered custom preset, and unknown preset errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-option-catalog-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const probed = [];
  let probeFailure;
  const ctx = createMockCtx({ registeredPresets: ['pr-coach'] });
  const backend = new DshA2ABackend(ctx, undefined, {
    release: async () => ({ processReleased: true, acp: true }),
    status: async () => ({ attached: false, activeTurn: false }),
    enabledPresets: () => ['oneagents-acp-antigravity'],
    probeOptions: async input => {
      probed.push(input);
      if (probeFailure) throw probeFailure;
      if (input.agentPreset === 'oneagents-acp-antigravity') return structuredClone(ACP_CATALOG);
      throw Object.assign(new Error(`ACP Agent preset "${input.agentPreset}" is not enabled on this host`), {
        code: 'PRESET_UNSUPPORTED',
        availablePresets: ['standard', 'oneagents-acp-antigravity'],
      });
    },
  });

  // 1. Standard preset (default and explicit)
  const stdDefault = await backend.optionCatalog({});
  assert.equal(stdDefault.kind, 'standard');
  assert.equal(stdDefault.preset, 'standard');
  assert.deepEqual(stdDefault.default, { provider: 'magpie', model: 'group/daily-choice' });
  assert.equal(stdDefault.groups[0].models.some(m => m.id === 'group/免费低能'), true);
  assert.deepEqual(stdDefault.failures, [{ id: 'broken-provider', name: 'Broken Provider' }]);

  const stdExplicit = await backend.optionCatalog({ agentPreset: 'standard' });
  assert.equal(stdExplicit.kind, 'standard');
  assert.equal(stdExplicit.preset, 'standard');

  // 2. ACP preset delegates to probeOptions
  const acpCatalog = await backend.optionCatalog({ agentPreset: 'oneagents-acp-antigravity', cwd: dir });
  assert.equal(acpCatalog.kind, 'acp');
  assert.equal(acpCatalog.preset, 'oneagents-acp-antigravity');
  assert.equal(acpCatalog.agent, 'antigravity');
  assert.equal(probed.length, 1);

  // 3. Registered non-ACP custom preset returns standard catalog under that preset id
  const customCatalog = await backend.optionCatalog({ agentPreset: 'pr-coach' });
  assert.equal(customCatalog.kind, 'standard');
  assert.equal(customCatalog.preset, 'pr-coach');

  // 4. Unknown ACP preset throws UNKNOWN_AGENT_PRESET with availablePresets (never swallowed)
  await assert.rejects(
    backend.optionCatalog({ agentPreset: 'oneagents-acp-ghost', cwd: dir }),
    err => {
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /oneagents-acp-ghost/);
      assert.ok(err.availablePresets.includes('standard'));
      assert.ok(err.availablePresets.includes('oneagents-acp-antigravity'));
      return true;
    },
  );

  // 5. Unknown non-ACP preset throws UNKNOWN_AGENT_PRESET with availablePresets
  await assert.rejects(
    backend.optionCatalog({ agentPreset: 'totally-unknown-preset' }),
    err => {
      assert.equal(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /totally-unknown-preset/);
      assert.ok(err.availablePresets.includes('pr-coach'));
      return true;
    },
  );

  // 6. Transient non-preset ACP probe failure propagates as non-preset error (not misclassified as UNKNOWN_AGENT_PRESET)
  probeFailure = new Error('ACP websocket handshake timed out');
  await assert.rejects(
    backend.optionCatalog({ agentPreset: 'oneagents-acp-antigravity', cwd: dir }),
    err => {
      assert.notEqual(err.code, 'UNKNOWN_AGENT_PRESET');
      assert.match(err.message, /timed out/);
      return true;
    },
  );
});

test('DshA2ABackend.optionCatalog end-to-end via createA2AServer + RemoteAgentGateway and mountDshA2A route registration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-option-catalog-e2e-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const ctx = createMockCtx();
  const backend = new DshA2ABackend(ctx, undefined, {
    release: async () => ({ processReleased: true, acp: true }),
    status: async () => ({ attached: false, activeTurn: false }),
    enabledPresets: () => ['oneagents-acp-antigravity'],
    probeOptions: async input => {
      if (input.agentPreset === 'oneagents-acp-antigravity') return structuredClone(ACP_CATALOG);
      throw Object.assign(new Error(`ACP Agent preset "${input.agentPreset}" is not enabled on this host`), {
        code: 'PRESET_UNSUPPORTED',
      });
    },
  });

  let a2a;
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') a2a.cardHandler(req, res);
    else void a2a.handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  let gateway;
  t.after(async () => {
    await gateway?.close();
    await a2a?.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(() => resolve()));
  });

  a2a = await createA2AServer({
    backend,
    token: 'dsh-token',
    stateDirectory: join(dir, 'a2a'),
    publicUrl: url,
  });
  gateway = new RemoteAgentGateway({
    stateDirectory: join(dir, 'gateway'),
    port: 0,
    remotes: { dsh: { url, token: 'dsh-token' } },
    pollIntervalMs: 50,
  });

  // Invalid standard model fails fast via real DshA2ABackend.optionCatalog
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: 'origin-dsh',
      targetId: 'host:dsh',
      cwd: dir,
      selectedOptions: { kind: 'standard', provider: 'magpie', model: 'not-a-real-model' },
      todo: { todoId: 'dsh-bad-model', title: 'Bad Model', goal: '验证生产 DshA2ABackend 接入后拦截非法标准模型' },
    }),
    err => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_MODEL_OR_GROUP' && err.message.includes('group/免费低能'),
  );

  // Unknown ACP preset fails fast with UNKNOWN_AGENT_PRESET via real DshA2ABackend.optionCatalog
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: 'origin-dsh',
      targetId: 'host:dsh',
      cwd: dir,
      agentPreset: 'oneagents-acp-missing',
      selectedOptions: { kind: 'acp', modeId: 'default' },
      todo: { todoId: 'dsh-bad-preset', title: 'Bad Preset', goal: '验证生产 DshA2ABackend 接入后拦截未知 ACP preset' },
    }),
    err => err instanceof DispatchPreflightError && err.code === 'UNKNOWN_AGENT_PRESET' && err.message.includes('oneagents-acp-antigravity'),
  );

  // Invalid ACP option fails fast via real DshA2ABackend.optionCatalog
  await assert.rejects(
    gateway.invoke('async_todo_dispatch', {
      originSessionId: 'origin-dsh',
      targetId: 'host:dsh',
      cwd: dir,
      agentPreset: 'oneagents-acp-antigravity',
      selectedOptions: { kind: 'acp', options: [{ id: 'thought_level', value: 'ultra' }] },
      todo: { todoId: 'dsh-bad-acp', title: 'Bad ACP Opt', goal: '验证生产 DshA2ABackend 接入后拦截非法 ACP 选项' },
    }),
    err => err instanceof DispatchPreflightError && err.code === 'INVALID_ACP_OPTION',
  );

  assert.equal(Object.keys(gateway.ledger.readonlyState().jobs).length, 0);

  // Verify mountDshA2A registers exact /a2a/option-catalog route on webServer
  const registeredPaths = [];
  const webServer = {
    port: 0,
    register: route => {
      registeredPaths.push(route.path);
      return () => {};
    },
  };
  const mountCtx = {
    webServer,
    get: name => (name === 'webServer' ? webServer : undefined),
  };
  const closeMount = await mountDshA2A(
    mountCtx,
    { token: 'mount-tok', publicUrl: 'http://127.0.0.1:43210' },
    join(dir, 'mount-a2a'),
    undefined,
    undefined,
    undefined,
    false,
  );
  t.after(async () => { await closeMount(); });
  assert.ok(registeredPaths.includes('/a2a/option-catalog'), 'mountDshA2A must register /a2a/option-catalog');
});
