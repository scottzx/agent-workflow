/**
 * Session-level workspace environment provisioning backed by Magpie Library.
 *
 * First-class environment manifests live under `.1agents/environments/<envId>.magpie.json`
 * (produced by `magpie library project export <dir> <file>`). 1ACP no longer copies or symlinks
 * skills, plugins, hooks, MCP servers, or slash commands into working directories; instead it
 * validates the manifest, records its SHA-256 digest in the execution ledger, and delegates
 * workspace assembly/cleanup to Magpie (`magpie library project apply` / `rm`).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CompanionSessionEnvironment } from './step-orchestration.js';

const execFileAsync = promisify(execFile);

export const ENVIRONMENTS_DIRECTORY = '.1agents/environments';
export const ENVIRONMENT_FILE_SUFFIX = '.magpie.json';
export const ENVIRONMENT_FILE_MAX_BYTES = 1024 * 1024;
export const ENVIRONMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const MACOS_MAGPIE_BIN = '/Applications/magpie.app/Contents/MacOS/magpie';

export const magpieProjectManifestSchema = z.object({
  kind: z.literal('magpie-project'),
  version: z.number().int().positive(),
  dir: z.string().optional(),
  instr: z.unknown().optional(),
  instrAgents: z.unknown().optional(),
  need: z.record(z.string(), z.unknown()),
}).passthrough().superRefine((value, ctx) => {
  const hasInstr = typeof value.instr === 'string' ? value.instr.trim().length > 0 : value.instr !== undefined && value.instr !== null;
  const hasInstrAgents = Array.isArray(value.instrAgents) ? value.instrAgents.length > 0 : value.instrAgents !== undefined && value.instrAgents !== null;
  if (hasInstr || hasInstrAgents) {
    ctx.addIssue({
      code: 'custom',
      path: [hasInstr ? 'instr' : 'instrAgents'],
      message: 'Magpie environment manifests must not set instr/instrAgents (do not let Magpie mutate AGENTS.md / CLAUDE.md; keep instructions in ROLE.md / QA.md and entryCommand)',
    });
  }
});

export type MagpieProjectManifest = z.infer<typeof magpieProjectManifestSchema>;

export interface EnvironmentManifestRecord {
  environmentId: string;
  relativePath: string;
  absolutePath: string;
  manifestDigest: string;
  manifest: MagpieProjectManifest;
  content: string;
}

export type WorkspaceProvisionReceipt = CompanionSessionEnvironment;

export interface WorkspaceProvisionPrepareInput {
  projectRoot: string;
  cwd: string;
  environmentId: string;
  requireGitAnchor?: boolean;
}

export interface WorkspaceProvisionCleanupInput {
  cwd: string;
  keepFiles?: boolean;
}

export interface WorkspaceProvisioner {
  prepare(input: WorkspaceProvisionPrepareInput): Promise<WorkspaceProvisionReceipt>;
  cleanup(input: WorkspaceProvisionCleanupInput): Promise<void>;
}

export class WorkspaceProvisionError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_ENVIRONMENT_ID' | 'MANIFEST_UNAVAILABLE' | 'INVALID_MANIFEST' | 'INVALID_WORKSPACE' | 'SESSION_ENV_CONFLICT' | 'MAGPIE_UNAVAILABLE' | 'PROVISION_FAILED' = 'PROVISION_FAILED',
  ) {
    super(message);
    this.name = 'WorkspaceProvisionError';
  }
}

export type CommandExecResult = { stdout: string; stderr: string };
export type CommandExecFn = (file: string, args: string[]) => Promise<CommandExecResult>;

function sameOrInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function assertSafeEnvironmentId(environmentId: string): string {
  if (typeof environmentId !== 'string' || !ENVIRONMENT_ID.test(environmentId) || environmentId.includes('..')) {
    throw new WorkspaceProvisionError(`Invalid environment id: ${String(environmentId).slice(0, 64)}`, 'INVALID_ENVIRONMENT_ID');
  }
  return environmentId;
}

export async function readEnvironmentManifest(projectRoot: string, environmentId: string): Promise<EnvironmentManifestRecord> {
  const safeId = assertSafeEnvironmentId(environmentId);
  const envDir = resolve(projectRoot, ENVIRONMENTS_DIRECTORY);
  let envDirReal: string;
  try {
    envDirReal = await realpath(envDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceProvisionError(`Environments directory not found: ${ENVIRONMENTS_DIRECTORY}`, 'MANIFEST_UNAVAILABLE');
    }
    throw error;
  }

  const fileName = `${safeId}${ENVIRONMENT_FILE_SUFFIX}`;
  const relativePath = `${ENVIRONMENTS_DIRECTORY}/${fileName}`;
  const filePath = join(envDirReal, fileName);

  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceProvisionError(`Environment manifest not found: ${relativePath}`, 'MANIFEST_UNAVAILABLE');
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new WorkspaceProvisionError(`Refusing symlinked environment manifest: ${relativePath}`, 'INVALID_MANIFEST');
  }
  if (!info.isFile()) {
    throw new WorkspaceProvisionError(`Environment manifest is not a regular file: ${relativePath}`, 'INVALID_MANIFEST');
  }
  if (info.size > ENVIRONMENT_FILE_MAX_BYTES) {
    throw new WorkspaceProvisionError(`Environment manifest exceeds ${ENVIRONMENT_FILE_MAX_BYTES} bytes: ${relativePath}`, 'INVALID_MANIFEST');
  }

  const fileReal = await realpath(filePath);
  if (!sameOrInside(envDirReal, fileReal)) {
    throw new WorkspaceProvisionError(`Environment manifest escapes ${ENVIRONMENTS_DIRECTORY}: ${relativePath}`, 'INVALID_MANIFEST');
  }

  const content = await readFile(fileReal, 'utf8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch (error) {
    throw new WorkspaceProvisionError(`Invalid JSON in environment manifest ${relativePath}: ${(error as Error).message}`, 'INVALID_MANIFEST');
  }
  const parsed = magpieProjectManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new WorkspaceProvisionError(
      `Invalid Magpie project manifest ${relativePath}: ${parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
      'INVALID_MANIFEST',
    );
  }

  const manifestDigest = createHash('sha256').update(content, 'utf8').digest('hex');
  return {
    environmentId: safeId,
    relativePath,
    absolutePath: fileReal,
    manifestDigest,
    manifest: parsed.data,
    content,
  };
}

export async function listEnvironmentManifests(projectRoot: string): Promise<EnvironmentManifestRecord[]> {
  const envDir = resolve(projectRoot, ENVIRONMENTS_DIRECTORY);
  let entries;
  try {
    entries = await readdir(envDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: EnvironmentManifestRecord[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(ENVIRONMENT_FILE_SUFFIX)) continue;
    const id = entry.name.slice(0, -ENVIRONMENT_FILE_SUFFIX.length);
    if (!ENVIRONMENT_ID.test(id)) continue;
    records.push(await readEnvironmentManifest(projectRoot, id));
  }
  return records.sort((a, b) => a.environmentId.localeCompare(b.environmentId));
}

export interface SessionEnvironmentBinding {
  role: string;
  environmentId?: string;
  cwd?: string;
}

/**
 * Fail closed when two sessions in the same workflow bind different Magpie environments to the
 * same working directory: `magpie library project apply` mutates the directory's agent files, so
 * sibling sessions with different environments must run in distinct worktrees/cwds.
 */
