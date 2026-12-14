// Lightweight independent unit test for reasoning -> reasoningEffort passthrough in the DSH A2A backend.
// Runs against the built `dist` like the other dsh-plugin tests. No DSH runtime is required: a structural
// fake context supplies just the session-controller and llm surface `prepare()` touches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshA2ABackend } from '../dist/a2a-executor.js';

async function makeBackend(t, { models, catalogThrows } = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-reasoning-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const selections = [];
  const selectCalls = [];
  const agent = {
    id: 'session-1',
    session: { id: 'session-1', header: { cwd, agentPreset: 'standard' } },
    model: { select: selection => selectCalls.push(selection) },
  };
  const modelController = {
    catalog: async () => {
      if (catalogThrows) throw new Error('catalog unavailable');
      return { default: { provider: 'default-provider', model: 'default-model' }, groups: [{ id: 'deepseek', name: 'DeepSeek', models }], failures: [] };
    },
  };
  const controller = {
    create: async request => ({ sessionId: 'session-1', agentPreset: request.agentPreset }),
    resolveAgent: async id => (id === 'session-1' ? { agent } : { error: new Error('unavailable') }),
    selectModel: async request => {
      selections.push(request);
      return { selected: { provider: request.provider, model: request.model,
        ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}) } };
    },
  };
  const ctx = { sessionController: controller, modelController, llm: { resolveCallConfig: async () => {} }, get: () => undefined };
  return { backend: new DshA2ABackend(ctx), cwd, selections, selectCalls, agent };
}

const effortModel = effortIds => ({
  id: 'deepseek-v4', name: 'DeepSeek V4', reasoning: { efforts: effortIds.map(id => ({ id, name: id })) },
});

test('prepare passes a declared reasoning effort through as reasoningEffort', async t => {
  const f = await makeBackend(t, { models: [effortModel(['low', 'high'])] });
  const target = await f.backend.prepare({ cwd: f.cwd, agentPreset: 'standard', provider: 'deepseek', model: 'deepseek-v4', reasoning: 'high' });
  assert.equal(target.reasoning, 'high');
  assert.deepEqual(f.selectCalls, [{ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' }]);
  assert.equal(f.selections.length, 0, 'a live agent selects directly, not through the session controller');
});

test('prepare rejects an effort the concrete model does not declare', async t => {
  const f = await makeBackend(t, { models: [effortModel(['low', 'high'])] });
  await assert.rejects(
    f.backend.prepare({ cwd: f.cwd, agentPreset: 'standard', provider: 'deepseek', model: 'deepseek-v4', reasoning: 'ultra' }),
    error => error.code === 'MODEL_UNAVAILABLE' && /Available: low, high/.test(error.message),
  );
  assert.equal(f.selectCalls.length, 0, 'the model is never selected when its effort is invalid');
});

test('a model without declared efforts never blocks a reasoning id and still records it', async t => {
  const f = await makeBackend(t, { models: [{ id: 'deepseek-v4', name: 'V4' }] });
  const target = await f.backend.prepare({ cwd: f.cwd, agentPreset: 'standard', provider: 'deepseek', model: 'deepseek-v4', reasoning: 'anything' });
  assert.equal(target.reasoning, 'anything');
  assert.deepEqual(f.selectCalls, [{ provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'anything' }]);
});

test('a routing group is not misblocked by an undeclared effort', async t => {
  const models = [{ id: 'group/daily-choice', name: 'Daily Choice Routing Group', reasoning: { efforts: [{ id: 'low', name: 'low' }] } }];
  const f = await makeBackend(t, { models });
  const target = await f.backend.prepare({ cwd: f.cwd, agentPreset: 'standard', provider: 'deepseek', model: 'group/daily-choice', reasoning: 'whatever' });
  assert.equal(target.reasoning, 'whatever');
  assert.deepEqual(f.selectCalls.map(call => call.reasoningEffort), ['whatever']);
});

test('session-controller selection carries reasoningEffort and surfaces the resolved effort', async t => {
  const f = await makeBackend(t, { models: [effortModel(['low', 'high'])] });
  // Drop the live agent's own selector so the backend falls back to sessionController.selectModel.
  f.agent.model = undefined;
  const target = await f.backend.prepare({ cwd: f.cwd, agentPreset: 'standard', provider: 'deepseek', model: 'deepseek-v4', reasoning: 'low' });
  assert.equal(target.reasoning, 'low');
  assert.deepEqual(f.selections, [{ sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'low' }]);
});
