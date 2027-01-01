#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { MIN_LOG_MAX_BYTES, parseByteCountStrict, resolveLogMaxBytes } from '../src/log-rotation.js';

const require = createRequire(import.meta.url);
const rawArgs = process.argv.slice(2);
const invokedBin = 'acp-service';

function getAcpxCliPath(): string {
  return require.resolve('@1agents/acp-service/runtime-cli');
}

function getPackageVersion(): string {
  try {
    const candidates = [
      new URL('../../package.json', import.meta.url),
      new URL('../package.json', import.meta.url),
    ];
    for (const url of candidates) {
      try {
        const content = fs.readFileSync(url, 'utf-8');
        const pkg = JSON.parse(content);
        if (pkg.version) return pkg.version;
      } catch {}
    }
  } catch {}
  return '0.2.0';
}

function printServeHelp(binName: string) {
  console.log(`用法: ${binName} serve [选项]

启动 DreamMate Network ACP Agent 运行时常驻服务（HTTP + WebSocket）

选项:
  --port, -p <n>          指定监听端口（默认: 36812）
  --host <ip>             指定绑定 IP（默认: 0.0.0.0）
  --no-report             不向本机 node agent (36908) 报备
  --log-dir <dir>         启用按天日志轮转的目录（也可用 ACP_LOG_DIR）
  --log-retain-days <n>   日志保留天数，到期自动清理（默认: 30，也可用 ACP_LOG_RETAIN_DAYS）
  --log-max-bytes <bytes> 单个日志文件体积上限，超出即当日分片（默认: 50MiB=52428800，0 关闭；也可用 ACP_LOG_MAX_BYTES）
  -h, --help              显示帮助信息
`);
}

function printUnifiedHelp(binName: string) {
  let baseHelp = '';
  try {
    const cliPath = getAcpxCliPath();
    baseHelp = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf-8' });
  } catch (err) {
    baseHelp = String(err);
  }

  let help = baseHelp
    .replace(/^Usage:\s+acpx/m, `Usage: ${binName}`)
    .replace(
      /Headless CLI client for the Agent Client Protocol/,
      'Headless CLI client & DreamMate Network runtime service for the Agent Client Protocol (ACP)'
    );

  const serverCommands = `Commands:
  roles sync|check --profile <file> --cwd <dir> [--source <dir>]   Copy role skills into <dir>/.agents/skills and link .claude/skills
  roles project --role-dir <dir> --worktree <dir> [--skills-source <dir>]   Project a role package into a git worktree
  profile list|show|init|path             Inspect or prepare session-level Agent profiles (same CLI, another account)
  presets list|hide|show|only|reset       Choose which discovered ACP Agents appear as new-session presets
  a2a gateway --config <file>             Start persistent remote-agent tools and completion inbox
  a2a invoke <method>                     Invoke local remote-agent tools (JSON params on stdin)
  rsi run --role <dir> --case <id> ...    Run a role case: executor, program checks, send failures back
  rsi eval-cr --role <dir> [--results <file>] [--json]   Score L3 golden CR evals; exit 1 unless promotion-ready
  session send --to <sessionId> <text...>  Queue a cross-session message with an optional reply expectation
  session reply --reply-to <messageId> <text...>  Reply by message id; destination and thread are resolved automatically
  session inbox [--pending-only]          List cross-session message threads and reply state
  ticket show|events|proposal --job <id>  Read a job's task ticket and its events, or settle a proposal
  process list|answer --job <id>          Read a job's process requests, or answer one as the coach or a person
  mcp [--url <url>] [--agent <name>]      Start lightweight A2A approval & task-ticket MCP server (stdio)
  trail --job <id>                        One task's record: who asked, what ran, who approved, what came out, who read it
  dsh archive --days <n> [--dry-run]     Archive DSH sessions that have been silent for n days (manual; no timer)
  skill status|install|uninstall          Sync the bundled acp-service skill to every agent's global skills dir
  task schema|validate                    Offline authoritative task.json/receipt schema and task-package validation
  pm scope|reindex|issue|pr ...           Manage hierarchical PM scopes, Issues, and generalized PRs
  serve [options]                         Start DreamMate Network ACP runtime daemon (HTTP + WS)`;

  help = help.replace(/^Commands:/m, serverCommands);

  const serverOptions = `Options:
  --skill <action>                        List, show, export or install bundled agent skills
  --port, -p <n>                          Server listen port (for serve, default: 36812)
  --host <ip>                             Server bind IP (for serve, default: 0.0.0.0)
  --log-dir <dir>                         Enable daily log rotation into <dir> (or ACP_LOG_DIR)
  --log-retain-days <n>                   Log retention days (default: 30, or ACP_LOG_RETAIN_DAYS)
  --log-max-bytes <bytes>                 Per-file byte cap, splits same-day fragments (default: 50MiB, 0 disables; or ACP_LOG_MAX_BYTES)
  --no-report                             Do not report to local dreammate-node (36908)`;

  help = help.replace(/^Options:/m, serverOptions);

  help = help.replaceAll(/acpx /g, `${binName} `);
  help = help.replace(/^Examples:\n/m, `Examples:\n  ${binName} serve --port 36812\n`);

  console.log(help);
}

