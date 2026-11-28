import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRowConfig } from '../dist/row-config.js';

const base = { serviceMode: 'launchd', serviceUrl: 'http://127.0.0.1:36812', serviceManagerLabel: 'com.1agents.acp-service' };

test('hiddenAgents survives a row-config save and is normalised', () => {
  const next = validateRowConfig('oneagents-acp', { ...base, hiddenAgents: [' claude ', 'codex', 'claude'] });
  assert.deepEqual(next.hiddenAgents, ['claude', 'codex']);
  assert.equal(next.serviceMode, 'launchd');
  assert.equal(next.serviceUrl, 'http://127.0.0.1:36812');
  assert.equal(next.serviceManagerLabel, 'com.1agents.acp-service');
});

test('an empty hiddenAgents list removes the field instead of storing []', () => {
  const next = validateRowConfig('oneagents-acp', { ...base, hiddenAgents: [] }, { ...base, hiddenAgents: ['claude'] });
  assert.equal('hiddenAgents' in next, false);
});

test('invalid hiddenAgents rejects the whole save', () => {
  assert.throws(() => validateRowConfig('oneagents-acp', { ...base, hiddenAgents: 'claude' }), /必须是 Agent id 数组/);
  assert.throws(() => validateRowConfig('oneagents-acp', { ...base, hiddenAgents: ['../x'] }), /非法 Agent id/);
});

test('saving without the field keeps advanced config untouched', () => {
  const existing = { ...base, a2a: { enabled: true }, sessionPolicies: [{ cwd: '/tmp', agent: 'codex' }] };
  const next = validateRowConfig('oneagents-acp', { serviceMode: 'launchd', serviceUrl: base.serviceUrl, serviceManagerLabel: base.serviceManagerLabel }, existing);
  assert.deepEqual(next.a2a, { enabled: true });
  assert.equal('hiddenAgents' in next, false);
});
