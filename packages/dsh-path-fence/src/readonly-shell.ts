/**
 * Strict read-only shell command parser (T3 MVP).
 *
 * This is a recogniser, not a shell. It accepts only a tiny, unambiguous argv
 * grammar and rejects everything else. It never interprets quotes, escapes,
 * expansions, redirects, pipelines, chaining or background operators. The
 * output is a candidate plan only: this module does not rewrite argv, execute
 * it, or claim to be a sandbox. `tools/pre-execute` may only
 * allow/deny/cancel/ask; the real argv replacement is owned by the host/DSH
 * execution layer or `ctx.sandboxPolicy`. `ctx.sandbox.confine()` and its
 * fail-closed `SANDBOX_UNAVAILABLE` provider live in `sandbox-provider.ts`;
 * switching the sandbox provider in a profile is a deployment change, not
 * part of this module.
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

export interface ReadOnlyShellCommand {
  /** Canonical command head, e.g. `git status` or `cat`. */
  command: string;
  /** Candidate argv for a host/ctx.sandboxPolicy to adopt; no shell, no glob expansion. */
  argv: string[];
  /** Absolute file arguments that were checked against the allowed roots. */
  paths: string[];
}

export type ParseResult =
  | { ok: true; value: ReadOnlyShellCommand }
  | { ok: false; reason: string };

/** Characters that could introduce shell syntax, expansion or a second command. */
const FORBIDDEN = /[^\x20-\x7e]|[|;&<>$`\\"'(){}[\]*?!#~%^]/;
/** A conservative token alphabet: paths, flags, git refs, numbers, simple glob-free patterns. */
const TOKEN = /^[A-Za-z0-9_./:@=+,-]+$/;
const TRAVERSAL = /(^|\/)\.\.(\/|$)/;

const SIMPLE_COMMANDS = new Set(['cat', 'ls', 'rg', 'grep', 'head', 'tail', 'wc', 'find']);
const GIT_SUBCOMMANDS = new Set(['status', 'log', 'show']);
const FLAGS = new Set(['--', '-n', '--oneline', '--stat', '--short', '-l', '-a', '-A', '--name-only', '--files', '--hidden', '-maxdepth']);

function within(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = root.endsWith(sep) ? root.slice(0, -1) : root;
  const from = rel === '' ? sep : rel;
  return target === from || target.startsWith(`${from}${sep}`);
}

/**
 * Canonicalise a path through the filesystem so a symlink inside an allowed root
 * cannot point outside it.
 *
 * A path that does not exist yet is canonicalised through its deepest existing
 * ancestor, so a not-yet-created file under a symlinked directory is still checked
 * against the real parent.
 *
 * TOCTOU: the check and the later execution are two separate steps, so a hostile
 * process could swap a path in between. This function is therefore only the
 * pre-flight gate; the authoritative boundary is the sandbox that actually runs
 * the command (`ctx.sandbox.confine` with `network: 'none'`), which resolves
 * paths again inside the kernel-level confinement.
 */
function canonicalize(target: string): string {
  let current = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Parse one command line under the MVP allowlist. `allowedRoots` must be canonical
 * absolute roots; any path argument outside them fails closed.
 */
export function parseReadOnlyShell(line: string, allowedRoots: readonly string[], cwd?: string): ParseResult {
  if (typeof line !== 'string' || !line.trim()) return { ok: false, reason: 'empty' };
  if (FORBIDDEN.test(line)) return { ok: false, reason: 'shell_syntax' };
  const tokens = line.trim().split(/\s+/);
  if (tokens.some(token => !TOKEN.test(token))) return { ok: false, reason: 'token_alphabet' };
  if (tokens.some(token => token.includes('..'))) return { ok: false, reason: 'traversal' };
  const [head, ...rest] = tokens;
  if (!head) return { ok: false, reason: 'empty' };

  let command: string;
  let args: string[];
  if (head === 'git') {
    const sub = rest[0];
    if (!sub || !GIT_SUBCOMMANDS.has(sub)) return { ok: false, reason: 'git_subcommand_not_allowed' };
    command = `git ${sub}`;
    args = rest.slice(1);
  } else if (head === 'sed') {
    if (rest[0] !== '-n' || !/^\d+(,\d+)?[pd]$/.test(rest[1] ?? '')) return { ok: false, reason: 'sed_requires_print_script' };
    command = 'sed';
    args = rest;
  } else if (SIMPLE_COMMANDS.has(head)) {
    command = head;
    args = rest;
  } else {
    return { ok: false, reason: 'command_not_allowed' };
  }

  const roots = allowedRoots.filter(root => typeof root === 'string' && isAbsolute(root) && !TRAVERSAL.test(root)).map(root => canonicalize(root));
  const paths: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('-')) {
      if (!FLAGS.has(arg)) return { ok: false, reason: 'flag_not_allowed' };
      continue;
    }
    if (command === 'sed' && /^\d+(,\d+)?[pd]$/.test(arg)) continue;
    if (command.startsWith('git ') && /^[A-Za-z0-9._/@=+,-]+$/.test(arg) && !arg.includes('/')) continue; // a ref, not a path
    const absolute = isAbsolute(arg) ? resolve(arg) : cwd ? resolve(cwd, arg) : undefined;
    if (!absolute) return { ok: false, reason: 'path_outside_roots' };
    // The REAL path must stay inside a real root: a symlink under an allowed root that
    // points outside it is an escape, not a path inside the root.
    const real = canonicalize(absolute);
    if (!roots.some(root => within(root, real))) return { ok: false, reason: 'path_outside_roots' };
    paths.push(absolute);
  }
  return { ok: true, value: { command, argv: tokens, paths } };
}

/**
 * The plan handed to the caller. Execution requires an explicit sandbox
 * capability: read-only filesystem, no network, and no unconfined fallback.
 */
export interface ReadOnlyShellPlan {
  argv: string[];
  paths: string[];
  mode: 'read-only';
  network: 'none';
  dryRun: boolean;
  sandboxRequired: true;
}

/** Build the candidate plan; the caller must enforce it via the host sandbox contract. */
export function planReadOnlyShell(parsed: ReadOnlyShellCommand, dryRun: boolean): ReadOnlyShellPlan {
  return { argv: parsed.argv, paths: parsed.paths, mode: 'read-only', network: 'none', dryRun, sandboxRequired: true };
}
