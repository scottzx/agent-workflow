import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureProfileKeychain,
  profileKeychainPaths,
  unlockProfileKeychain,
} from '../src/profile-keychain.js';

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'acp-keychain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'agy2');
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const run = (args: string[], env?: NodeJS.ProcessEnv) => {
    calls.push({ args, env });
    // `security create-keychain` writes the file; the fake must do the same.
    if (args[0] === 'create-keychain') writeFileSync(args[args.length - 1], 'fake-keychain');
    if (args[0] === 'find-generic-password') return 'go-keyring-base64:value';
    return '';
  };
  return { root, home, calls, run };
}

test('paths stay inside the profile home and never reuse the login keychain name', () => {
  const paths = profileKeychainPaths('/home/u/.1agents/acp-profiles/agy2', 'agy2');
  assert.equal(paths.keychain, '/home/u/.1agents/acp-profiles/agy2/Library/Keychains/acp-agy2.keychain-db');
  assert.equal(paths.passwordFile, '/home/u/.1agents/acp-profiles/agy2/.secrets/keychain.pass');
  assert.ok(!paths.keychain.endsWith('login.keychain-db'));
});

test('a profile keychain is created, unlocked and registered for its home', t => {
  const f = fixture(t);
  const notes = ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run });
  const paths = profileKeychainPaths(f.home, 'agy2');
  assert.ok(existsSync(paths.keychain), 'keychain file expected');
  assert.ok(existsSync(join(f.home, 'Library', 'Preferences')), 'preferences dir gates the search list');
  const password = readFileSync(paths.passwordFile, 'utf8').trim();
  assert.equal(password.length, 32);
  assert.equal(statSync(paths.passwordFile).mode & 0o777, 0o600);

  const create = f.calls.find(call => call.args[0] === 'create-keychain');
  assert.deepEqual(create?.args, ['create-keychain', '-p', password, paths.keychain]);
  assert.ok(f.calls.some(call => call.args[0] === 'unlock-keychain' && call.args[2] === password));
  // No idle timeout: a session must not lose its credentials after five minutes.
  assert.ok(f.calls.some(call => call.args[0] === 'set-keychain-settings' && call.args.length === 2));
  const list = f.calls.find(call => call.args[0] === 'list-keychains');
  assert.ok(list, 'search list expected');
  assert.equal(list?.env?.HOME, f.home, 'search list belongs to the profile home');
  assert.deepEqual(list?.args, ['list-keychains', '-d', 'user', '-s', paths.keychain, '/Library/Keychains/System.keychain']);
  const def = f.calls.find(call => call.args[0] === 'default-keychain');
  assert.ok(def, 'default keychain expected for SecKeychainCopyDefault callers');
  assert.equal(def?.env?.HOME, f.home, 'default keychain belongs to the profile home');
  assert.deepEqual(def?.args, ['default-keychain', '-d', 'user', '-s', paths.keychain]);
  assert.ok(notes.some(note => note.includes('校验通过')));
});

test('an existing keychain keeps its password and is repaired, not recreated', t => {
  const f = fixture(t);
  ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run });
  const password = readFileSync(profileKeychainPaths(f.home, 'agy2').passwordFile, 'utf8');
  f.calls.length = 0;
  ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run });
  assert.ok(!f.calls.some(call => call.args[0] === 'create-keychain'), 'must not recreate');
  assert.ok(f.calls.some(call => call.args[0] === 'unlock-keychain' && call.args[2] === password.trim()));
  assert.ok(f.calls.some(call => call.args[0] === 'default-keychain' && call.env?.HOME === f.home));
});

test('a default-keychain failure emits a warning without aborting setup', t => {
  const f = fixture(t);
  const run = (args: string[], env?: NodeJS.ProcessEnv) => {
    if (args[0] === 'default-keychain') throw new Error('permission denied\ndetail');
    return f.run(args, env);
  };
  const notes = ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run });
  assert.ok(notes.some(note => note.includes('默认 keychain 失败') && note.includes('permission denied')));
  assert.ok(notes.some(note => note.includes('校验通过')));
});

test('a legacy login keychain is migrated and removed', t => {
  const f = fixture(t);
  const legacy = join(f.home, 'Library', 'Keychains', 'login.keychain-db');
  mkdirSync(join(f.home, 'Library', 'Keychains'), { recursive: true });
  writeFileSync(legacy, 'legacy');
  const notes = ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run });
  assert.ok(!existsSync(legacy), 'legacy file must be gone');
  const add = f.calls.filter(call => call.args[0] === 'add-generic-password' && call.args.includes('gemini'));
  assert.ok(add.length >= 1, 'existing credential must be copied into the new keychain');
  assert.ok(add.some(call => call.args.includes('go-keyring-base64:value')));
  assert.ok(notes.some(note => note.includes('迁入')));
});

test('unlocking uses the stored password and degrades quietly', t => {
  const f = fixture(t);
  assert.equal(unlockProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run }), false, 'no keychain yet');
  ensureProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run });
  f.calls.length = 0;
  const password = readFileSync(profileKeychainPaths(f.home, 'agy2').passwordFile, 'utf8');
  assert.equal(unlockProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: f.run }), true);
  assert.deepEqual(f.calls[0].args, ['unlock-keychain', '-p', password.trim(), profileKeychainPaths(f.home, 'agy2').keychain]);
  const failing = () => { throw new Error('denied'); };
  assert.equal(unlockProfileKeychain(f.home, 'agy2', { platform: 'darwin', run: failing }), false);
  assert.equal(unlockProfileKeychain(f.home, 'agy2', { platform: 'linux', run: f.run }), false);
});