function forwardToCli(args: string[]) {
  const cliPath = getAcpxCliPath();
  const child = spawn(process.execPath, [cliPath, ...args], {
    stdio: 'inherit',
    env: process.env,
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  child.on('error', (err) => {
    console.error(`[${invokedBin}] 进程启动失败:`, err.message);
    process.exit(1);
  });
}

function parseServerArgs(args: string[]): {
  port?: number;
  host?: string;
  report?: boolean;
  logDir?: string;
  logRetainDays?: number;
  logMaxBytes?: number;
} {
  const options: {
    port?: number;
    host?: string;
    report?: boolean;
    logDir?: string;
    logRetainDays?: number;
    logMaxBytes?: number;
  } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' || arg === '-p') {
      const val = args[++i];
      if (val) options.port = Number.parseInt(val, 10);
    } else if (arg === '--host') {
      options.host = args[++i];
    } else if (arg === '--no-report') {
      options.report = false;
    } else if (arg === '--log-dir') {
      options.logDir = args[++i];
    } else if (arg === '--log-retain-days') {
      const val = args[++i];
      if (val) options.logRetainDays = Number.parseInt(val, 10);
    } else if (arg === '--log-max-bytes') {
      const val = args[++i];
      // Strict integer parsing: never let `Number.parseInt` silently collapse "50MiB" -> 50 or
      // "1e9" -> 1 (a 1-byte cap would shred the logs). Any non `^\d+$` value is fail-closed.
      const parsed = parseByteCountStrict(val);
      if (parsed === null) {
        throw new Error(`Invalid --log-max-bytes value ${JSON.stringify(val)}; expected a non-negative integer number of bytes`);
      }
      if (!(parsed === 0 || parsed >= MIN_LOG_MAX_BYTES)) {
        throw new Error(`--log-max-bytes must be 0 or at least ${MIN_LOG_MAX_BYTES} bytes; got ${parsed}`);
      }
      options.logMaxBytes = parsed;
    }
  }
  return options;
}

async function runServer(options: {
  port?: number;
  host?: string;
  report?: boolean;
  logDir?: string;
  logRetainDays?: number;
  logMaxBytes?: number;
}) {
  const logDir = options.logDir?.trim() || process.env.ACP_LOG_DIR?.trim();
  const envRetainRaw = process.env.ACP_LOG_RETAIN_DAYS?.trim();
  const envRetain = envRetainRaw ? Number.parseInt(envRetainRaw, 10) : undefined;
  const retainDays = options.logRetainDays ?? (Number.isFinite(envRetain) ? envRetain : undefined);

  let logRotation: { closeSync: () => void; close: () => Promise<void> } | undefined;
  if (logDir) {
    // Default 50 MiB per file; only when logDir is enabled. An explicit 0 (flag or env) disables
    // byte-splitting and keeps pure daily rotation. The CLI flag was already strictly validated in
    // parseServerArgs; the env var is validated here and an invalid value warns + falls back to the
    // 50 MiB default instead of collapsing to a tiny (1-byte / 50-byte) cap.
    const resolution = resolveLogMaxBytes(options.logMaxBytes, process.env.ACP_LOG_MAX_BYTES);
    if (resolution.warning) console.warn(`[${invokedBin}] ${resolution.warning}`);
    const maxBytes = resolution.maxBytes;
    const { installDailyLogRotation } = await import('../src/log-rotation.js');
    logRotation = installDailyLogRotation({ logDir, retainDays, maxBytes });
    process.once('exit', () => {
      logRotation?.closeSync();
    });
  }

  const { serveAcpService } = await import('../src/server.js');
  const { attachProcessSignalHandlers } = await import('../src/bridge.js');
  attachProcessSignalHandlers();
  try {
    await serveAcpService(options);
  } catch (error) {
    console.error(`[${invokedBin}] 启动失败:`, error instanceof Error ? error.message : error);
    await logRotation?.close();
    process.exit(1);
  }
}

