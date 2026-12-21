/**
 * The macOS keychain that holds one Agent profile's credentials.
 *
 * `agy` (and any CLI that resolves its keychain through `HOME`) reads credentials
 * with `security find-generic-password`, which searches the keychain list of that
 * home. Two accounts therefore need two keychains, and the profile keychain must
 * carry a name of its own: a keychain file called `login.keychain-db` is resolved by
 * name to the user's real login keychain, so creating, unlocking or writing it from
 * a profile home silently fails with "Unable to obtain authorization".
 *
 * The file is created and unlocked from the real home context (where `security` is
 * authorized), while the search list is seeded inside the profile home. After a
 * reboot the keychain starts locked again, so sessions unlock it before spawning.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export interface ProfileKeychainPaths {
  /** `<home>/Library/Keychains/acp-<id>.keychain-db` */
  keychain: string;
  /** `<home>/.secrets/keychain.pass`, mode 0600. */
  passwordFile: string;
}

export interface KeychainOptions {
  platform?: NodeJS.Platform;
  /** Injected for tests; runs `security` and returns stdout. */
  run?: (args: string[], env?: NodeJS.ProcessEnv) => string;
  /** Real home that owns the process; the profile home is the child's HOME. */
  realHome?: string;
}

const SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain';
const GEMINI_SERVICE = 'gemini';
const GEMINI_ACCOUNT = 'antigravity';

export function profileKeychainPaths(home: string, id: string): ProfileKeychainPaths {
  return {
    keychain: join(home, 'Library', 'Keychains', `acp-${id}.keychain-db`),
    passwordFile: join(home, '.secrets', 'keychain.pass'),
  };
}

function defaultRun(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('security', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

function readPassword(paths: ProfileKeychainPaths): string {
  if (existsSync(paths.passwordFile)) {
    const existing = readFileSync(paths.passwordFile, 'utf8').trim();
    if (existing) return existing;
  }
  const password = randomBytes(16).toString('hex');
  mkdirSync(join(paths.passwordFile, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(paths.passwordFile, password, { mode: 0o600 });
  return password;
}

/** Copies a `<service>/<account>` item between keychains (`security` keeps the value opaque). */
function copyKeychainItem(
  run: (args: string[], env?: NodeJS.ProcessEnv) => string,
  from: string,
  to: string,
): boolean {
  let value: string;
  try {
    value = run(['find-generic-password', '-s', GEMINI_SERVICE, '-a', GEMINI_ACCOUNT, '-w', from]);
  } catch {
    return false;
  }
  if (!value) return false;
  try { run(['delete-generic-password', '-s', GEMINI_SERVICE, '-a', GEMINI_ACCOUNT, to]); } catch { /* empty */ }
  run(['add-generic-password', '-U', '-A', '-s', GEMINI_SERVICE, '-a', GEMINI_ACCOUNT, '-w', value, to]);
  return true;
}

/**
 * Prepares (or repairs) the keychain for one profile home. Idempotent: an existing
 * keychain keeps its items, a missing password file is regenerated only when the
 * keychain itself is missing.
 */
export function ensureProfileKeychain(home: string, id: string, options: KeychainOptions = {}): string[] {
  if ((options.platform ?? process.platform) !== 'darwin') return ['跳过 keychain：仅准备目录（非 macOS）。'];
  const run = options.run ?? defaultRun;
  const paths = profileKeychainPaths(home, id);
  const notes: string[] = [];
  mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true });
  // `security list-keychains` only persists the search list when this directory exists.
  mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true });

  const legacy = join(home, 'Library', 'Keychains', 'login.keychain-db');
  const hadLegacy = existsSync(legacy);
  const password = readPassword(paths);
  if (!existsSync(paths.keychain)) {
    run(['create-keychain', '-p', password, paths.keychain]);
    notes.push(`已创建独立 keychain: ${paths.keychain}`);
  }
  try { run(['unlock-keychain', '-p', password, paths.keychain]); } catch { /* reported by the probe */ }

  if (hadLegacy) {
    // Older setups used `login.keychain-db`, which macOS resolves to the real login
    // keychain and leaves unusable here; migrate its item, then drop the file.
    const migrated = copyKeychainItem(run, legacy, paths.keychain);
    try { rmSync(legacy, { force: true }); } catch { /* best effort */ }
    notes.push(migrated ? '已把旧 login.keychain-db 的凭据迁入新 keychain 并移除旧文件。' : '已移除不可用的旧 login.keychain-db。');
  }

  // No idle timeout: a background Agent session must not lose its keychain after 5 minutes.
  try { run(['set-keychain-settings', paths.keychain]); } catch { /* verified by the probe */ }
  try {
    run(['list-keychains', '-d', 'user', '-s', paths.keychain, SYSTEM_KEYCHAIN], { HOME: home });
  } catch (error) {
    notes.push(`警告：写入 profile HOME 的 keychain 搜索列表失败（${(error as Error).message.split('\n')[0]}）。`);
  }
  // Callers of SecKeychainCopyDefault() (for example Chrome Safe Storage and `gh auth login`)
  // require a default keychain in the profile HOME; the search list alone is not enough.
  try {
    run(['default-keychain', '-d', 'user', '-s', paths.keychain], { HOME: home });
  } catch (error) {
    notes.push(`警告：设置 profile HOME 的默认 keychain 失败（${(error as Error).message.split('\n')[0]}）。`);
  }

  const probe = `acp-profile-probe-${id}`;
  try {
    run(['add-generic-password', '-U', '-A', '-s', probe, '-a', id, '-w', 'ok', paths.keychain]);
    run(['find-generic-password', '-s', probe, '-a', id, paths.keychain], { HOME: home });
    run(['delete-generic-password', '-s', probe, '-a', id, paths.keychain]);
    notes.push('keychain 校验通过（凭据会写在这个独立 keychain 里）。');
  } catch (error) {
    notes.push(`警告：keychain 校验失败（${(error as Error).message.split('\n')[0]}）。`);
  }
  return notes;
}

/**
 * Unlocks the profile keychain for a session spawn. Best effort: a profile without a
 * keychain file (file-based CLIs) or a non-macOS host is a no-op.
 */
export function unlockProfileKeychain(home: string, id: string, options: KeychainOptions = {}): boolean {
  if ((options.platform ?? process.platform) !== 'darwin') return false;
  const paths = profileKeychainPaths(home, id);
  if (!existsSync(paths.keychain) || !existsSync(paths.passwordFile)) return false;
  const password = readFileSync(paths.passwordFile, 'utf8').trim();
  if (!password) return false;
  try {
    (options.run ?? defaultRun)(['unlock-keychain', '-p', password, paths.keychain]);
    return true;
  } catch {
    return false;
  }
}
