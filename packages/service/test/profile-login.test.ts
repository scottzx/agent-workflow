import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keychainPayload, loginProfileWithRefreshToken, oauthClientsFromEnv } from '../src/profile-login.js';

const HOME = mkdtempSync(join(tmpdir(), 'acp-profile-login-'));

function decode(value: string): Record<string, any> {
  assert.ok(value.startsWith('go-keyring-base64:'));
  return JSON.parse(Buffer.from(value.slice('go-keyring-base64:'.length), 'base64').toString('utf8'));
}

test('the payload matches what agy reads from the keychain', () => {
  const value = keychainPayload({
    accessToken: 'access',
    refreshToken: '1//refresh',
    idToken: 'id.token.value',
    email: 'a@example.com',
    expiresIn: 3599,
    now: Date.parse('2026-11-28T00:00:00.000Z'),
  });
  const payload = decode(value);
  assert.equal(payload.token.access_token, 'access');
  assert.equal(payload.token.token_type, 'Bearer');
  assert.equal(payload.token.refresh_token, '1//refresh');
  assert.equal(payload.token.expires_in, 3599);
  assert.equal(payload.token.expiry, '2026-11-28T00:59:59.000000Z');
  assert.equal(payload.auth_method, 'consumer');
  assert.equal(payload.id_token_email, 'a@example.com');
  assert.equal(payload.id_token, 'id.token.value');
});

test('a valid refresh token is exchanged and written into the profile keychain', async t => {
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const calls: string[][] = [];
  const result = await loginProfileWithRefreshToken({
    home: HOME,
    id: 'agy2',
    refreshToken: '1//old',
    oauthClients: [{ id: 'test-client.apps.googleusercontent.com', secret: 'test-secret' }],
    keychainPassword: () => 'secret',
    run: args => { calls.push(args); return ''; },
    fetchImpl: (async () => new Response(JSON.stringify({
      access_token: 'access-2',
      refresh_token: '1//new',
      id_token: `x.${Buffer.from(JSON.stringify({ email: 'b@example.com' })).toString('base64url')}.y`,
      expires_in: 3599,
    }), { status: 200 })) as typeof fetch,
  });
  assert.equal(result.email, 'b@example.com');
  assert.equal(result.rotated, true);
  const add = calls.find(args => args[0] === 'add-generic-password');
  assert.ok(add, 'keychain write expected');
  assert.equal(add?.[add.indexOf('-s') + 1], 'gemini');
  assert.equal(add?.[add.indexOf('-a') + 1], 'antigravity');
  const payload = decode(add?.[add.indexOf('-w') + 1] as string);
  assert.equal(payload.token.refresh_token, '1//new', 'rotated token must be persisted');
  assert.equal(payload.id_token_email, 'b@example.com');
});

test('an invalid_grant explains the browser fallback instead of blaming the network', async t => {
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  await assert.rejects(loginProfileWithRefreshToken({
    home: HOME,
    id: 'agy3',
    refreshToken: '1//dead',
    oauthClients: [{ id: 'test-client.apps.googleusercontent.com', secret: 'test-secret' }],
    keychainPassword: () => 'secret',
    run: () => '',
    fetchImpl: (async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as typeof fetch,
  }), /invalid_grant/);
});

test('the OAuth clients come from ACP_OAUTH_CLIENTS, never from the source tree', () => {
  assert.deepEqual(oauthClientsFromEnv({}), []);
  assert.deepEqual(
    oauthClientsFromEnv({ ACP_OAUTH_CLIENTS: JSON.stringify([{ id: 'a.apps.googleusercontent.com', secret: 's1' }]) }),
    [{ id: 'a.apps.googleusercontent.com', secret: 's1' }],
  );
  assert.throws(() => oauthClientsFromEnv({ ACP_OAUTH_CLIENTS: 'not json' }), /JSON array/);
  assert.throws(() => oauthClientsFromEnv({ ACP_OAUTH_CLIENTS: '[]' }), /at least one/);
  assert.throws(() => oauthClientsFromEnv({ ACP_OAUTH_CLIENTS: '[{"id":"only-id"}]' }), /at least one/);
});

test('a login without ACP_OAUTH_CLIENTS fails closed before any network call', async () => {
  const previous = process.env.ACP_OAUTH_CLIENTS;
  delete process.env.ACP_OAUTH_CLIENTS;
  try {
    let called = false;
    await assert.rejects(loginProfileWithRefreshToken({
      home: HOME,
      id: 'agy4',
      refreshToken: '1//x',
      keychainPassword: () => 'secret',
      run: () => '',
      fetchImpl: (async () => { called = true; return new Response('{}', { status: 200 }); }) as typeof fetch,
    }), /ACP_OAUTH_CLIENTS/);
    assert.equal(called, false, 'no OAuth request may be attempted without a configured client');
  } finally {
    if (previous === undefined) delete process.env.ACP_OAUTH_CLIENTS;
    else process.env.ACP_OAUTH_CLIENTS = previous;
  }
});
