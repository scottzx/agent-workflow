#!/usr/bin/env node
/**
 * `acp-service skill status|install|uninstall` — fan the bundled `acp-service` skill out to every
 * mainstream agent on this host (plus each ACP isolated profile), or report and remove those entries.
 *
 * `runSkillCli` never kills the process: an unknown flag, an unsupported `--mode`/`--agent` or a
 * missing flag value throws one clear Error. `bin/acp-service.ts` turns that into a single stderr
 * line and exit code 1, and a test can simply `assert.rejects`. `--dry-run` is the only way to see
 * the plan without touching the filesystem.
 *
 * A run that only *refused* something is not an error, but it must not look like success either:
 * after printing the full report, `install`/`uninstall` set `process.exitCode = 1` when any target
 * came back `blocked` (except under `--dry-run`), so `acp-service skill install && …` does not
 * continue on top of an untouched foreign directory.
 */
import {
  ACP_SKILL_AGENTS,
  acpSkillStatus,
  bundledAcpSkillDir,
  installAcpSkill,
  isAcpSkillAgent,
  uninstallAcpSkill,
  type AcpSkillAgent,
  type AcpSkillInstallMode,
  type AcpSkillTargetOptions,
} from '../src/skill-install.js';

export interface SkillCliIo {
  log: (line: string) => void;
  error: (line: string) => void;
}

const HELP = `用法: acp-service skill <status|install|uninstall> [选项]

把内置 acp-service 技能同步到本机各主流智能体的全局技能目录（默认软链，npm 升级后自动生效），
同时覆盖 ~/.1agents/acp-profiles/<name>（ACP 隔离 profile）各自的 .agents/skills。

子命令:
  status                    只读列出每个目标的当前状态
  install                   安装或更新（默认 --mode link）
  uninstall                 只删除本安装器创建的条目

选项:
  --agent <a,b>             只处理指定智能体：${ACP_SKILL_AGENTS.join(',')}
  --mode link|copy          link（默认）软链到当前包；copy 复制快照并写标记文件
  --force                   替换/删除不归本安装器管理的同名条目（默认拒绝）
  --dry-run                 只报告计划，不写入或删除任何文件系统条目
  --home <dir>              指定基准 home（默认当前用户 home；测试与隔离环境用）
  --no-profiles             跳过 ~/.1agents/acp-profiles/* 自动发现
  --json                    以 JSON 输出结果
  -h, --help                显示本帮助

退出码:
  0  全部成功（含 unchanged / skipped / absent），或 --dry-run 的计划
  1  参数错误；或 install / uninstall 有目标被拒绝（blocked）且未加 --dry-run
     （报告仍完整输出，脚本据此判断「没装成」而不是成功）

示例:
  acp-service skill status
  acp-service skill install --agent codex,claude --mode copy
  acp-service skill install --dry-run --json
  acp-service skill uninstall --agent agents
`;

class SkillCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillCliError';
  }
}

interface ParsedFlags {
  command: 'status' | 'install' | 'uninstall';
  json: boolean;
  force: boolean;
  dryRun: boolean;
  home?: string;
  agents?: AcpSkillAgent[];
  mode?: AcpSkillInstallMode;
  includeAcpProfiles: boolean;
}

function parseAgents(raw: string): AcpSkillAgent[] {
  const names = raw.split(',').map(part => part.trim()).filter(Boolean);
  if (names.length === 0) throw new SkillCliError('--agent 需要一个非空值，例如 --agent codex,claude');
  const parsed: AcpSkillAgent[] = [];
  for (const name of names) {
    if (!isAcpSkillAgent(name)) {
      throw new SkillCliError(`未知的 --agent "${name}"；可用值：${ACP_SKILL_AGENTS.join(', ')}`);
    }
    if (!parsed.includes(name)) parsed.push(name);
  }
  return parsed;
}

function parseFlags(command: ParsedFlags['command'], args: string[]): ParsedFlags {
  const flags: ParsedFlags = { command, json: false, force: false, dryRun: false, includeAcpProfiles: true };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) throw new SkillCliError(`无法识别的参数 "${arg}"；查看 acp-service skill --help`);
    if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--force') {
      if (command === 'status') throw new SkillCliError('status 是只读命令，不接受 --force');
      flags.force = true;
    } else if (arg === '--dry-run') {
      if (command === 'status') throw new SkillCliError('status 是只读命令，不接受 --dry-run');
      flags.dryRun = true;
    } else if (arg === '--no-profiles') {
      flags.includeAcpProfiles = false;
    } else if (arg === '--agent' || arg === '--mode' || arg === '--home') {
      const value = args[++i];
      if (value === undefined || value.startsWith('-') || value.trim() === '') {
        throw new SkillCliError(`${arg} 需要一个值`);
      }
      if (arg === '--agent') {
        flags.agents = parseAgents(value);
      } else if (arg === '--home') {
        flags.home = value;
      } else {
        if (command === 'status') throw new SkillCliError('status 是只读命令，不接受 --mode');
        if (command === 'uninstall') throw new SkillCliError('uninstall 不接受 --mode（只删除条目，不写入新内容）');
        if (value !== 'link' && value !== 'copy') {
          throw new SkillCliError(`无效的 --mode "${value}"；可用值：link, copy`);
        }
        flags.mode = value;
      }
    } else {
      throw new SkillCliError(`无法识别的参数 "${arg}"；查看 acp-service skill --help`);
    }
  }
  return flags;
}

