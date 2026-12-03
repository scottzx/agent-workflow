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
const SAFE_RELATIVE_SCRIPT = /^[A-Za-z0-9_./-]+\.(?:[cm]?js|mjs|cjs)$/;
const L1_GATE_SCRIPT = /(?:^|\/)l1-gate\.mjs$/;

const escapes = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
};

/** Resolve a role directory without allowing traversal or a symlinked alias outside cwd. */
async function safeRoleDirectory(cwd: string, roleDir: string): Promise<string> {
  const raw = path.isAbsolute(roleDir) ? path.relative(cwd, roleDir) : roleDir;
  if (!raw || raw.split(/[\\/]/).includes('..') || path.isAbsolute(raw)) throw new Error('roleDir must be a safe path inside cwd');
  const root = await realpath(cwd);
  const candidate = path.resolve(cwd, raw);
  // lstat every component, including the final directory, so an in-tree symlink cannot redirect reads.
  const parts = raw.split(/[\\/]/).filter(Boolean);
  let current = cwd;
  for (const part of parts) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error('roleDir must not contain symbolic links');
  }
  const real = await realpath(candidate);
  if (escapes(root, real)) throw new Error('roleDir realpath escapes cwd');
  return real;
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

async function safeScript(cwd: string, script: string): Promise<string> {
  if (!SAFE_RELATIVE_SCRIPT.test(script) || script.split(/[\\/]/).includes('..') || path.isAbsolute(script)) {
    throw new Error(`unsafe executable script path: ${script}`);
  }
  let current = cwd;
  for (const part of script.split('/').filter(Boolean)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error(`script must not contain symbolic links: ${script}`);
  }
  const real = await realpath(path.resolve(cwd, script));
  if (escapes(await realpath(cwd), real)) throw new Error(`script realpath escapes cwd: ${script}`);
  return real;
}

/**
 * Execute each declared non-built-in check through its checklist runner. No roleDir/checklist means no
 * program declarations can be executed: named checks fail closed, while built-in artifact-only gates pass.
 */
export function createChecklistScriptRunner(): (checks: string[], input: StepScriptGateInput) => Promise<ScriptCheckRunnerResult> {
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
      const roleDirectory = await safeRoleDirectory(cwd, input.roleDir);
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
          safeArgs = [await safeScript(cwd, script), ...args.slice(1)];
        } else if (SAFE_RELATIVE_SCRIPT.test(exe) && !exe.split(/[\\/]/).includes('..')) {
          executable = await safeScript(cwd, exe);
        } else {
          return fail(check, `program check "${check}" uses an executable outside the allowlist: ${exe}`);
        }
        // Only the known L1 gate receives these flags; arbitrary no-argument check scripts stay untouched.
        if (safeArgs[0] && L1_GATE_SCRIPT.test(safeArgs[0])) {
          if (!safeArgs.includes('--worktree')) safeArgs.push('--worktree', cwd);
          if (!safeArgs.includes('--role-dir')) safeArgs.push('--role-dir', roleDirectory);
        }
        const result = await execFileAsync(executable, safeArgs, {
          cwd, timeout: item.runner.timeoutMs ?? 60_000, maxBuffer: MAX_OUTPUT_CHARS * 2, encoding: 'utf8',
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
