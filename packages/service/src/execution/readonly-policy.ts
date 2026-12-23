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
  'read', 'read_file', 'cat', 'ls', 'rg', 'grep', 'glob', 'sed', 'head', 'tail', 'wc', 'find', 'git',
];
/**
 * Shell command heads permitted by the MVP read-only allowlist. `argv[0]` MUST be one of
 * these; a tool title alone never grants permission.
 */
export const READ_ONLY_SHELL_COMMANDS: readonly string[] = ['cat', 'ls', 'rg', 'grep', 'sed', 'git', 'find', 'head', 'tail', 'wc'];
/**
 * Native file-read tools: their argv carries PATHS, not a command, so no command head is
 * required and no flag is accepted.
 */
export const NATIVE_READ_TOOL_NAMES: readonly string[] = ['read', 'read_file', 'glob'];

interface CommandSpec {
  /** Exact flags this command may carry. Anything else is refused. */
  flags: ReadonlySet<string>;
  /** Flags that consume the NEXT argv entry as their value. */
  valueFlags: ReadonlySet<string>;
  /** Flags that carry the search PATTERN, so no positional pattern slot stays open. */
  patternFlags?: ReadonlySet<string>;
  /** Flags that mean "no pattern needed" (`rg --files`), so the pattern slot may stay empty. */
  noPatternFlags?: ReadonlySet<string>;
  /** Sub-commands allowed after the head (`git status`). */
  subcommands?: ReadonlySet<string>;
  /**
   * How the positionals are read:
   * - `files`: every positional is a file operand (cat, ls, wc, find, head, tail);
   * - `pattern-files`: the first positional is the search pattern, the rest are file operands;
   * - `script-files`: the first positional is the sed script, the rest are file operands;
   * - `refs`: every positional is a git ref, except after `--` where they are file operands.
   */
  positional: 'files' | 'pattern-files' | 'script-files' | 'refs';
  /** How many non-path positional values this command may carry. */
  opaqueMax?: number;
  /** Extra requirements beyond the flag allowlist. */
  require?: (argv: readonly string[]) => boolean;
}

/**
 * Per-command flag allowlist. Write-like switches (`sed -i`, `find -delete`/`-exec`,
 * `rg --pre`/`--replace`) are absent on purpose: an unknown flag is refused, never ignored.
 */
const COMMAND_SPECS: Record<string, CommandSpec> = {
  cat: { flags: new Set(['-n']), valueFlags: new Set(), positional: 'files', opaqueMax: 0 },
  ls: { flags: new Set(['-l', '-a', '-A', '-1']), valueFlags: new Set(), positional: 'files', opaqueMax: 0 },
  rg: {
    flags: new Set(['-n', '--files', '--hidden', '--line-number', '--glob']), valueFlags: new Set(['--glob']),
    patternFlags: new Set(['-e', '--regexp']), noPatternFlags: new Set(['--files']), positional: 'pattern-files', opaqueMax: 1,
  },
  grep: {
    flags: new Set(['-n', '-i', '-E', '-F', '-c', '-l']), valueFlags: new Set(['-e', '--regexp']),
    patternFlags: new Set(['-e', '--regexp']), positional: 'pattern-files', opaqueMax: 1,
  },
  sed: {
    flags: new Set(['-n']), valueFlags: new Set(), positional: 'script-files', opaqueMax: 1,
    require: argv => argv.includes('-n') && argv.some(value => /^\d+(,\d+)?[pd]$/.test(value)),
  },
  head: { flags: new Set(['-n']), valueFlags: new Set(['-n']), positional: 'files', opaqueMax: 0 },
  tail: { flags: new Set(['-n']), valueFlags: new Set(['-n']), positional: 'files', opaqueMax: 0 },
  wc: { flags: new Set(['-l', '-w', '-c']), valueFlags: new Set(), positional: 'files', opaqueMax: 0 },
  find: { flags: new Set(['-maxdepth']), valueFlags: new Set(['-maxdepth']), positional: 'files', opaqueMax: 0 },
  git: {
    flags: new Set(['--oneline', '--stat', '--short', '--name-only', '--']), valueFlags: new Set(['-n']),
    subcommands: new Set(['status', 'log', 'show']), positional: 'refs', opaqueMax: 1,
  },
};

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