function targetOptions(flags: ParsedFlags): AcpSkillTargetOptions {
  return {
    ...(flags.home === undefined ? {} : { home: flags.home }),
    ...(flags.agents === undefined ? {} : { agents: flags.agents }),
    includeAcpProfiles: flags.includeAcpProfiles,
  };
}

/** One aligned line per entry: `agent[ (profile)] entryPath → note`. */
function line(label: string, entryPath: string, action: string, note: string): string {
  return `  ${label.padEnd(22)} ${action.padEnd(10)} ${entryPath}${note ? `  ${note}` : ''}`;
}

function label(agent: AcpSkillAgent, profile?: string): string {
  return profile ? `${agent} (${profile})` : agent;
}

/**
 * Count the refusals in a report and fail the shell for them. `--dry-run` plans change nothing, so
 * they stay exit code 0; anything else with a `blocked` target is "did not install/remove", which a
 * `skill install && …` chain must not read as success.
 */
function settleExitCode(results: ReadonlyArray<{ action: string }>, dryRun: boolean): { blocked: number; exitCode: number } {
  const blocked = results.filter(result => result.action === 'blocked').length;
  const exitCode = blocked > 0 && !dryRun ? 1 : 0;
  if (exitCode !== 0) process.exitCode = exitCode;
  return { blocked, exitCode };
}

export async function runSkillCli(args: string[], io: SkillCliIo = console): Promise<void> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    io.log(HELP.trimEnd());
    return;
  }
  if (command === '--json') throw new SkillCliError('请先指定子命令：status | install | uninstall');
  if (command !== 'status' && command !== 'install' && command !== 'uninstall') {
    throw new SkillCliError(`未知的 skill 子命令 "${command}"；可用子命令：status | install | uninstall`);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    io.log(HELP.trimEnd());
    return;
  }
  const flags = parseFlags(command, rest);
  const source = bundledAcpSkillDir();

  if (command === 'status') {
    const statuses = acpSkillStatus(targetOptions(flags));
    if (flags.json) {
      io.log(JSON.stringify({ command, source, targets: statuses }, null, 2));
      return;
    }
    io.log(`内置技能源: ${source}`);
    if (statuses.length === 0) {
      io.log('没有匹配的目标（检查 --agent / --no-profiles）。');
      return;
    }
    for (const status of statuses) {
      io.log(line(
        label(status.agent, status.profile),
        status.entryPath,
        status.installed ? '已安装 Agent' : '未安装 Agent',
        status.summary,
      ));
    }
    return;
  }

  if (command === 'install') {
    const mode: AcpSkillInstallMode = flags.mode ?? 'link';
    const results = await installAcpSkill({ ...targetOptions(flags), mode, force: flags.force, dryRun: flags.dryRun });
    const { blocked, exitCode } = settleExitCode(results, flags.dryRun);
    if (flags.json) {
      io.log(JSON.stringify({ command, source, mode, dryRun: flags.dryRun, blocked, exitCode, results }, null, 2));
    } else {
      io.log(`内置技能源: ${source}（mode=${mode}${flags.dryRun ? '，dry-run' : ''}）`);
      if (results.length === 0) {
        io.log('没有匹配的目标（检查 --agent / --no-profiles）。');
      }
      for (const result of results) {
        io.log(line(label(result.agent, result.profile), result.entryPath, result.action, result.note));
      }
      if (blocked > 0) {
        io.log(`\n${blocked} 个目标被拒绝覆盖（原内容未改动）：确认无用后加 --force。`);
        if (exitCode !== 0) io.log('退出码 1：有目标未能安装（不是成功）。');
      }
    }
    return;
  }

  const results = await uninstallAcpSkill({ ...targetOptions(flags), force: flags.force, dryRun: flags.dryRun });
  const { blocked, exitCode } = settleExitCode(results, flags.dryRun);
  if (flags.json) {
    io.log(JSON.stringify({ command, source, dryRun: flags.dryRun, blocked, exitCode, results }, null, 2));
  } else {
    io.log(`内置技能源: ${source}（uninstall${flags.dryRun ? '，dry-run' : ''}）`);
    if (results.length === 0) {
      io.log('没有匹配的目标（检查 --agent / --no-profiles）。');
    }
    for (const result of results) {
      io.log(line(label(result.agent, result.profile), result.entryPath, result.action, result.note));
    }
    if (blocked > 0) {
      io.log(`\n${blocked} 个目标未删除（不是本安装器创建的条目）：确认无用后加 --force。`);
      if (exitCode !== 0) io.log('退出码 1：有目标未能删除（不是成功）。');
    }
  }
}