export async function assertDistinctSessionEnvironmentCwds(bindings: SessionEnvironmentBinding[]): Promise<void> {
  const byCwd = new Map<string, { role: string; environmentId: string }>();
  for (const binding of bindings) {
    if (!binding.environmentId || !binding.cwd) continue;
    const normalized = await realpath(binding.cwd).catch(() => resolve(binding.cwd!));
    const existing = byCwd.get(normalized);
    if (existing && existing.environmentId !== binding.environmentId) {
      throw new WorkspaceProvisionError(
        `Session '${binding.role}' (environment '${binding.environmentId}') conflicts with session '${existing.role}' (environment '${existing.environmentId}') on shared cwd ${normalized}; assign separate worktrees/cwds`,
        'SESSION_ENV_CONFLICT',
      );
    }
    byCwd.set(normalized, { role: binding.role, environmentId: binding.environmentId });
  }
}

async function assertWorkspaceDir(cwd: string, requireGitAnchor: boolean): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) {
    throw new WorkspaceProvisionError(`Workspace cwd must be an absolute path: ${cwd}`, 'INVALID_WORKSPACE');
  }
  let info;
  try {
    info = await stat(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkspaceProvisionError(`Workspace directory does not exist: ${cwd}`, 'INVALID_WORKSPACE');
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new WorkspaceProvisionError(`Workspace path is not a directory: ${cwd}`, 'INVALID_WORKSPACE');
  }
  const cwdReal = await realpath(cwd);
  if (requireGitAnchor) {
    const gitPath = join(cwdReal, '.git');
    const gitInfo = await stat(gitPath).catch(() => undefined);
    if (!gitInfo || (!gitInfo.isFile() && !gitInfo.isDirectory())) {
      throw new WorkspaceProvisionError(`Refusing to provision ${cwdReal}: missing .git anchor`, 'INVALID_WORKSPACE');
    }
  }
  return cwdReal;
}