/** A token that reads like a location rather than like a pattern/ref/script. */
function looksLikePath(value: string): boolean {
  return isAbsolute(value) || value.includes('/') || value.startsWith('.');
}

/**
 * Validate the argv against the command allowlist. Returns a refusal reason, or
 * `undefined` when the argv is a known read-only invocation.
 *
 * The rules are deliberately narrow:
 * - `argv[0]` must be a whitelisted command head (native read tools carry paths instead);
 * - every flag must appear in that command's flag allowlist — an unknown flag is refused,
 *   never ignored, so `sed -i`, `find -delete`/`-exec` and `rg --pre` cannot slip through;
 * - a tool named after a command must run exactly that command;
 * - every path argument must be one of the declared paths.
 */
function checkArgv(tool: string, argv: readonly string[], declaredSet: ReadonlySet<string>, argvFiles: string[]): string | undefined {
  if (NATIVE_READ_TOOL_NAMES.includes(tool)) {
    // Native read tools take paths only: no command head, no flags.
    for (const value of argv) {
      if (value.startsWith('-')) return 'native_tool_flag_not_allowed';
      if (!declaredSet.has(resolve(value))) return 'argv_path_not_declared';
    }
    return undefined;
  }
  const head = argv[0]!;
  if (!READ_ONLY_SHELL_COMMANDS.includes(head)) return 'command_not_allowed';
  // A tool named after a command must run exactly that command: `cat` cannot run `sed`.
  if (READ_ONLY_SHELL_COMMANDS.includes(tool) && tool !== head) return 'tool_command_mismatch';
  const spec = COMMAND_SPECS[head];
  if (!spec) return 'command_not_allowed';
  const start = spec.subcommands ? 2 : 1;
  if (spec.subcommands) {
    const sub = argv[1];
    if (!sub || !spec.subcommands.has(sub)) return 'subcommand_not_allowed';
  }
  let opaque = 0;
  let patternSeen = false;
  let afterSeparator = false;
  let positionalSeen = false;
  let fileOperands = 0;
  // `rg --files <dir>` takes a path, not a pattern: with that flag the positional role is
  // a file operand and no pattern slot is required.
  // Only flags BEFORE `--` count: after `--` every token is a file operand.
  const separatorAt = argv.indexOf('--', start);
  const patternOptional = spec.noPatternFlags !== undefined
    && argv.slice(start, separatorAt < 0 ? undefined : separatorAt).some(value => spec.noPatternFlags!.has(value));
  const positionalMode: 'files' | 'pattern-files' | 'script-files' | 'refs' = patternOptional ? 'files' : spec.positional;
  for (let index = start; index < argv.length; index++) {
    const value = argv[index]!;
    // MUST-2 (CR4): only the FIRST `--` that appears before any positional is a separator.
    // A later `--` (or a `--` after an operand) is a FILE operand for BSD tools.
    if (value === '--' && !afterSeparator && !positionalSeen) { afterSeparator = true; continue; }
    // MUST-2-B: after the separator every token is a FILE operand, even `-e`/`--regexp`
    // or a second `--`; it must never be consumed as a flag or a pattern flag.
    if (afterSeparator) {
      if (!declaredSet.has(resolve(value))) return 'argv_path_not_declared';
      fileOperands++;
      positionalSeen = true;
      argvFiles.push(resolve(value));
      continue;
    }
    // MUST-1 (CR4): BSD tools stop option parsing at the first positional operand. Any
    // `-` token after that would be read as a FILE named e.g. `-n`; refuse it instead of
    // treating it as a flag.
    if (positionalSeen && value.startsWith('-')) return 'flag_after_positional_not_allowed';
    if (spec.valueFlags.has(value)) {
      // A pattern flag (`grep -e`) consumes the NEXT argv entry as the PATTERN. That entry is
      // never a file operand, and no positional pattern slot stays open afterwards.
      if (spec.patternFlags?.has(value)) patternSeen = true;
      index++;
      continue;
    }
    if (value.startsWith('-')) {
      if (!spec.flags.has(value)) return 'flag_not_allowed';
      continue;
    }
    // Positional roles are fixed by position, never by the token's shape. A path-like
    // token in the single pattern/ref/script slot is REFUSED outright instead of being
    // reclassified as a file operand (which would shift the next bare token into the
    // pattern slot — MUST-2-A).
    const wantsOpaque = positionalMode === 'pattern-files' ? !patternSeen
      : positionalMode === 'script-files' ? opaque === 0
      : positionalMode === 'refs';
    if (wantsOpaque && looksLikePath(value)) {
      return 'opaque_slot_looks_like_path';
    }
    if (!wantsOpaque) {
      if (!declaredSet.has(resolve(value))) return 'argv_path_not_declared';
      fileOperands++;
      positionalSeen = true;
      argvFiles.push(resolve(value));
      continue;
    }
    opaque++;
    if (opaque > (spec.opaqueMax ?? 1)) return 'too_many_opaque_arguments';
    if (positionalMode === 'script-files' && !/^\d+(,\d+)?[pd]$/.test(value)) return 'sed_script_not_allowed';
    if (positionalMode === 'refs' && !/^[A-Za-z0-9._^~/-]+$/.test(value)) return 'git_ref_not_allowed';
    if (positionalMode === 'pattern-files') patternSeen = true;
    positionalSeen = true;
  }
  if (positionalMode === 'pattern-files' && !patternSeen) return 'pattern_missing';
  // A file-taking command without a file operand would read STDIN instead of a declared
  // file, which is not a declared read at all.
  if ((positionalMode === 'files' || positionalMode === 'pattern-files' || positionalMode === 'script-files') && fileOperands === 0) return 'file_operand_missing';
  if (spec.require && !spec.require(argv)) return 'command_requirements_not_met';
  return undefined;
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
  const toolKey = tool.toLowerCase();
  const argv = request.argv ?? [];
  if (!argv.length || argv.length > 64 || !argv.every(value => typeof value === 'string' && value.length > 0 && noControl(value) && !SHELL_META.test(value))) {
    return escalate('argv_invalid');
  }
  // S3 (CR4): no argv token may carry a `..` path segment; the file operands are also
  // resolved through realpath below, not merely compared lexically.
  if (argv.some(value => TRAVERSAL.test(value))) return escalate('argv_path_traversal');
  const paths = request.paths ?? [];
  if (!paths.length || paths.length > 32) return escalate('paths_invalid');
  if (!paths.every(value => typeof value === 'string' && isAbsolute(value) && noControl(value) && !TRAVERSAL.test(value))) {
    return escalate('path_not_absolute_or_traversal');
  }
  const roots = await canonicalRoots(config.roots);
  if (!roots.length) return escalate('no_allowed_roots');
  const declaredSet = new Set(paths.map(path => resolve(path)));
  // The argv must be a known read-only invocation: the command head is whitelisted and every
  // flag is on that command's allowlist. A caller cannot declare a safe file and then run a
  // different (or write-capable) command against it.
  const argvFiles: string[] = [];
  const argvProblem = checkArgv(toolKey, argv, declaredSet, argvFiles);
  if (argvProblem) return escalate(argvProblem);
  // Every file operand taken from argv must resolve through the filesystem to inside an
  // allowed root (not just match a declared path string).
  for (const file of argvFiles) {
    let real: string;
    try { real = await realpath(resolve(file)); }
    catch { return escalate('argv_path_does_not_exist'); }
    if (!roots.some(root => within(root, real))) return escalate('argv_symlink_or_path_escape');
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
