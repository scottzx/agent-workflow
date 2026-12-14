/**
 * Read-only account quota/usage queries for native Agent CLIs that do not expose
 * account-level `/usage` over ACP `session/prompt` (currently Antigravity `agy`).
 *
 * Each query resolves the requested Agent or multi-account profile on the service
 * host, unlocks the profile's isolated keychain when present, and runs the native
 * CLI with the profile's child-only environment overlay. Credentials and raw home
 * paths never leave this process.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  profileEnvironment,
  resolveAgentProfileSafe,
  type AgentProfile,
  type AgentProfileOptions,
} from './agent-profiles.js';
import { findAgentBinary, type DiscoveryOptions } from './catalog.js';
import { unlockProfileKeychain } from './profile-keychain.js';

const execFileAsync = promisify(execFile);

export interface AgentUsageWindow {
  name: string;
  scope?: string;
  seconds?: number | null;
  usedPct?: number;
  remainingPct?: number;
  resetsAt?: string | null;
}

export interface AgentUsageReport {
  supported: boolean;
  ok: boolean;
  agent: string;
  type: string;
  source?: 'agy-cli';
  status?: string;
  plan?: string;
  balance?: number | null;
  credits?: number | string | null;
  retrievedAt?: string;
  windows?: AgentUsageWindow[];
  formatted?: string;
  error?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export interface QueryAgentUsageOptions {
  profileOptions?: AgentProfileOptions;
  discoveryOptions?: DiscoveryOptions;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Injected for tests; executes the native CLI binary. */
  exec?: (
    file: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal },
  ) => Promise<ExecResult>;
  /** Injected for tests; unlocks a profile's isolated macOS keychain. */
  unlockKeychain?: (home: string, id: string) => boolean;
  /** Injected for tests; resolves the native CLI binary. */
  findBinary?: (binary: string, options?: DiscoveryOptions) => string | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const ANSI_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

function sanitizeMessage(raw: string): string {
  const line = stripAnsi(raw)
    .split(/\r?\n/)
    .map(part => part.trim())
    .find(Boolean) ?? 'Usage query failed';
  return line
    .replace(/\b(?:Bearer|ya29\.|AIza|sk-)[A-Za-z0-9._-]{8,}/g, '[redacted]')
    .slice(0, 300);
}

