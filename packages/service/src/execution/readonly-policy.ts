/**
 * Fail-closed read-only permission policy for A2A process requests.
 *
 * This module never reads `.1agents/allow-rules.json`. It only accepts facts
 * that were explicitly declared with the request (see `permission-facts.ts`)
 * and paths that resolve inside the workspace / owner-declared read-only roots.
 * Any ambiguity, missing fact, metacharacter, symlink escape, or policy flag
 * being off returns `escalate`, which keeps the existing human approval path.
 *
 * The facts are supplied by the caller (ACP `toolCall` or DSH-native
 * pre-execute correlation, see `permission-facts.ts`); this module never
 * rewrites argv and never infers facts from free-text `reason`.
 */
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isBypassOrEscalationRequest, type ProcessRequest } from './process-request.js';

/** Conservative read-only tools. A tool not named here is never auto-allowed. */
export const READ_ONLY_TOOL_NAMES: readonly string[] = [
  'read', 'read_file', 'cat', 'ls', 'rg', 'grep', 'glob', 'sed', 'head', 'tail', 'wc', 'find',
];
/** Shell command heads permitted by the MVP read-only allowlist. */
export const READ_ONLY_SHELL_COMMANDS: readonly string[] = ['cat', 'ls', 'rg', 'grep', 'sed', 'git', 'find', 'head', 'tail', 'wc'];

export interface ReadOnlyPolicyConfig {
  /** Feature flag. Off by default: no auto-allow until explicitly enabled. */
  enabled: boolean;
  /** When true, record what would have happened but do not change the decision. */
  dryRun: boolean;
  /** Canonical root subtrees. The workspace cwd and every declared readOnlyPath belong here. */
  roots: readonly string[];
  /** Extra tool names allowed by the caller. Defaults to the conservative built-in list. */
  extraToolNames?: readonly string[];
}

export type ReadOnlyDecision =
  | { action: 'allow'; reason: string; decidedBy: { kind: 'policy' } }
  | { action: 'dry_run'; reason: string }
  | { action: 'escalate'; reason: string };

const noControl = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
/** Metacharacters that could turn a declared read into an unrelated effect. */
const SHELL_META = /[|;&<>$`\\!*?(){}\[\]\n\r]/;
const TRAVERSAL = /(^|\/)\.\.(\/|$)/;

function within(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Resolve and canonicalise the configured roots once; a bad root is skipped, never widened. */
export async function canonicalRoots(roots: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root || !isAbsolute(root) || !noControl(root) || TRAVERSAL.test(root)) continue;
    try {
      const real = await realpath(resolve(root));
      const info = await stat(real);
      if (!info.isDirectory() && !info.isFile()) continue;
      out.push(real);
    } catch { /* A missing/unreadable root is not a grant. */ }
  }
  return [...new Set(out)];
}

function isReadOnlyTool(name: string, extra: readonly string[]): boolean {
  const key = name.trim().toLowerCase();
  return READ_ONLY_TOOL_NAMES.includes(key) || extra.some(item => item.trim().toLowerCase() === key);
}

/**
 * Decide whether one permission request qualifies for automatic read-only approval.
 * Every negative branch is `escalate`; there is no partial or best-effort allow.
 */
export async function evaluateReadOnlyPermission(request: ProcessRequest, config: ReadOnlyPolicyConfig): Promise<ReadOnlyDecision> {
  const escalate = (reason: string): ReadOnlyDecision => ({ action: 'escalate', reason });
  if (!config.enabled) return escalate('policy_disabled');
  if (request.kind !== 'permission') return escalate('not_permission');
  if (request.escalation === true || isBypassOrEscalationRequest(request)) return escalate('escalation_or_bypass');
  if (request.toolKind !== 'read') return escalate('tool_kind_not_read');
  if (request.risk === 'high') return escalate('risk_high');
  const tool = typeof request.toolTitle === 'string' ? request.toolTitle.trim() : '';
  if (!tool || !isReadOnlyTool(tool, config.extraToolNames ?? [])) return escalate('tool_not_read_only');
  const argv = request.argv ?? [];
  if (!argv.length || argv.length > 64 || !argv.every(value => typeof value === 'string' && value.length > 0 && noControl(value) && !SHELL_META.test(value))) {
    return escalate('argv_invalid');
  }
  const paths = request.paths ?? [];
  if (!paths.length || paths.length > 32) return escalate('paths_invalid');
  if (!paths.every(value => typeof value === 'string' && isAbsolute(value) && noControl(value) && !TRAVERSAL.test(value))) {
    return escalate('path_not_absolute_or_traversal');
  }
  const roots = await canonicalRoots(config.roots);
  if (!roots.length) return escalate('no_allowed_roots');
  const declaredSet = new Set(paths.map(path => resolve(path)));
  // Every path-like argv entry must be one of the declared paths. A caller cannot declare a safe
  // file and then smuggle a different relative path into the actual command.
  for (const value of argv.slice(1)) {
    if (value.startsWith('-')) continue;
    if (value.includes('/') || value.startsWith('.')) {
      if (!isAbsolute(value) || TRAVERSAL.test(value) || !declaredSet.has(resolve(value))) return escalate('argv_path_not_declared');
    }
  }
  for (const declared of paths) {
    let real: string;
    try { real = await realpath(resolve(declared)); }
    catch { return escalate('path_does_not_exist'); }
    const info = await stat(real).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory())) return escalate('path_not_file_or_directory');
    if (!roots.some(root => within(root, real))) return escalate('symlink_or_path_escape');
  }
  const reason = `read-only:${tool}:${paths.length}:${roots.length}`;
  if (config.dryRun) return { action: 'dry_run', reason };
  return { action: 'allow', reason, decidedBy: { kind: 'policy' } };
}

/** Extract owner-declared read-only paths from the persisted attempt input. Fail-closed on shape errors. */
export function declaredReadOnlyPaths(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const record = input as Record<string, unknown>;
  const candidates: unknown[] = [record.readOnlyPaths, (record.preflight as { readOnlyPaths?: unknown } | undefined)?.readOnlyPaths];
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate) || candidate.length > 64) continue;
    for (const item of candidate) {
      if (typeof item === 'string' && item && noControl(item) && !TRAVERSAL.test(item)) out.push(item);
    }
  }
  return [...new Set(out)];
}
