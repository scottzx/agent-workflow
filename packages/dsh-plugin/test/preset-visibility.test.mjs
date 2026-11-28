import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHiddenAgents,
  partitionPresets,
  presetCatalog,
} from '../dist/preset-visibility.js';

const presets = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'agy2', label: 'Antigravity · 账号2' },
];

test('hidden agents are validated, trimmed, deduplicated and sorted', () => {
  assert.deepEqual(normalizeHiddenAgents(undefined), []);
  assert.deepEqual(normalizeHiddenAgents(null), []);
  assert.deepEqual(normalizeHiddenAgents([]), []);
  assert.deepEqual(normalizeHiddenAgents([' codex ', 'claude', 'codex']), ['claude', 'codex']);
  assert.deepEqual(normalizeHiddenAgents(['agy2']), ['agy2']);
});

test('invalid hidden entries fail loudly instead of being dropped', () => {
  assert.throws(() => normalizeHiddenAgents('claude'), /必须是 Agent id 数组/);
  assert.throws(() => normalizeHiddenAgents([{ id: 'claude' }]), /非法 Agent id/);
  assert.throws(() => normalizeHiddenAgents(['../etc/passwd']), /非法 Agent id/);
  assert.throws(() => normalizeHiddenAgents(['']), /非法 Agent id/);
  assert.throws(() => normalizeHiddenAgents(new Array(201).fill('codex')), /最多 200 项/);
});

test('hiding a preset keeps it out of the picker but leaves the rest untouched', () => {
  const { visible, hidden } = partitionPresets(presets, ['claude']);
  assert.deepEqual(visible.map(preset => preset.id), ['codex', 'agy2']);
  assert.deepEqual(hidden.map(preset => preset.id), ['claude']);
});

test('an unknown hidden id is not an error and hides nothing', () => {
  const { visible, hidden } = partitionPresets(presets, ['not-installed']);
  assert.equal(visible.length, presets.length);
  assert.deepEqual(hidden, []);
});

test('the catalog lists every Agent with its visibility, sorted by label', () => {
  const catalog = presetCatalog(presets, ['codex']);
  assert.deepEqual(catalog.map(entry => [entry.id, entry.hidden]), [
    ['agy2', false],
    ['claude', false],
    ['codex', true],
  ]);
});