async function main() {
  if (rawArgs[0] === 'roles') {
    const { runRolesCli } = await import('./roles.js');
    await runRolesCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'profile') {
    const { runProfileCli } = await import('./profile.js');
    await runProfileCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'presets') {
    const { runPresetsCli } = await import('./presets.js');
    await runPresetsCli(rawArgs.slice(1));
    return;
  }
  // `acp-service skill ...` is the multi-agent global sync subcommand. The legacy flag form
  // (`acp-service --skill ...`, handled below by `skillflag`) keeps its exact behavior: this branch
  // only matches the subcommand position, never the flag.
  if (rawArgs[0] === 'skill') {
    const { runSkillCli } = await import('./skill.js');
    await runSkillCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs.includes('--skill')) {
    const { maybeHandleSkillflag } = await import('skillflag');
    const packageRoot = path.dirname(require.resolve('@1agents/acp-service/package.json'));
    await maybeHandleSkillflag(process.argv, {
      skillsRoot: [path.join(packageRoot, 'skills'), path.join(packageRoot, 'vendor/runtime/skills')],
      includeBundledSkill: false,
    });
    return;
  }
  if (rawArgs[0] === 'a2a') {
    const { runA2ACli } = await import('./a2a.js');
    await runA2ACli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'session') {
    const { runSessionCli } = await import('./session.js');
    await runSessionCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'ticket') {
    const { runTicketCli } = await import('./ticket.js');
    await runTicketCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'process') {
    const { runProcessCli } = await import('./process.js');
    await runProcessCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'mcp') {
    const { runMcpCli } = await import('./mcp.js');
    await runMcpCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'trail') {
    const { runTrailCli } = await import('./trail.js');
    await runTrailCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'rsi') {
    const { runRsiCli } = await import('./rsi.js');
    await runRsiCli(rawArgs.slice(1));
    return;
  }
  if (rawArgs[0] === 'dsh') {
    const { runDshArchiveCli } = await import('./dsh.js');
    await runDshArchiveCli(rawArgs.slice(1));
    return;
  }
  // `acp-service task schema|validate` — offline authoring/validation for Stage-1 atomic task packages.
  if (rawArgs[0] === 'task') {
    const { runTaskCli } = await import('./task.js');
    await runTaskCli(rawArgs.slice(1));
    return;
  }
  // `acp-service pm …` — standalone hierarchical PM CLI (`acp-pm/v1`).
  if (rawArgs[0] === 'pm') {
    const { runPmCli } = await import('./pm.js');
    await runPmCli(rawArgs.slice(1));
    return;
  }
  const isServe = rawArgs[0] === 'serve' || rawArgs[0] === 'run';
  const hasServerExplicitFlag =
    rawArgs[0] === '--port' ||
    rawArgs[0] === '-p' ||
    rawArgs[0] === '--host' ||
    rawArgs[0] === '--no-report';

  // 1. Version
  if (rawArgs[0] === '-V' || rawArgs[0] === '--version') {
    const version = getPackageVersion();
    console.log(`@1agents/acp-service v${version}`);
    return;
  }

  // 2. Help
  if (
    rawArgs[0] === '--help' ||
    (rawArgs[0] === '-h' && rawArgs.length === 1) ||
    rawArgs[0] === 'help'
  ) {
    printUnifiedHelp(invokedBin);
    return;
  }

  // 3. Serve command explicit
  if (isServe) {
    const serveArgs = rawArgs.slice(1);
    if (serveArgs.includes('--help') || serveArgs.includes('-h')) {
      printServeHelp(invokedBin);
      return;
    }
    const options = parseServerArgs(serveArgs);
    await runServer(options);
    return;
  }

  // 4. Server explicit flags e.g. `acp-service --port 36812`
  if (hasServerExplicitFlag) {
    const options = parseServerArgs(rawArgs);
    await runServer(options);
    return;
  }

  // 5. No arguments: default to running the server!
  if (rawArgs.length === 0) {
    await runServer({});
    return;
  }

  // 6. Any other subcommand or arguments -> forward directly to the embedded runtime CLI
  forwardToCli(rawArgs);
}

// Fail-closed on argument/config errors (e.g. an invalid --log-max-bytes): print one clear line and
// exit non-zero instead of leaking an unhandled-rejection stack trace.
main().catch((error) => {
  console.error(`[${invokedBin}] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
