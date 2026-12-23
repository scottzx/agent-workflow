/**
 * Structured, bounded permission facts for A2A process requests.
 *
 * Only real tool-call inputs are a fact source: ACP `toolCall.rawInput/locations/kind/name`
 * and DSH `tools/pre-execute` `ToolExecutionLike.arguments` correlated by agentId+callId.
 * Free-text `reason` / `toolDetail` / `title` never produce argv, paths, toolKind or risk.
 * Every normalizer fails closed: ambiguous, oversized or malformed inputs return `undefined`
 * so the caller omits the structured fields and the gateway keeps the human approval gate.
 */
import type { ToolCallUpdate } from '@agentclientprotocol/sdk';

export type PermissionToolKind = 'read' | 'write' | 'shell' | 'network' | 'unknown';
export type PermissionRisk = 'low' | 'medium' | 'high';

export interface PermissionFacts {
  toolKind: PermissionToolKind;
  argv?: string[];
  paths?: string[];
  risk?: PermissionRisk;
}

/** Canonical tool titles accepted by the gateway's read-only policy. Keep in sync with service/readonly-policy.ts. */
export const READ_ONLY_TOOL_NAMES = [
  'read', 'read_file', 'cat', 'ls', 'rg', 'grep', 'glob', 'sed', 'head', 'tail', 'wc', 'find', 'git',
] as const;
export const READ_ONLY_SHELL_COMMANDS = ['cat', 'ls', 'rg', 'grep', 'sed', 'git', 'find', 'head', 'tail', 'wc'] as const;
export const NATIVE_READ_TOOL_NAMES = ['read', 'read_file', 'glob'] as const;

const READ_ONLY_TOOL_SET = new Set<string>(READ_ONLY_TOOL_NAMES);
const READ_ONLY_SHELL_SET = new Set<string>(READ_ONLY_SHELL_COMMANDS);
const NATIVE_READ_SET = new Set<string>(NATIVE_READ_TOOL_NAMES);
const WRITE_TOOL_SET = new Set([
  'write', 'write_file', 'edit', 'apply_patch', 'patch', 'delete', 'remove', 'rm', 'mv', 'move',
  'mkdir', 'touch', 'cp', 'chmod', 'chown', 'install', 'create', 'update',
]);
const SHELL_TOOL_SET = new Set(['bash', 'sh', 'zsh', 'shell', 'exec', 'execute', 'run', 'terminal']);
const NETWORK_TOOL_SET = new Set(['fetch', 'web_fetch', 'http', 'curl', 'wget', 'web_search']);

