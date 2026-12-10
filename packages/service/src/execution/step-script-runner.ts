/** Deterministic, no-shell execution of role checklist program checks. */
import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseChecklist } from '../rsi/checklist.js';
import type { ScriptCheckRunnerResult, StepScriptGateInput } from './step-driver.js';

const execFileAsync = promisify(execFile);
const BUILTIN_CHECKS = new Set(['required_artifacts']);
const MAX_CHECKLIST_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHARS = 16 * 1024;
const SAFE_RELATIVE_SCRIPT = /^[A-Za-z0-9_./-]+\.(?:js|mjs|cjs)$/;
const SAFE_ROLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROLE_PREFIX = /^\.1agents[\\/]roles[\\/]([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const L1_GATE_SCRIPT = /(?:^|\/)l1-gate\.mjs$/;
const UNSAFE_GIT_ENV = new Set([
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_EXEC_PATH', 'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR', 'GIT_PAGER', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_ASKPASS', 'GIT_PROXY_COMMAND',
]);

/** Git commands run by trusted checks must not inherit command/config hooks from the caller. */
export function safeGitEnvironment(worktree?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('GIT_CONFIG_') || UNSAFE_GIT_ENV.has(upper)) delete env[key];
  }
  // This opt-in belongs only to checklist children that explicitly received a worktree.
  delete env.ACP_CHECK_WORKTREE;
  return {
    ...env,
    // Non-L1 checks that need the task directory must opt in explicitly; process.cwd() is the trusted role package.
    ...(worktree !== undefined ? { ACP_CHECK_WORKTREE: worktree } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_COUNT: '9',
    GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
    GIT_CONFIG_KEY_2: 'core.sshCommand', GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'core.pager', GIT_CONFIG_VALUE_3: 'cat',
    GIT_CONFIG_KEY_4: 'diff.external', GIT_CONFIG_VALUE_4: '',
    GIT_CONFIG_KEY_5: 'gpg.program', GIT_CONFIG_VALUE_5: 'false',
    GIT_CONFIG_KEY_6: 'log.showSignature', GIT_CONFIG_VALUE_6: 'false',
    GIT_CONFIG_KEY_7: 'core.askPass', GIT_CONFIG_VALUE_7: 'false',
    GIT_CONFIG_KEY_8: 'core.gitProxy', GIT_CONFIG_VALUE_8: 'none',
  };
}

const escapes = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
};

interface TrustedRoleDirectory {
  /** The host-provided root, retained so absolute script paths can be mapped through /var-style aliases. */
  trustedRoot: string;
  /** Canonical host root and canonical <root>/.1agents/roles/<roleId>. */
  root: string;
  roleDirectory: string;
}