function roundPct(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeWindow(entry: unknown, defaultScope?: string): AgentUsageWindow | undefined {
  if (!isRecord(entry) || entry.disabled === true) return undefined;
  const name =
    asNonEmptyString(entry.name)
    ?? asNonEmptyString(entry.label)
    ?? asNonEmptyString(entry.window)
    ?? asNonEmptyString(entry.model)
    ?? asNonEmptyString(entry.modelId)
    ?? asNonEmptyString(entry.group)
    ?? asNonEmptyString(entry.scope);
  if (!name) return undefined;

  const scope = asNonEmptyString(entry.scope) ?? defaultScope;
  const seconds = entry.seconds === null ? null : asFiniteNumber(entry.seconds);

  let usedPct = asFiniteNumber(entry.used_pct) ?? asFiniteNumber(entry.usedPct);
  let remainingPct = asFiniteNumber(entry.remaining_pct) ?? asFiniteNumber(entry.remainingPct);
  const remainingFraction = asFiniteNumber(entry.remaining_fraction) ?? asFiniteNumber(entry.remainingFraction);
  const usedFraction = asFiniteNumber(entry.used_fraction) ?? asFiniteNumber(entry.usedFraction);

  if (usedPct === undefined && usedFraction !== undefined) usedPct = usedFraction * 100;
  if (remainingPct === undefined && remainingFraction !== undefined) remainingPct = remainingFraction * 100;
  if (usedPct !== undefined) usedPct = roundPct(usedPct);
  if (remainingPct !== undefined) remainingPct = roundPct(remainingPct);
  if (usedPct !== undefined && remainingPct === undefined) remainingPct = roundPct(100 - usedPct);
  if (remainingPct !== undefined && usedPct === undefined) usedPct = roundPct(100 - remainingPct);

  const resetsAt =
    entry.resets_at === null || entry.resetsAt === null
      ? null
      : (asNonEmptyString(entry.resets_at)
        ?? asNonEmptyString(entry.resetsAt)
        ?? asNonEmptyString(entry.reset_time)
        ?? asNonEmptyString(entry.resetTime));

  return {
    name,
    ...(scope && scope !== name ? { scope } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
    ...(usedPct !== undefined ? { usedPct } : {}),
    ...(remainingPct !== undefined ? { remainingPct } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function formatReset(resetsAt: string | null | undefined): string | undefined {
  if (!resetsAt) return undefined;
  const parsed = Date.parse(resetsAt);
  if (!Number.isFinite(parsed)) return resetsAt;
  const diffMs = parsed - Date.now();
  const iso = new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  if (diffMs <= 0) return iso;
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
  return parts.length > 0 ? `${parts.join(' ')} (${iso})` : iso;
}

export function formatAgentUsageReport(report: Omit<AgentUsageReport, 'formatted'>): string {
  const lines: string[] = [];
  const headerParts = [`Antigravity 配额（${report.agent}）`];
  if (report.plan) headerParts.push(`套餐：${report.plan}`);
  if (report.status && report.status !== 'live') headerParts.push(`状态：${report.status}`);
  lines.push(headerParts.join(' · '));

  if (report.error) {
    lines.push(`错误：${report.error}`);
  }

  if (report.windows && report.windows.length > 0) {
    lines.push('');
    for (const window of report.windows) {
      const label = window.scope ? `${window.name} (${window.scope})` : window.name;
      const metrics: string[] = [];
      if (window.remainingPct !== undefined) metrics.push(`剩余 ${window.remainingPct}%`);
      if (window.usedPct !== undefined) metrics.push(`已用 ${window.usedPct}%`);
      const reset = formatReset(window.resetsAt);
      if (reset) metrics.push(`重置：${reset}`);
      lines.push(`- **${label}**：${metrics.length > 0 ? metrics.join(' · ') : '无数据'}`);
    }
  }

  if (report.credits !== undefined && report.credits !== null) {
    lines.push('');
    lines.push(`AI Credits：${report.credits}`);
  } else if (report.balance !== undefined && report.balance !== null) {
    lines.push('');
    lines.push(`余额 / Credits：${report.balance}`);
  }

  if (report.retrievedAt) {
    lines.push('');
    lines.push(`查询时间：${report.retrievedAt}`);
  }

  return lines.join('\n');
}

function extractWindowsFromGroups(groups: unknown): AgentUsageWindow[] {
  if (!Array.isArray(groups)) return [];
  const collected: AgentUsageWindow[] = [];
  for (const group of groups) {
    if (!isRecord(group)) continue;
    const groupScope =
      asNonEmptyString(group.name)
      ?? asNonEmptyString(group.label)
      ?? asNonEmptyString(group.id);
    const items = Array.isArray(group.buckets)
      ? group.buckets
      : Array.isArray(group.windows)
        ? group.windows
        : [];
    for (const item of items) {
      const normalized = normalizeWindow(item, groupScope);
      if (normalized) collected.push(normalized);
    }
  }
  return collected;
}

function extractWindows(parsed: Record<string, unknown>): AgentUsageWindow[] {
  const commandData = isRecord(parsed.command) && isRecord(parsed.command.data)
    ? parsed.command.data
    : undefined;
  const topData = isRecord(parsed.data) ? parsed.data : undefined;

  const direct = Array.isArray(parsed.windows)
    ? parsed.windows
    : Array.isArray(parsed.models)
      ? parsed.models
      : Array.isArray(parsed.buckets)
        ? parsed.buckets
        : Array.isArray(parsed.quotas)
          ? parsed.quotas
          : Array.isArray(commandData?.windows)
            ? commandData.windows
            : Array.isArray(commandData?.buckets)
              ? commandData.buckets
              : undefined;
  if (direct) {
    return direct
      .map(entry => normalizeWindow(entry))
      .filter((entry): entry is AgentUsageWindow => entry !== undefined);
  }

  for (const groupList of [parsed.groups, commandData?.groups, topData?.groups]) {
    const fromGroups = extractWindowsFromGroups(groupList);
    if (fromGroups.length > 0) return fromGroups;
  }
  return [];
}

export function parseAgyUsageOutput(agent: string, stdout: string): AgentUsageReport {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) {
    return {
      supported: true,
      ok: false,
      agent,
      type: 'antigravity',
      source: 'agy-cli',
      error: 'agy usage returned empty output',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return {
      supported: true,
      ok: true,
      agent,
      type: 'antigravity',
      source: 'agy-cli',
      status: 'live',
      retrievedAt: new Date().toISOString(),
      windows: [],
      formatted: cleaned,
    };
  }

  if (!isRecord(parsed)) {
    return {
      supported: true,
      ok: true,
      agent,
      type: 'antigravity',
      source: 'agy-cli',
      status: 'live',
      retrievedAt: new Date().toISOString(),
      windows: [],
      formatted: cleaned,
    };
  }

  const windows = extractWindows(parsed);

  const commandData = isRecord(parsed.command) && isRecord(parsed.command.data) ? parsed.command.data : undefined;
  const details = isRecord(parsed.details) ? parsed.details : commandData;
  const plan = asNonEmptyString(parsed.plan) ?? asNonEmptyString(parsed.tier) ?? asNonEmptyString(details?.plan);
  const status = asNonEmptyString(parsed.status) ?? 'live';
  const retrievedAt = asNonEmptyString(parsed.retrieved_at) ?? asNonEmptyString(parsed.retrievedAt) ?? new Date().toISOString();
  const error = asNonEmptyString(parsed.error);
  const balance = parsed.balance === null ? null : asFiniteNumber(parsed.balance);
  const rawCredits =
    parsed.credits
    ?? parsed.ai_credits
    ?? parsed.aiCredits
    ?? details?.credits
    ?? details?.ai_credits
    ?? details?.aiCredits;
  const credits =
    rawCredits === null
      ? null
      : (typeof rawCredits === 'number' && Number.isFinite(rawCredits)) || typeof rawCredits === 'string'
        ? rawCredits
        : undefined;

  const normalizedStatus = status.toLowerCase();
  const ok = !error && normalizedStatus !== 'unavailable' && normalizedStatus !== 'error' && normalizedStatus !== 'failed';
  const base: Omit<AgentUsageReport, 'formatted'> = {
    supported: true,
    ok,
    agent,
    type: 'antigravity',
    source: 'agy-cli',
    status,
    ...(plan ? { plan } : {}),
    ...(balance !== undefined ? { balance } : {}),
    ...(credits !== undefined ? { credits } : {}),
    retrievedAt,
    windows,
    ...(error ? { error: sanitizeMessage(error) } : {}),
  };

  return {
    ...base,
    formatted: formatAgentUsageReport(base),
  };
}

async function defaultExec(
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal },
): Promise<ExecResult> {
  const result = await execFileAsync(file, args, {
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeout,
    maxBuffer: MAX_OUTPUT_BYTES,
    signal: options.signal,
  });
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout ?? ''),
    stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr ?? ''),
  };
}

function buildChildEnv(baseEnv: NodeJS.ProcessEnv, profile?: AgentProfile): NodeJS.ProcessEnv {
  if (!profile) return { ...baseEnv };
  return { ...baseEnv, ...profileEnvironment(profile) };
}

function resolveAgyBinary(
  findBinary: (binary: string, options?: DiscoveryOptions) => string | undefined,
  baseEnv: NodeJS.ProcessEnv,
  childEnv: NodeJS.ProcessEnv,
  profile: AgentProfile | undefined,
  discoveryOptions?: DiscoveryOptions,
): string | undefined {
  if (profile?.home) {
    const inProfile = findBinary('agy', { ...discoveryOptions, env: childEnv, home: profile.home });
    if (inProfile) return inProfile;
  }
  return findBinary('agy', { ...discoveryOptions, env: baseEnv });
}

function isUnknownJsonFlagError(error: unknown): boolean {
  const text = `${(error as { stderr?: unknown })?.stderr ?? ''} ${(error as Error)?.message ?? ''}`;
  return /flag provided but not defined|unknown flag|unrecognized.*--json/i.test(text);
}

/**
 * Queries account quota/usage for an ACP Agent id (including multi-account profiles).
 * Returns `{ supported: false }` for Agents without a CLI usage bridge.
 */
export async function queryAgentUsage(
  agentId: string,
  options: QueryAgentUsageOptions = {},
): Promise<AgentUsageReport> {
  const profile = resolveAgentProfileSafe(agentId, options.profileOptions);
  const underlying = profile?.agent ?? agentId;
  if (underlying !== 'antigravity') {
    return {
      supported: false,
      ok: false,
      agent: agentId,
      type: underlying,
      error: `Agent "${agentId}" does not provide a local /usage CLI bridge`,
    };
  }

  const baseEnv = options.env ?? process.env;
  const childEnv = buildChildEnv(baseEnv, profile);
  const findBinary = options.findBinary ?? findAgentBinary;
  const binary = resolveAgyBinary(findBinary, baseEnv, childEnv, profile, options.discoveryOptions);
  if (!binary) {
    return {
      supported: true,
      ok: false,
      agent: agentId,
      type: 'antigravity',
      source: 'agy-cli',
      error: 'agy CLI is not installed on this host',
    };
  }

  if (profile?.home) {
    (options.unlockKeychain ?? unlockProfileKeychain)(profile.home, profile.id);
  }

  const exec = options.exec ?? defaultExec;
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const { stdout } = await exec(binary, ['usage', '--json'], {
      env: childEnv,
      timeout,
      signal: options.signal,
    });
    return parseAgyUsageOutput(agentId, stdout);
  } catch (error) {
    if (isUnknownJsonFlagError(error)) {
      try {
        const { stdout } = await exec(binary, ['usage'], {
          env: childEnv,
          timeout,
          signal: options.signal,
        });
        return parseAgyUsageOutput(agentId, stdout);
      } catch (fallbackError) {
        const detail = `${(fallbackError as { stderr?: unknown })?.stderr ?? ''}\n${(fallbackError as Error)?.message ?? fallbackError}`;
        return {
          supported: true,
          ok: false,
          agent: agentId,
          type: 'antigravity',
          source: 'agy-cli',
          error: sanitizeMessage(detail),
        };
      }
    }
    const detail = `${(error as { stderr?: unknown })?.stderr ?? ''}\n${(error as Error)?.message ?? error}`;
    return {
      supported: true,
      ok: false,
      agent: agentId,
      type: 'antigravity',
      source: 'agy-cli',
      error: sanitizeMessage(detail),
    };
  }
}