const ARGV_MAX = 64;
const ARGV_ENTRY_MAX = 512;
const PATHS_MAX = 32;
const PATH_ENTRY_MAX = 1024;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Metacharacters that could turn a declared read into an unrelated effect. Includes quotes so word splitting is unambiguous. */
const SHELL_META = /[|;&<>$`\\!*?(){}\[\]\n\r"']/;
const TRAVERSAL = /(^|\/)\.\.(\/|$)/;

function plainString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value || value.length > max || CONTROL.test(value)) return undefined;
  return value;
}

function validPath(value: unknown): string | undefined {
  const path = plainString(value, PATH_ENTRY_MAX);
  if (!path || !path.startsWith('/') || TRAVERSAL.test(path)) return undefined;
  return path;
}

function validArgv(value: readonly unknown[]): string[] | undefined {
  if (value.length > ARGV_MAX) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const text = plainString(entry, ARGV_ENTRY_MAX);
    if (!text || SHELL_META.test(text)) return undefined;
    out.push(text);
  }
  return out.length ? out : undefined;
}

/** Strict shell-word split for a read-only command string. Any metacharacter fails closed. */
export function splitReadOnlyArgv(command: string): string[] | undefined {
  if (!command || CONTROL.test(command) || SHELL_META.test(command)) return undefined;
  return validArgv(command.trim().split(/\s+/).filter(Boolean));
}

function argvFromRecord(record: Record<string, unknown>): string[] | undefined {
  for (const field of ['argv', 'args', 'command', 'cmd']) {
    const value = record[field];
    if (Array.isArray(value)) {
      const argv = validArgv(value);
      if (argv) return argv;
      return undefined;
    }
    if (typeof value === 'string') return splitReadOnlyArgv(value);
  }
  return undefined;
}

/** Collect absolute path strings from tool arguments; never treats free text or shell commands as paths. */
function pathsFromRecord(record: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (value: unknown) => {
    const path = validPath(value);
    if (path && !out.includes(path)) out.push(path);
  };
  for (const field of ['path', 'filePath', 'file_path', 'file', 'target', 'cwd']) {
    if (field === 'cwd') continue; // cwd is context, not an accessed file operand
    add(record[field]);
  }
  for (const field of ['paths', 'files', 'locations']) {
    const list = record[field];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') add(item);
      else if (item && typeof item === 'object') add((item as Record<string, unknown>).path);
    }
  }
  return out;
}

function argvPaths(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of argv) {
    const path = validPath(entry);
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

function boundedPaths(paths: readonly string[]): string[] | undefined {
  const unique = [...new Set(paths)];
  return unique.length > 0 && unique.length <= PATHS_MAX ? unique : undefined;
}

function isWriteIntent(kind: unknown, name: unknown): boolean {
  const k = typeof kind === 'string' ? kind.toLowerCase() : '';
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return ['edit', 'delete', 'move'].includes(k) || WRITE_TOOL_SET.has(n);
}

function isNetworkIntent(kind: unknown, name: unknown): boolean {
  const k = typeof kind === 'string' ? kind.toLowerCase() : '';
  const n = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return k === 'fetch' || NETWORK_TOOL_SET.has(n);
}

/**
 * Map a real tool name or argv command head to a canonical title on the gateway's read-only whitelist.
 * A display title never grants whitelist membership on its own.
 */
export function canonicalReadOnlyToolName(
  name: unknown, kind: unknown, argv: readonly string[] | undefined, allowShellHead = true,
): string | undefined {
  if (isWriteIntent(kind, name) || isNetworkIntent(kind, name)) return undefined;
  const normalized = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (normalized && READ_ONLY_TOOL_SET.has(normalized)) {
    if (NATIVE_READ_SET.has(normalized)) return normalized;
    const head = argv?.[0]?.toLowerCase();
    if (head && READ_ONLY_SHELL_COMMANDS.includes(head as (typeof READ_ONLY_SHELL_COMMANDS)[number]) && head !== normalized) {
      return undefined; // a tool named after a command must run exactly that command
    }
    return normalized;
  }
  if (allowShellHead && argv?.[0]) {
    const head = argv[0].toLowerCase();
    if (READ_ONLY_SHELL_SET.has(head)) return head;
  }
  return undefined;
}

function bundle(facts: PermissionFacts, argv: readonly string[] | undefined, paths: readonly string[] | undefined): PermissionFacts | undefined {
  const safeArgv = argv ? validArgv(argv) : undefined;
  const safePaths = paths ? boundedPaths(paths) : undefined;
  if (!safeArgv && !safePaths) return undefined;
  const result: PermissionFacts = { toolKind: facts.toolKind };
  if (safeArgv) result.argv = safeArgv;
  if (safePaths) result.paths = safePaths;
  if (facts.risk) result.risk = facts.risk;
  return result;
}

/**
 * Normalize DSH-native `tools/pre-execute` arguments correlated with an `approval/request`.
 * Returns `undefined` when no usable structured facts exist so the request stays a human gate.
 */
export function normalizeNativeToolFacts(toolName: string, args: unknown): PermissionFacts | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const record = Array.isArray(args) ? { argv: args } : args as Record<string, unknown>;
  const normalizedName = toolName.trim().toLowerCase();
  let argv = argvFromRecord(record);
  const declared = pathsFromRecord(record);
  if (!argv && (NATIVE_READ_SET.has(normalizedName) || declared.length)) argv = declared;
  const paths = boundedPaths([...declared, ...(argv ? argvPaths(argv) : [])]);
  if (!argv || !paths) return undefined;

  const canonical = canonicalReadOnlyToolName(normalizedName, undefined, argv, true);
  if (canonical && NATIVE_READ_SET.has(canonical)) {
    // Native file-read tools carry paths only (no shell command head, no flags).
    if (argv.some(value => value.startsWith('-'))) return undefined;
    if (!argv.every(value => paths.includes(value))) return undefined;
    return bundle({ toolKind: 'read', risk: 'low' }, argv, paths);
  }
  if (canonical && READ_ONLY_SHELL_SET.has(canonical) && argv[0]?.toLowerCase() === canonical) {
    return bundle({ toolKind: 'read', risk: 'low' }, argv, paths);
  }
  // Non-read facts are reported as structured facts, never as an auto-allow candidate.
  const toolKind: PermissionToolKind = SHELL_TOOL_SET.has(normalizedName) ? 'shell'
    : WRITE_TOOL_SET.has(normalizedName) ? 'write'
      : NETWORK_TOOL_SET.has(normalizedName) ? 'network' : 'unknown';
  return bundle({ toolKind }, argv, paths);
}

/**
 * Normalize an ACP `RequestPermissionRequest.toolCall` without relying on `tools/pre-execute`.
 * Only `rawInput`, `locations`, `kind` and `name` are fact sources; `title` is display-only.
 */
export function normalizeAcpToolFacts(toolCall: Pick<ToolCallUpdate, 'rawInput' | 'locations' | 'kind' | 'name' | 'title'>): PermissionFacts | undefined {
  const raw = toolCall.rawInput;
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  const locations = Array.isArray(toolCall.locations)
    ? toolCall.locations.map(item => item && typeof item === 'object' ? validPath((item as { path?: unknown }).path) : undefined)
      .filter((path): path is string => typeof path === 'string')
    : [];
  const declared = [...new Set([...locations, ...(record ? pathsFromRecord(record) : [])])];
  const hasArgvField = record !== undefined && ['argv', 'args', 'command', 'cmd'].some(field => record[field] !== undefined);
  let argv = record ? argvFromRecord(record) : undefined;
  if (hasArgvField && !argv) return undefined; // An unparseable command (metacharacters, bounds, control chars) fails closed.
  if (!argv && declared.length && NATIVE_READ_SET.has(typeof toolCall.name === 'string' ? toolCall.name.trim().toLowerCase() : '')) {
    argv = declared;
  }
  const paths = boundedPaths([...declared, ...(argv ? argvPaths(argv) : [])]);
  if (!argv && !paths) return undefined;

  const writeKind = isWriteIntent(toolCall.kind, toolCall.name);
  const networkKind = isNetworkIntent(toolCall.kind, toolCall.name);
  const canonical = canonicalReadOnlyToolName(toolCall.name, toolCall.kind, argv, !writeKind && !networkKind);
  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.toLowerCase() : '';
  let toolKind: PermissionToolKind;
  if (writeKind) toolKind = 'write';
  else if (networkKind) toolKind = 'network';
  else if (canonical && NATIVE_READ_SET.has(canonical)) {
    if (!argv || !paths) return undefined;
    if (argv.some(value => value.startsWith('-'))) return undefined;
    if (!argv.every(value => paths.includes(value))) return undefined;
    toolKind = 'read';
  } else if (canonical && READ_ONLY_SHELL_SET.has(canonical) && argv?.[0]?.toLowerCase() === canonical) {
    toolKind = 'read';
  } else if (kind === 'execute') toolKind = 'shell';
  else toolKind = 'unknown';
  if (toolKind === 'unknown') return undefined;
  return bundle({ toolKind, ...(toolKind === 'read' ? { risk: 'low' as const } : {}) }, argv, paths);
}

/** Canonical `toolTitle` to send alongside structured facts, falling back to the original display title. */
export function canonicalPermissionToolTitle(
  toolName: unknown,
  kind: unknown,
  argv: readonly string[] | undefined,
): string | undefined {
  const canonical = canonicalReadOnlyToolName(toolName, kind, argv, true);
  return canonical && (NATIVE_READ_SET.has(canonical) || (argv?.[0]?.toLowerCase() === canonical)) ? canonical : undefined;
}
