/**
 * `acp-service profile login <id> --rt <file>`: turn a Google refresh token into the
 * keychain payload `agy` expects, inside that profile's isolated keychain.
 *
 * The browser flow remains the default, but an existing account can be attached without
 * one. The refresh may rotate the token; the rotated value is written back, never the
 * stale one, and nothing is printed except the account e-mail and expiry.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { profileKeychainPaths } from './profile-keychain.js';

/**
 * `acp-service profile login` redeems a refresh token against the OAuth clients `agy`
 * itself ships with. Those client ids and secrets are never stored in this repository:
 * pass them through the environment instead.
 *
 *   ACP_OAUTH_CLIENTS='[{"id":"...apps.googleusercontent.com","secret":"..."}]'
 *
 * The first entry that accepts the token wins, so the order is the caller's to choose.
 */
export function oauthClientsFromEnv(env: NodeJS.ProcessEnv = process.env): ReadonlyArray<{ id: string; secret: string }> {
  const raw = env.ACP_OAUTH_CLIENTS?.trim();
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('ACP_OAUTH_CLIENTS must be a JSON array of {"id","secret"} objects'); }
  if (!Array.isArray(parsed)) throw new Error('ACP_OAUTH_CLIENTS must be a JSON array of {"id","secret"} objects');
  const clients: Array<{ id: string; secret: string }> = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const id = (entry as { id?: unknown }).id;
    const secret = (entry as { secret?: unknown }).secret;
    if (typeof id !== 'string' || !id.trim() || typeof secret !== 'string' || !secret.trim()) continue;
    clients.push({ id: id.trim(), secret: secret.trim() });
  }
  if (clients.length === 0) throw new Error('ACP_OAUTH_CLIENTS must contain at least one {"id","secret"} entry');
  return clients;
}

export interface ProfileLoginOptions {
  home: string;
  id: string;
  refreshToken: string;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  /** Injected for tests; defaults to the real `security` helper. */
  run?: (args: string[]) => string;
  /** Returns the keychain password; defaults to reading `.secrets/keychain.pass`. */
  keychainPassword?: (paths: ReturnType<typeof profileKeychainPaths>) => string;
  /** OAuth clients to try; defaults to `oauthClientsFromEnv()` reading `ACP_OAUTH_CLIENTS`. */
  oauthClients?: ReadonlyArray<{ id: string; secret: string }>;
}

export interface ProfileLoginResult {
  email?: string;
  expiry: string;
  rotated: boolean;
  keychain: string;
}

function defaultRun(args: string[]): string {
  return execFileSync('security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function readPassword(paths: ReturnType<typeof profileKeychainPaths>): string {
  if (!existsSync(paths.passwordFile)) {
    throw new Error(`缺少 keychain 口令文件 ${paths.passwordFile}；先运行 acp-service profile init ${paths.keychain.split('/acp-').pop()?.replace('.keychain-db', '')}`);
  }
  const password = readFileSync(paths.passwordFile, 'utf8').trim();
  if (!password) throw new Error(`keychain 口令文件为空：${paths.passwordFile}`);
  return password;
}

/** Builds exactly the payload `agy` reads: token details, auth method and identity. */
export function keychainPayload(options: {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  email?: string;
  expiresIn: number;
  now?: number;
}): string {
  const expiry = new Date((options.now ?? Date.now()) + options.expiresIn * 1000)
    .toISOString()
    .replace(/\.(\d{3})Z$/, '.$1000Z');
  const payload = {
    token: {
      access_token: options.accessToken,
      token_type: 'Bearer',
      refresh_token: options.refreshToken,
      expiry,
      expires_in: options.expiresIn,
    },
    auth_method: 'consumer',
    ...(options.email ? { id_token_email: options.email } : {}),
    ...(options.idToken ? { id_token: options.idToken } : {}),
  };
  return `go-keyring-base64:${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
}

export async function loginProfileWithRefreshToken(options: ProfileLoginOptions): Promise<ProfileLoginResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const run = options.run ?? defaultRun;
  const paths = profileKeychainPaths(options.home, options.id);
  const password = (options.keychainPassword ?? readPassword)(paths);

  const clients = options.oauthClients ?? oauthClientsFromEnv();
  if (clients.length === 0) {
    throw new Error('缺少 OAuth 客户端配置：请通过环境变量 ACP_OAUTH_CLIENTS 传入 agy 自带的 {"id","secret"} 列表后再执行 profile login');
  }
  let response: { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; scope?: string; error?: string } | undefined;
  const failures: string[] = [];
  for (const client of clients) {
    const body = new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      grant_type: 'refresh_token',
      refresh_token: options.refreshToken,
    });
    const result = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await result.json().catch(() => ({}))) as Record<string, unknown>;
    if (result.ok && typeof json.access_token === 'string') {
      response = json as typeof response;
      break;
    }
    failures.push(String(json.error ?? `HTTP ${result.status}`));
  }
  if (!response) {
    const rotated = failures.some(reason => reason === 'invalid_grant');
    throw new Error(
      rotated
        ? `refresh token 无效或已被撤销（invalid_grant）；改用浏览器登录：HOME=${options.home} agy`
        : `refresh token 兑换失败：${failures.join(' / ')}`,
    );
  }

  let email: string | undefined;
  if (response.id_token) {
    try {
      const claims = JSON.parse(Buffer.from(response.id_token.split('.')[1], 'base64url').toString('utf8')) as { email?: string };
      email = claims.email;
    } catch { /* identity is optional */ }
  }
  const expiresIn = Number(response.expires_in) || 3599;
  const value = keychainPayload({
    accessToken: response.access_token as string,
    refreshToken: response.refresh_token || options.refreshToken,
    ...(response.id_token ? { idToken: response.id_token } : {}),
    ...(email ? { email } : {}),
    expiresIn,
  });

  try { run(['unlock-keychain', '-p', password, paths.keychain]); } catch { /* reported by the write below */ }
  try { run(['delete-generic-password', '-s', 'gemini', '-a', 'antigravity', paths.keychain]); } catch { /* first login */ }
  run(['add-generic-password', '-U', '-A', '-s', 'gemini', '-a', 'antigravity', '-w', value, paths.keychain]);

  return {
    ...(email ? { email } : {}),
    expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
    rotated: Boolean(response.refresh_token && response.refresh_token !== options.refreshToken),
    keychain: paths.keychain,
  };
}
