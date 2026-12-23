import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addProfileDeclaration, removeProfileDeclaration } from '../src/profile-admin.js';

function fixture(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'acp-profile-admin-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'profiles.json');
  return { directory, file };
}

test('add writes a validated declaration and reports the resolved home', t => {
  const f = fixture(t);
  const result = addProfileDeclaration(f.file, {
    id: 'agy2',
    agent: 'antigravity',
    label: 'Antigravity · 账号2',
    home: join(f.directory, 'home', 'agy2'),
  });
  assert.equal(result.existing, false);
  assert.equal(result.home, join(f.directory, 'home', 'agy2'));
  const onDisk = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.deepEqual(onDisk.profiles.agy2, {
    agent: 'antigravity',
    label: 'Antigravity · 账号2',
    home: join(f.directory, 'home', 'agy2'),
  });
});

test('re-adding the same declaration is idempotent', t => {
  const f = fixture(t);
  const draft = { id: 'agy2', agent: 'antigravity' };
  addProfileDeclaration(f.file, draft);
  const again = addProfileDeclaration(f.file, draft);
  assert.equal(again.existing, true);
});

test('a conflicting re-add fails instead of overwriting', t => {
  const f = fixture(t);
  addProfileDeclaration(f.file, { id: 'agy2', agent: 'antigravity' });
  assert.throws(() => addProfileDeclaration(f.file, { id: 'agy2', agent: 'codex' }), /已存在且内容不同/);
});

test('unknown agents and built-in shadowing are rejected by the shared loader', t => {
  const f = fixture(t);
  assert.throws(() => addProfileDeclaration(f.file, { id: 'x1', agent: 'not-an-agent' }), /is not a known Agent/);
  assert.throws(() => addProfileDeclaration(f.file, { id: 'antigravity', agent: 'antigravity' }), /would shadow/);
  assert.throws(() => addProfileDeclaration(f.file, { id: 'Bad ID', agent: 'antigravity' }), /not a valid Agent id/);
});

test('a rejected declaration never replaces the published file', t => {
  const f = fixture(t);
  addProfileDeclaration(f.file, { id: 'agy2', agent: 'antigravity' });
  const before = readFileSync(f.file, 'utf8');
  assert.throws(() => addProfileDeclaration(f.file, { id: 'x1', agent: 'nope' }));
  assert.equal(readFileSync(f.file, 'utf8'), before);
});

test('remove deletes only the named declaration', t => {
  const f = fixture(t);
  addProfileDeclaration(f.file, { id: 'agy2', agent: 'antigravity' });
  addProfileDeclaration(f.file, { id: 'agy3', agent: 'antigravity' });
  assert.deepEqual(removeProfileDeclaration(f.file, 'agy2'), { file: f.file, removed: true });
  const onDisk = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.deepEqual(Object.keys(onDisk.profiles), ['agy3']);
  assert.deepEqual(removeProfileDeclaration(f.file, 'agy2'), { file: f.file, removed: false });
});

test('an invalid existing file is reported, not silently rewritten', t => {
  const f = fixture(t);
  writeFileSync(f.file, '{"profiles": []}');
  assert.throws(() => addProfileDeclaration(f.file, { id: 'agy2', agent: 'antigravity' }), /must be an object/);
});

test('add validates and persists structured antigravity launch flags idempotently', t => {
  const f = fixture(t);
  const draft = {
    id: 'agy2-pm',
    agent: 'antigravity',
    label: 'Antigravity · agy2 PM',
    home: join(f.directory, 'home', 'agy2'),
    launch: { customAgent: 'dsh-pm', appDataDir: 'antigravity-cli-pm' },
  };
  const first = addProfileDeclaration(f.file, draft);
  assert.equal(first.existing, false);
  const second = addProfileDeclaration(f.file, draft);
  assert.equal(second.existing, true);
  const onDisk = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.deepEqual(onDisk.profiles['agy2-pm'].launch, {
    customAgent: 'dsh-pm',
    appDataDir: 'antigravity-cli-pm',
  });
  assert.throws(() => addProfileDeclaration(f.file, {
    id: 'codex-bad',
    agent: 'codex',
    launch: { customAgent: 'dsh-pm' },
  }), /only supported for agent "antigravity"/);
});
