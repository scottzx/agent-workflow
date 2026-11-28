/**
 * `acp-service profile …` — declare, prepare and inspect session-level Agent profiles.
 *
 * `add` writes the declaration, creates the isolated home (and its macOS keychain),
 * links the developer dotfiles, and hides the new preset so a half-prepared account never
 * shows up in the new-session picker. `login` attaches an existing account without the
 * browser flow; `remove --purge` deletes the environment again.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { discoverAgents } from '../src/catalog.js';
import { defaultAgentProfilesFile, loadAgentProfiles, profileEnvironment, type AgentProfile } from '../src/agent-profiles.js';
import { addProfileDeclaration, defaultProfileHome, removeProfileDeclaration } from '../src/profile-admin.js';
import { ensureProfileKeychain, profileKeychainPaths } from '../src/profile-keychain.js';
import { loginProfileWithRefreshToken } from '../src/profile-login.js';
import { presetVisibilityFile, readPresetVisibility, writePresetVisibility } from '@1agents/acp-service/preset-visibility';

const SHARED_DOTFILES = ['.gitconfig', '.gitignore', '.config', '.ssh', '.npmrc', '.netrc', '.local', '.cache'];

function usage(bin: string): string {
  return `用法: ${bin} profile <子命令>

  list                       列出已配置 profile（含邮箱、可见性、就绪状态）
  add <id> --agent <agent>   新增 profile：写声明、建隔离 HOME/keychain、默认隐藏其 preset
      [--label <文本>]       新会话里显示的名字（默认 "<agent> · <id>"）
      [--home <路径>]        自定义隔离 HOME（默认 ~/.1agents/acp-profiles/<id>）
      [--no-keychain]        不建 macOS keychain（文件型凭据的 CLI，如 codex）
      [--visible]            添加后立即在新建会话里显示（默认隐藏）
      [--rt <文件>]          同时用 refresh token 登录，免浏览器
  login <id> --rt <文件>     用 refresh token 给已有 profile 接入账号
  show <id>                  显示一个 profile 的解析结果
  init <id>                  只准备/修复环境目录与 keychain，不动声明
  remove <id> [--purge] [--yes]  删除声明；--purge 连带删除 HOME 与凭据（需 --yes）
  path                       打印 profile 配置文件位置

Profile 让同一个原生 ACP CLI 承载多个账号：第一个账号直接用内置 Agent 名，
附加账号从 agy2 起编号；会话使用 profile id，服务端只给该子进程注入它的 HOME 等环境变量。
`;
}

function profilesFile(): string {
  return defaultAgentProfilesFile();
}

function visibilityFile(): string {
  return presetVisibilityFile(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'));
}

function requireProfile(id: string): AgentProfile {
  const set = loadAgentProfiles({ file: profilesFile() });
  const profile = set.byId.get(id);
  if (!profile) {
    const known = set.profiles.map(item => item.id).join(', ') || '(none)';
    throw new Error(`未知 profile "${id}"（${set.file}）；已配置：${known}`);
  }
  return profile;
}

function hiddenIds(): string[] {
  const file = visibilityFile();
  try {
    return readPresetVisibility(file) ?? [];
  } catch {
    return [];
  }
}

function setHidden(id: string, hidden: boolean): void {
  const file = visibilityFile();
  const current = new Set(hiddenIds());
  if (hidden) current.add(id); else current.delete(id);
  writePresetVisibility(file, [...current]);
}

function keychainEmail(home: string, id: string): string | undefined {
  if (platform() !== 'darwin') return undefined;
  const paths = profileKeychainPaths(home, id);
  if (!existsSync(paths.keychain)) return undefined;
  try {
    const raw = execFileSync('security', ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w', paths.keychain], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const payload = JSON.parse(Buffer.from(raw.replace(/^go-keyring-base64:/, ''), 'base64').toString('utf8'));
    return typeof payload.id_token_email === 'string' ? payload.id_token_email : undefined;
  } catch {
    return undefined;
  }
}

function printList(): void {
  const set = loadAgentProfiles({ file: profilesFile() });
  const discovered = new Map(
    discoverAgents({ profiles: set.profiles }).map(agent => [agent.id, agent]),
  );
  const hidden = new Set(hiddenIds());
  console.log(`配置文件: ${set.file}`);
  console.log(`可见性:  ${visibilityFile()}`);
  if (set.profiles.length === 0) {
    console.log('尚未配置 profile。用 profile add <id> --agent <agent> 新增（第一个账号用内置 Agent 名即可，无需 profile）。');
    return;
  }
  for (const profile of set.profiles) {
    const status = discovered.get(profile.id);
    const ready = status?.chat_ready ? 'ready' : 'not-ready';
    const email = profile.home ? keychainEmail(profile.home, profile.id) ?? '(未登录)' : '(继承真实 HOME)';
    const visibility = hidden.has(profile.id) ? 'hidden' : 'visible';
    console.log(`${profile.id}\t${profile.label}\t${profile.agent}\t${ready}\t${visibility}\t${email}\t${profile.home ?? '(inherited)'}`);
  }
}

function printShow(id: string): void {
  const profile = requireProfile(id);
  console.log(JSON.stringify({
    id: profile.id,
    label: profile.label,
    agent: profile.agent,
    home: profile.home ?? null,
    env: profileEnvironment(profile),
    hidden: hiddenIds().includes(profile.id),
    email: profile.home ? keychainEmail(profile.home, profile.id) ?? null : null,
  }, null, 2));
}

function linkDotfiles(home: string): string[] {
  const notes: string[] = [];
  const realHome = process.env.HOME?.trim() || homedir();
  for (const name of SHARED_DOTFILES) {
    const source = join(realHome, name);
    const target = join(home, name);
    if (!existsSync(source) || existsSync(target)) continue;
    try {
      symlinkSync(source, target);
    } catch {
      // A concurrent init may have created it; the link is not required for correctness.
    }
    notes.push(`链接 ${name} -> ${source}`);
  }
  return notes;
}

interface AddOptions {
  agent?: string;
  label?: string;
  home?: string;
  noKeychain: boolean;
  visible: boolean;
  refreshTokenFile?: string;
}

function parseAddArgs(args: string[]): AddOptions {
  const options: AddOptions = { noKeychain: false, visible: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--agent') options.agent = args[++index]?.trim();
    else if (arg === '--label') options.label = args[++index]?.trim();
    else if (arg === '--home') options.home = args[++index]?.trim();
    else if (arg === '--no-keychain') options.noKeychain = true;
    else if (arg === '--visible') options.visible = true;
    else if (arg === '--rt' || arg === '--token') options.refreshTokenFile = args[++index]?.trim();
    else if (arg.startsWith('-')) throw new Error(`未知选项：${arg}`);
    else throw new Error(`多余的参数：${arg}`);
  }
  if (!options.agent) throw new Error('profile add 需要 --agent <agent>');
  return options;
}

function readToken(file: string): string {
  const token = readFileSync(resolve(file), 'utf8').trim();
  if (!token.startsWith('1//')) throw new Error(`${file} 里不像 Google refresh token（应以 1// 开头）`);
  return token;
}

async function addProfile(id: string, args: string[]): Promise<void> {
  const options = parseAddArgs(args);
  const home = resolve(options.home ?? defaultProfileHome(id, homedir()));
  const declaration = addProfileDeclaration(profilesFile(), {
    id,
    agent: options.agent as string,
    ...(options.label ? { label: options.label } : {}),
    home,
  });
  if (declaration.existing) {
    console.log(`Profile ${id} 已存在，保持原样。`);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const notes = [
    ...(options.noKeychain ? [] : ensureProfileKeychain(home, id)),
    ...linkDotfiles(home),
  ];
  // A freshly added account is usually not logged in yet: keep it out of the picker
  // until `profile login` (or the browser flow) has produced credentials.
  setHidden(id, !options.visible);

  console.log(`Profile ${id} (${options.agent}) → ${home}`);
  for (const note of notes) console.log(`  - ${note}`);
  const paths = profileKeychainPaths(home, id);
  if (!options.noKeychain && platform() === 'darwin') {
    console.log(`  keychain: ${paths.keychain}`);
    console.log(`  口令文件: ${paths.passwordFile}（0600，会话启动前自动解锁）`);
  }

  if (options.refreshTokenFile) {
    const result = await loginProfileWithRefreshToken({ home, id, refreshToken: readToken(options.refreshTokenFile) });
    console.log(`  已登录: ${result.email ?? '(未取到邮箱)'}，到期 ${result.expiry}${result.rotated ? '（refresh token 已轮换并写回）' : ''}`);
    if (!options.visible) console.log(`  该 preset 仍为隐藏；用 acp-service presets show ${id} 让它出现在新建会话里。`);
    return;
  }
  console.log('');
  console.log(`下一步（二选一）：`);
  console.log(`  浏览器登录: HOME='${home}' agy`);
  console.log(`  或 RT 接入: acp-service profile login ${id} --rt <token-file>`);
  console.log(`登录完成后: acp-service presets show ${id}   # 让它出现在新建会话下拉框`);
}

async function loginProfile(id: string, args: string[]): Promise<void> {
  const profile = requireProfile(id);
  if (!profile.home) throw new Error(`Profile ${id} 没有隔离 HOME，无法单独登录`);
  const index = args.findIndex(arg => arg === '--rt' || arg === '--token');
  const file = index >= 0 ? args[index + 1]?.trim() : undefined;
  if (!file) throw new Error('profile login 需要 --rt <token-file>');
  const result = await loginProfileWithRefreshToken({ home: profile.home, id, refreshToken: readToken(file) });
  console.log(`已登录 ${id}: ${result.email ?? '(未取到邮箱)'}，到期 ${result.expiry}`);
  if (result.rotated) console.log('refresh token 已轮换并写回 keychain；原值不再可用。');
  console.log(`keychain: ${result.keychain}`);
  if (hiddenIds().includes(id)) console.log(`提示：该 preset 仍隐藏；用 acp-service presets show ${id} 显示。`);
}

function removeProfile(id: string, args: string[]): void {
  const purge = args.includes('--purge');
  const confirmed = args.includes('--yes');
  if (purge && !confirmed) throw new Error('--purge 会删除 HOME 与凭据，需同时传 --yes 确认');
  const profile = requireProfile(id);
  const declaration = removeProfileDeclaration(profilesFile(), id);
  setHidden(id, false);
  if (!declaration.removed) {
    console.log(`Profile ${id} 未在声明中，已仅清理可见性记录。`);
  } else {
    console.log(`已从 ${declaration.file} 移除 profile ${id} 的声明。`);
  }
  if (!purge) {
    console.log(`环境目录保留：${profile.home ?? '(inherited)'}；如需删除用 --purge --yes。`);
    return;
  }
  if (profile.home && existsSync(profile.home)) {
    rmSync(profile.home, { recursive: true, force: true });
    console.log(`已删除环境目录：${profile.home}`);
  }
}

export async function runProfileCli(args: string[]): Promise<void> {
  const [command, id, ...rest] = args;
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        console.log(usage('acp-service'));
        return;
      case 'path':
        console.log(profilesFile());
        return;
      case 'list':
        printList();
        return;
      case 'show':
        if (!id) throw new Error('profile show <id> 需要一个 profile id');
        printShow(id);
        return;
      case 'add':
        if (!id) throw new Error('profile add <id> --agent <agent>');
        await addProfile(id, rest);
        return;
      case 'login':
        if (!id) throw new Error('profile login <id> --rt <token-file>');
        await loginProfile(id, rest);
        return;
      case 'init': {
        if (!id) throw new Error('profile init <id> 需要一个 profile id');
        const profile = requireProfile(id);
        if (!profile.home) throw new Error(`Profile ${id} 没有 home；请先设置隔离 HOME`);
        mkdirSync(profile.home, { recursive: true, mode: 0o700 });
        const notes = [...ensureProfileKeychain(profile.home, profile.id), ...linkDotfiles(profile.home)];
        console.log(`Profile ${id} (${profile.agent}) 已准备: ${profile.home}`);
        for (const note of notes) console.log(`  - ${note}`);
        console.log('');
        console.log('首次登录（浏览器 OAuth 会写回这个 HOME 的 keychain）:');
        console.log(`  HOME='${profile.home}' ${profile.agent === 'antigravity' ? 'agy' : profile.agent}`);
        return;
      }
      case 'remove':
        if (!id) throw new Error('profile remove <id> [--purge] [--yes]');
        removeProfile(id, rest);
        return;
      default:
        console.error(`未知的 profile 子命令：${command}`);
        console.log(usage('acp-service'));
        process.exitCode = 1;
    }
  } catch (error) {
    console.error(`profile ${command ?? ''}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
