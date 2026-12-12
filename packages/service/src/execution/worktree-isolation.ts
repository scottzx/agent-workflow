/** Managed git-worktree isolation for declarative A2A dispatch. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const worktreeIsolationSchema = z.object({
  isolation: z.literal('worktree'),
  isolationMerge: z.enum(['ff-only']).optional(),
}).strict();
export type WorktreeIsolationInput = z.infer<typeof worktreeIsolationSchema>;

export const worktreeIsolationRecordSchema = z.object({
  token: z.string().min(1),
  jobId: z.string().optional(),
  repoRoot: z.string().min(1),
  originalCwd: z.string().min(1),
  worktreePath: z.string().min(1),
  managedRoot: z.string().min(1),
  executionCwd: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  mergePolicy: z.enum(['manual', 'ff-only']),
  status: z.enum(['active', 'awaiting_manual_merge', 'merged', 'removed', 'cleanup_failed']),
  createdAt: z.string(),
  acceptedAt: z.string().optional(),
  headCommit: z.string().optional(),
  dirty: z.boolean().optional(),
  changedFiles: z.array(z.string()).optional(),
  generatedDirtyPrefixes: z.array(z.string()).optional(),
  diff: z.string().optional(),
  diffDigest: z.string().optional(),
  diffTruncated: z.boolean().optional(),
  cleanupError: z.string().optional(),
}).strict();
export type WorktreeIsolationRecord = z.infer<typeof worktreeIsolationRecordSchema>;

const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,160}$/;
const DIFF_MAX_BYTES = 2 * 1024 * 1024;

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout;
}

/** Stream a bounded diff while hashing the full byte stream; never buffer an unbounded binary patch. */
function gitDiffCapped(cwd: string, baseCommit: string): Promise<{ diff: string; diffDigest: string; diffTruncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, 'diff', '--binary', baseCommit], { stdio: ['ignore', 'pipe', 'pipe'] });
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let stderr = '';
    child.stdout.on('data', chunk => {
      const buffer = Buffer.from(chunk);
      hash.update(buffer);
      if (!truncated) {
        const remaining = DIFF_MAX_BYTES + 1 - bytes;
        if (buffer.length <= remaining) { chunks.push(buffer); bytes += buffer.length; }
        else { chunks.push(buffer.subarray(0, Math.max(0, remaining))); bytes += Math.max(0, remaining); truncated = true; }
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`git diff failed: ${stderr.trim()}`));
      const diff = Buffer.concat(chunks).subarray(0, DIFF_MAX_BYTES).toString('utf8');
      resolve({ diff, diffDigest: hash.digest('hex'), diffTruncated: truncated });
    });
  });
}

