/**
 * `acp-service presets …` — control which discovered ACP Agents get a new-session preset.
 *
 * The set lives in `<DSH_HOME>/plugins/1agents-acp/preset-visibility.json`, which the
 * running `oneagents-acp` plugin polls once a second: hide or show an Agent here and a
 * new session's preset picker follows within a second, with no patch edit and no restart.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeHiddenAgents,
  presetVisibilityFile,
  readPresetVisibility,
  writePresetVisibility,
} from '@1agents/acp-service/preset-visibility';

interface AgentEntry {
  id: string;
  label: string;
}

const SERVICE_URL = (): string =>
  (process.env.ACP_SERVICE_URL?.trim() || 'http://127.0.0.1:36812').replace(/\/+$/, '');

function visibilityFile(): string {
  const explicit = process.env.ACP_PRESET_VISIBILITY_FILE?.trim();
  if (explicit) return explicit;
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return presetVisibilityFile(home);
}

/** Installed Agents come from the service, so this command never invents ids. */
async function installedAgents(serviceUrl: string): Promise<AgentEntry[]> {
  let body: unknown;
  try {
    const response = await fetch(new URL('/agents', serviceUrl), { signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    body = await response.json();
  } catch (error) {
    throw new Error(`无法读取 ACP 服务 ${serviceUrl}/agents：${(error as Error).message}（用 --service-url 指定地址）`);
  }
  const agents = (body as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) throw new Error(`${serviceUrl}/agents 未返回 agents 数组`);
  return agents
    .map(entry => entry as { id?: unknown; label?: unknown; chat_ready?: unknown })
    .filter(entry => typeof entry.id === 'string' && (entry.chat_ready === undefined || entry.chat_ready === true))
    .map(entry => ({ id: entry.id as string, label: typeof entry.label === 'string' ? entry.label : String(entry.id) }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

function currentHidden(file: string): string[] {
  if (!existsSync(file)) return [];
  return readPresetVisibility(file) ?? [];
}

function printTable(agents: AgentEntry[], hidden: readonly string[]): void {
  const hiddenSet = new Set(hidden);
  const width = Math.max(...agents.map(agent => agent.id.length), 4);
  for (const agent of agents) {
    const visible = !hiddenSet.has(agent.id);
    console.log(`${visible ? '✔ 显示' : '✘ 隐藏'}  ${agent.id.padEnd(width)}  ${agent.label}`);
  }
  const shown = agents.filter(agent => !hiddenSet.has(agent.id)).length;
  console.log('');
  console.log(`${agents.length} 个 Agent：显示 ${shown} 个，隐藏 ${agents.length - shown} 个。`);
}

function usage(): string {
  return `用法: acp-service presets <子命令> [选项]

  list                列出已安装 Agent 及其预设可见性
  hide <id...>        隐藏指定 Agent 的预设（新会话下拉框里不再出现）
  show <id...>        恢复显示指定 Agent 的预设
  only <id...>        只保留这些 Agent 的预设，其余全部隐藏
  reset               恢复显示全部预设

选项:
  --service-url <url>  ACP 服务地址（默认 http://127.0.0.1:36812，或 ACP_SERVICE_URL）
  --file <path>        可见性文件（默认 <DSH_HOME>/plugins/1agents-acp/preset-visibility.json）

说明: DSH 里的 oneagents-acp 插件每秒轮询该文件，保存后约 1 秒生效，无需重启。
      隐藏只影响新会话的预设列表；已有会话与 A2A 绑定不受影响。
`;
}

function parseOptions(args: string[]): { positional: string[]; serviceUrl: string; file: string } {
  const positional: string[] = [];
  let serviceUrl = SERVICE_URL();
  let file = visibilityFile();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--service-url') {
      const value = args[++index]?.trim();
      if (!value) throw new Error('--service-url 需要一个地址');
      serviceUrl = value.replace(/\/+$/, '');
    } else if (arg === '--file') {
      const value = args[++index]?.trim();
      if (!value) throw new Error('--file 需要一个路径');
      file = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, serviceUrl, file };
}

export async function runPresetsCli(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  const { positional, serviceUrl, file } = parseOptions(rest);
  const agents = await installedAgents(serviceUrl);
  const known = new Map(agents.map(agent => [agent.id, agent]));
  const hidden = new Set(currentHidden(file));
  const requireIds = (): string[] => {
    if (positional.length === 0) throw new Error(`${command} 至少需要一个 Agent id`);
    for (const id of positional) {
      if (!known.has(id)) {
        throw new Error(`未知 Agent id：${id}（已安装：${[...known.keys()].sort().join(', ')}）`);
      }
    }
    return positional;
  };

  switch (command) {
    case 'list':
      printTable(agents, [...hidden]);
      console.log(`文件: ${file}`);
      return;
    case 'hide':
      for (const id of requireIds()) hidden.add(id);
      break;
    case 'show':
      for (const id of requireIds()) hidden.delete(id);
      break;
    case 'only': {
      const keep = new Set(requireIds());
      for (const agent of agents) {
        if (keep.has(agent.id)) hidden.delete(agent.id);
        else hidden.add(agent.id);
      }
      break;
    }
    case 'reset':
      hidden.clear();
      break;
    default:
      console.error(`未知的 presets 子命令：${command}`);
      console.log(usage());
      process.exitCode = 1;
      return;
  }

  writePresetVisibility(file, [...hidden]);
  printTable(agents, [...hidden]);
  console.log(`已写入 ${file}；DSH 插件约 1 秒内热更新，无需重启。`);
}

/** Read-back helper used by tests and by `list` on a machine without a running service. */
export function readVisibilityForTest(file: string): string[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { hidden?: unknown };
  return normalizeHiddenAgents(parsed.hidden);
}