/** Only canonical role packages below host-provided roots are eligible; caller cwd is never a trust root. */
async function safeRoleDirectory(
  roleDir: string,
  trustedRoots: readonly string[] | ((input: StepScriptGateInput) => readonly string[]),
  input: StepScriptGateInput,
): Promise<TrustedRoleDirectory> {
  const roots = typeof trustedRoots === 'function' ? trustedRoots(input) : trustedRoots;
  if (!roots.length) throw new Error('checklist script execution requires host-provided trustedRoots');
  let lastFailure: string | undefined;
  for (const trustedRoot of roots) {
    if (typeof trustedRoot !== 'string' || !trustedRoot.trim()) continue;
    const lexicalRoot = path.resolve(trustedRoot);
    const candidate = path.isAbsolute(roleDir) ? path.resolve(roleDir) : path.resolve(lexicalRoot, roleDir);
    const raw = path.relative(lexicalRoot, candidate);
    const parts = raw.split(/[\\/]/).filter(Boolean);
    const match = ROLE_PREFIX.exec(raw);
    if (!match || !SAFE_ROLE_ID.test(match[1]!)) continue;
    try {
      let current = lexicalRoot;
      for (const part of parts) {
        current = path.join(current, part);
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw new Error('roleDir must not contain symbolic links');
        if (!info.isDirectory()) throw new Error('roleDir must contain only directories');
      }
      const root = await realpath(lexicalRoot);
      const real = await realpath(candidate);
      if (real !== path.join(root, ...parts) || escapes(root, real)) {
        throw new Error('roleDir realpath escapes the canonical role directory');
      }
      return { trustedRoot: lexicalRoot, root, roleDirectory: real };
    } catch (error) {
      // Another host root may legitimately contain the same relative role id, but retain the last
      // concrete path/symlink failure so an exhausted search is diagnosable rather than opaque.
      lastFailure = `${lexicalRoot}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw new Error(`roleDir must resolve to a non-symlink <trustedRoot>/.1agents/roles/<safeRoleId>${lastFailure ? ` (last failure: ${lastFailure})` : ''}`);
}

async function readChecklist(roleDirectory: string): Promise<string> {
  const file = path.join(roleDirectory, 'checklist.json');
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('checklist.json must be a regular non-symlink file');
  if (info.size > MAX_CHECKLIST_BYTES) throw new Error('checklist.json exceeds the 1 MiB limit');
  return readFile(file, 'utf8');
}

function truncated(value: string | Buffer | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.toString();
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated]` : text;
}

async function safeScript(trusted: TrustedRoleDirectory, script: string): Promise<string> {
  if (!SAFE_RELATIVE_SCRIPT.test(script) || script.split(/[\\/]/).includes('..')) {
    throw new Error(`unsafe executable script path: ${script}`);
  }
  const canonicalRelative = script.replaceAll('\\', '/').startsWith('.1agents/roles/');
  let candidate: string;
  if (path.isAbsolute(script)) {
    const relativeToRoot = path.relative(trusted.trustedRoot, script);
    candidate = !escapes(trusted.trustedRoot, script)
      ? path.resolve(trusted.root, relativeToRoot) : path.normalize(script);
  } else {
    // Canonical workspace-relative paths are anchored at the trusted root, never the task worktree.
    candidate = canonicalRelative ? path.resolve(trusted.root, script) : path.resolve(trusted.roleDirectory, script);
  }
  const checksDirectory = path.join(trusted.roleDirectory, 'checks');
  const checksInfo = await lstat(checksDirectory);
  if (!checksInfo.isDirectory() || checksInfo.isSymbolicLink()) throw new Error('role checks must be a regular directory');
  const realChecks = await realpath(checksDirectory);
  if (realChecks !== checksDirectory) throw new Error('role checks realpath escapes the trusted role directory');
  if (escapes(checksDirectory, candidate)) throw new Error(`script escapes <roleDir>/checks: ${script}`);
  let current = checksDirectory;
  for (const part of path.relative(checksDirectory, candidate).split(/[\\/]/).filter(Boolean)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error(`script must not contain symbolic links: ${script}`);
  }
  const real = await realpath(candidate);
  if (real !== candidate || escapes(realChecks, real)) throw new Error(`script realpath escapes <roleDir>/checks: ${script}`);
  if (!(await lstat(real)).isFile()) throw new Error(`script is not a regular file: ${script}`);
  return real;
}

/**
 * Execute each declared non-built-in check through its checklist runner. No roleDir/checklist means no
 * program declarations can be executed: named checks fail closed, while built-in artifact-only gates pass.
 */
export function createChecklistScriptRunner(options?: {
  trustedRoots?: readonly string[] | ((input: StepScriptGateInput) => readonly string[]);
}): (checks: string[], input: StepScriptGateInput) => Promise<ScriptCheckRunnerResult> {
  const trustedRoots = options?.trustedRoots ?? [];
  return async (checks, input) => {
    const declared = checks.filter(check => !BUILTIN_CHECKS.has(check));
    const stdout: string[] = [], stderr: string[] = [];
    if (!declared.length) return { passed: true, stdout: '', stderr: '', summary: 'no program checks declared' };
    const fail = (failedCheck: string, message: string): ScriptCheckRunnerResult => ({
      passed: false, failedCheck, stdout: truncated(stdout.join('\n')), stderr: truncated([stderr.join('\n'), message].filter(Boolean).join('\n')),
    });
    const cwd = input.cwd ?? input.workDir;
    if (!cwd) return fail('script_runner_missing', 'checklist checks require cwd');
    if (!input.roleDir) return fail('script_runner_missing', 'checklist checks require roleDir');
    let runningCheck = declared[0]!;
    try {
      // The task worktree is data for trusted checks, never their process working directory or trust root.
      // realpath also makes the --worktree argument canonical and fails closed when cwd disappeared.
      const worktree = await realpath(cwd);
      const role = await safeRoleDirectory(input.roleDir, trustedRoots, input);
      const roleDirectory = role.roleDirectory;
      // Bound the raw bytes as well as lstat: a file must not grow into an unbounded read.
      const text = await readChecklist(roleDirectory);
      if (Buffer.byteLength(text) > MAX_CHECKLIST_BYTES) throw new Error('checklist.json exceeds the 1 MiB limit');
      const checklist = parseChecklist(JSON.parse(text));
      for (const check of declared) {
        runningCheck = check;
        const item = checklist.items.find(entry => entry.id === check && entry.kind === 'program');
        if (!item?.runner?.cmd?.length) return fail(check, `program check "${check}" is missing or has no runner.cmd`);
        const [exe, ...args] = item.runner.cmd;
        if (!exe) return fail(check, `program check "${check}" has an empty runner.cmd`);
        let executable = exe, safeArgs = args;
        if (exe === 'node' || exe === process.execPath) {
          const script = args[0];
          if (!script) return fail(check, `program check "${check}" requires a script argument`);
          executable = exe === 'node' ? process.execPath : exe;
          safeArgs = [await safeScript(role, script), ...args.slice(1)];
        } else if (SAFE_RELATIVE_SCRIPT.test(exe) && !exe.split(/[\\/]/).includes('..')) {
          executable = await safeScript(role, exe);
        } else {
          return fail(check, `program check "${check}" uses an executable outside the allowlist: ${exe}`);
        }
        // Only the known L1 gate receives these flags; arbitrary no-argument check scripts stay untouched.
        if (L1_GATE_SCRIPT.test(executable) || (safeArgs[0] && L1_GATE_SCRIPT.test(safeArgs[0]))) {
          let hasWorktree = false, hasRoleDir = false;
          for (let index = 0; index < safeArgs.length; index += 1) {
            if (safeArgs[index] !== '--worktree' && safeArgs[index] !== '--role-dir') continue;
            if (index + 1 >= safeArgs.length) return fail(check, `program check "${check}" has a dangling ${safeArgs[index]}`);
            if (safeArgs[index] === '--worktree') {
              safeArgs[++index] = worktree;
              hasWorktree = true;
            } else {
              safeArgs[++index] = roleDirectory;
              hasRoleDir = true;
            }
          }
          if (!hasWorktree) safeArgs.push('--worktree', worktree);
          if (!hasRoleDir) safeArgs.push('--role-dir', roleDirectory);
        }
        const result = await execFileAsync(executable, safeArgs, {
          cwd: roleDirectory, env: safeGitEnvironment(worktree), timeout: item.runner.timeoutMs ?? 60_000,
          maxBuffer: MAX_OUTPUT_CHARS * 2, encoding: 'utf8',
        });
        stdout.push(`[${check}]\n${result.stdout ?? ''}`);
        stderr.push(`[${check}]\n${result.stderr ?? ''}`);
      }
      return { passed: true, stdout: truncated(stdout.join('\n')), stderr: truncated(stderr.join('\n')), summary: `${declared.length} program check(s) passed` };
    } catch (error) {
      const failure = error as { code?: string | number; stdout?: string; stderr?: string; message?: string };
      // A child exit is a product bounce for the specific check, not a runner configuration error.
      if (failure.stdout) stdout.push(`[${runningCheck}]\n${failure.stdout}`);
      if (failure.stderr) stderr.push(`[${runningCheck}]\n${failure.stderr}`);
      return { passed: false, failedCheck: runningCheck,
        stdout: truncated(stdout.join('\n')), stderr: truncated([stderr.join('\n'), failure.message ?? String(error)].filter(Boolean).join('\n')) };
    }
  };
}