export async function resolveGitRepository(cwd: string): Promise<{ repoRoot: string; head: string }> {
  const absolute = path.resolve(cwd);
  if (!path.isAbsolute(absolute)) throw new Error('isolation worktree requires an absolute cwd');
  const inside = await git(absolute, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') throw new Error('isolation "worktree" requires a git working directory');
  const repoRoot = await realpath((await gitOk(absolute, ['rev-parse', '--show-toplevel'])).trim());
  const head = (await gitOk(repoRoot, ['rev-parse', 'HEAD'])).trim();
  return { repoRoot, head };
}

export function managedWorktreeRoot(stateDirectory: string): string {
  return path.join(stateDirectory, 'isolation-worktrees');
}

export async function createManagedWorktree(options: {
  stateDirectory: string;
  worktreeRoot?: string;
  originalCwd: string;
  token: string;
  mergePolicy: 'manual' | 'ff-only';
  generatedDirtyPrefixes?: string[];
  now?: () => number;
}): Promise<WorktreeIsolationRecord> {
  const { repoRoot, head } = await resolveGitRepository(options.originalCwd);
  const repoId = createHash('sha256').update(repoRoot).digest('hex').slice(0, 16);
  const root = path.resolve(options.worktreeRoot ?? managedWorktreeRoot(options.stateDirectory));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const managedRoot = await realpath(root);
  const worktreePath = path.join(managedRoot, repoId, options.token);
  const branch = `1acp/isolation/${options.token}`;
  if (!SAFE_BRANCH.test(branch) || branch.includes('..')) throw new Error('Unsafe worktree branch name');
  await mkdir(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  await gitOk(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, head]);
  try {
    const original = await realpath(path.resolve(options.originalCwd));
    const relative = path.relative(repoRoot, original);
    const executionCwd = relative ? path.join(worktreePath, relative) : worktreePath;
    return {
      token: options.token,
      repoRoot,
      originalCwd: original,
      worktreePath,
      managedRoot,
      executionCwd,
      branch,
      baseCommit: head,
      mergePolicy: options.mergePolicy,
      ...(options.generatedDirtyPrefixes?.length ? { generatedDirtyPrefixes: options.generatedDirtyPrefixes } : {}),
      status: 'active',
      createdAt: new Date((options.now ?? Date.now)()).toISOString(),
    };
  } catch (error) {
    await git(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
    await git(repoRoot, ['branch', '-D', branch]);
    throw error;
  }
}

export async function inspectManagedWorktree(record: WorktreeIsolationRecord): Promise<{
  headCommit: string;
  dirty: boolean;
  changedFiles: string[];
  diff: string;
  diffDigest: string;
  diffTruncated: boolean;
}> {
  const headCommit = (await gitOk(record.worktreePath, ['rev-parse', 'HEAD'])).trim();
  const status = (await gitOk(record.worktreePath, ['status', '--porcelain', '--untracked-files=all'])).trim();
  const changedFiles = status ? status.split('\n').map(line => line.slice(3)) : [];
  const capped = await gitDiffCapped(record.worktreePath, record.baseCommit);
  return {
    headCommit,
    dirty: status.length > 0,
    changedFiles,
    diff: capped.diff,
    diffDigest: capped.diffDigest,
    diffTruncated: capped.diffTruncated,
  };
}

export function disallowedDirtyFiles(record: WorktreeIsolationRecord, changedFiles: string[]): string[] {
  const allowed = record.generatedDirtyPrefixes ?? [];
  return changedFiles.filter(file => !allowed.some(prefix => file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)));
}

export async function fastForwardManagedWorktree(record: WorktreeIsolationRecord, expectedHead: string): Promise<{ mergedCommit: string }> {
  const status = await git(record.repoRoot, ['status', '--porcelain', '--untracked-files=no']);
  if (status.code !== 0) throw new Error(`Could not inspect target worktree: ${status.stderr.trim()}`);
  if (status.stdout.trim()) throw new Error('Target working tree has uncommitted changes; ff-only merge refused');
  const inspection = await inspectManagedWorktree(record);
  const disallowed = disallowedDirtyFiles(record, inspection.changedFiles);
  if (disallowed.length) throw new Error(`Isolated worktree has uncommitted changes outside generated projection paths; commit them before ff-only merge: ${disallowed.join(', ')}`);
  await gitOk(record.repoRoot, ['merge', '--ff-only', expectedHead]);
  return { mergedCommit: (await gitOk(record.repoRoot, ['rev-parse', 'HEAD'])).trim() };
}

export async function branchIsMerged(record: WorktreeIsolationRecord): Promise<boolean> {
  const result = await git(record.repoRoot, ['merge-base', '--is-ancestor', record.branch, 'HEAD']);
  return result.code === 0;
}

export async function removeManagedWorktree(record: WorktreeIsolationRecord): Promise<void> {
  const managedRoot = record.managedRoot;
  const resolved = path.resolve(record.worktreePath);
  if (resolved === path.resolve(record.repoRoot) || !resolved.startsWith(path.resolve(managedRoot) + path.sep)) {
    throw new Error('Refusing to remove a path outside the managed worktree root');
  }
  const exists = await stat(resolved).then(() => true).catch(() => false);
  if (exists) await gitOk(record.repoRoot, ['worktree', 'remove', '--force', resolved]);
  const branch = await git(record.repoRoot, ['branch', '-D', record.branch]);
  if (branch.code !== 0 && exists) throw new Error(`Could not delete isolation branch: ${branch.stderr.trim()}`);
}