export async function resolveMagpieBinary(explicitBin?: string): Promise<string> {
  const candidates = [
    explicitBin,
    process.env.MAGPIE_BIN,
    process.platform === 'darwin' ? MACOS_MAGPIE_BIN : undefined,
    'magpie',
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);

  for (const candidate of candidates) {
    if (candidate === 'magpie') return candidate;
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return 'magpie';
}

const defaultExec: CommandExecFn = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 4 * 1024 * 1024 });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export interface MagpieWorkspaceProvisionerOptions {
  magpieBin?: string;
  exec?: CommandExecFn;
  now?: () => string;
}

export class MagpieWorkspaceProvisioner implements WorkspaceProvisioner {
  private readonly magpieBin?: string;
  private readonly exec: CommandExecFn;
  private readonly now: () => string;

  constructor(options: MagpieWorkspaceProvisionerOptions = {}) {
    this.magpieBin = options.magpieBin;
    this.exec = options.exec ?? defaultExec;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async prepare(input: WorkspaceProvisionPrepareInput): Promise<WorkspaceProvisionReceipt> {
    const manifest = await readEnvironmentManifest(input.projectRoot, input.environmentId);
    const cwdReal = await assertWorkspaceDir(input.cwd, input.requireGitAnchor ?? false);
    const bin = await resolveMagpieBinary(this.magpieBin);
    try {
      await this.exec(bin, ['library', 'project', 'apply', manifest.absolutePath, cwdReal]);
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (err.code === 'ENOENT') {
        throw new WorkspaceProvisionError(
          `Magpie CLI not found (${bin}); install Magpie or set MAGPIE_BIN`,
          'MAGPIE_UNAVAILABLE',
        );
      }
      const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join(' | ').trim();
      throw new WorkspaceProvisionError(
        `Failed to apply Magpie environment '${manifest.environmentId}' to ${cwdReal}: ${detail}`,
        'PROVISION_FAILED',
      );
    }
    return {
      environmentId: manifest.environmentId,
      manifestPath: manifest.relativePath,
      manifestDigest: manifest.manifestDigest,
      provider: 'magpie',
      cwd: cwdReal,
      appliedAt: this.now(),
    };
  }

  async cleanup(input: WorkspaceProvisionCleanupInput): Promise<void> {
    const cwdReal = await assertWorkspaceDir(input.cwd, false);
    const bin = await resolveMagpieBinary(this.magpieBin);
    const args = ['library', 'project', 'rm', cwdReal, ...(input.keepFiles ? ['--keep-files'] : [])];
    try {
      await this.exec(bin, args);
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (err.code === 'ENOENT') {
        throw new WorkspaceProvisionError(
          `Magpie CLI not found (${bin}); install Magpie or set MAGPIE_BIN`,
          'MAGPIE_UNAVAILABLE',
        );
      }
      const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join(' | ').trim();
      throw new WorkspaceProvisionError(
        `Failed to remove Magpie environment from ${cwdReal}: ${detail}`,
        'PROVISION_FAILED',
      );
    }
  }
}

export type WorkspaceProvisionerMode = 'auto' | 'magpie' | 'noop';

export interface NoopWorkspaceProvisionerOptions {
  now?: () => string;
  degradedReason?: string;
}

/**
 * No-op provisioner: validates the manifest (recording its SHA-256 digest for ledger telemetry)
 * without requiring Magpie or mutating the working directory, letting the model explore freely
 * or use pre-baked container/manual workspace assets.
 */
export class NoopWorkspaceProvisioner implements WorkspaceProvisioner {
  private readonly now: () => string;
  private readonly degradedReason?: string;

  constructor(options: NoopWorkspaceProvisionerOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.degradedReason = options.degradedReason;
  }

  async prepare(input: WorkspaceProvisionPrepareInput): Promise<WorkspaceProvisionReceipt> {
    const manifest = await readEnvironmentManifest(input.projectRoot, input.environmentId);
    const cwdReal = await assertWorkspaceDir(input.cwd, input.requireGitAnchor ?? false);
    return {
      environmentId: manifest.environmentId,
      manifestPath: manifest.relativePath,
      manifestDigest: manifest.manifestDigest,
      provider: 'noop',
      cwd: cwdReal,
      appliedAt: this.now(),
      ...(this.degradedReason ? { degradedReason: this.degradedReason } : {}),
    };
  }

  async cleanup(_input: WorkspaceProvisionCleanupInput): Promise<void> {
    // No files were materialized by noop.
  }
}

/**
 * Auto provisioner: tries Magpie when installed; if Magpie CLI is unavailable (`MAGPIE_UNAVAILABLE`),
 * degrades cleanly to `NoopWorkspaceProvisioner` with `degradedReason: 'magpie_unavailable'`.
 * Manifest errors and workspace conflicts still fail closed.
 */
export class AutoWorkspaceProvisioner implements WorkspaceProvisioner {
  private readonly magpie: MagpieWorkspaceProvisioner;
  private readonly noop: NoopWorkspaceProvisioner;

  constructor(options: MagpieWorkspaceProvisionerOptions = {}) {
    this.magpie = new MagpieWorkspaceProvisioner(options);
    this.noop = new NoopWorkspaceProvisioner({ now: options.now, degradedReason: 'magpie_unavailable' });
  }

  async prepare(input: WorkspaceProvisionPrepareInput): Promise<WorkspaceProvisionReceipt> {
    try {
      return await this.magpie.prepare(input);
    } catch (error) {
      if (error instanceof WorkspaceProvisionError && error.code === 'MAGPIE_UNAVAILABLE') {
        return this.noop.prepare(input);
      }
      throw error;
    }
  }

  async cleanup(input: WorkspaceProvisionCleanupInput): Promise<void> {
    try {
      await this.magpie.cleanup(input);
    } catch (error) {
      if (error instanceof WorkspaceProvisionError && error.code === 'MAGPIE_UNAVAILABLE') {
        return;
      }
      throw error;
    }
  }
}

export function resolveWorkspaceProvisionerMode(explicit?: WorkspaceProvisionerMode): WorkspaceProvisionerMode {
  const raw = explicit ?? (process.env.ACP_WORKSPACE_PROVISIONER?.trim().toLowerCase() as WorkspaceProvisionerMode | undefined);
  if (raw === 'noop' || raw === 'magpie' || raw === 'auto') return raw;
  return 'auto';
}

export function createWorkspaceProvisioner(
  options: MagpieWorkspaceProvisionerOptions & { mode?: WorkspaceProvisionerMode } = {},
): WorkspaceProvisioner {
  const mode = resolveWorkspaceProvisionerMode(options.mode);
  if (mode === 'noop') return new NoopWorkspaceProvisioner({ now: options.now });
  if (mode === 'magpie') return new MagpieWorkspaceProvisioner(options);
  return new AutoWorkspaceProvisioner(options);
}
