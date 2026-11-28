import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  presetVisibilityFile,
  readPresetVisibility,
  sameHidden,
  writePresetVisibility,
} from '../dist/preset-visibility.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'acp-preset-visibility-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, file: presetVisibilityFile(home) };
}

test('the visibility file lives in the plugin state directory', t => {
  const { home, file } = fixture(t);
  assert.equal(file, join(home, 'plugins', '1agents-acp', 'preset-visibility.json'));
});

test('a missing file means "never configured" instead of "nothing hidden"', t => {
  const { file } = fixture(t);
  assert.equal(readPresetVisibility(file), undefined);
});

test('writing seeds, normalises and round-trips the hidden list', t => {
  const { file } = fixture(t);
  writePresetVisibility(file, ['codex', 'claude', 'codex']);
  assert.deepEqual(readPresetVisibility(file), ['claude', 'codex']);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(onDisk, { hidden: ['claude', 'codex'] });
});

test('an empty write is honoured and clears the file', t => {
  const { file } = fixture(t);
  writePresetVisibility(file, ['claude']);
  writePresetVisibility(file, []);
  assert.deepEqual(readPresetVisibility(file), []);
});

test('malformed files fail loudly instead of hiding everything', t => {
  const { file } = fixture(t);
  writePresetVisibility(file, []);
  writeFileSync(file, '{"hidden": [1, 2]}');
  assert.throws(() => readPresetVisibility(file), /非法 Agent id/);
  writeFileSync(file, 'not json');
  assert.throws(() => readPresetVisibility(file), /Cannot parse preset visibility/);
});

test('sameHidden compares as a set', () => {
  assert.equal(sameHidden(['a', 'b'], ['b', 'a']), true);
  assert.equal(sameHidden(['a'], ['a', 'b']), false);
  assert.equal(sameHidden([], []), true);
});
