/**
 * 2A OS-sandbox enhancement provider.
 *
 * Exports deterministic Profile builders for macOS Seatbelt (SBPL), Linux
 * `bwrap` and Linux Landlock, plus {@link PathFenceSandboxProvider}, a provider
 * that implements DSH's `ctx.sandbox.confine(argv, policy, signal)` contract and
 * merges the live session fence (extra roots / boundary / protected roots) on
 * every call so dynamic `grantRoot` / `revokeRoot` take effect immediately.
 *
 * @module @1agents/dsh-path-fence/sandbox-provider
 */
import { dirname, sep } from 'node:path';
import { PathFenceError } from './types.js';
import type { FenceRoot, PathFencePolicy } from './types.js';
import { detectWorktreeGitGrants, sandboxReadableRoots, sandboxWritableRoots } from './roots.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext } from './session-state.js';

/** The wrapped-argv contract returned by `ctx.sandbox.confine`. */
export interface ConfinedArgv {
  argv: string[];
  enforcement: 'full' | 'partial' | 'none';
  denialSignatures: string[];
  runnerFailureRules: Array<{ fatalSignatures: string[] }>;
}

/** Host services the provider consumes. */
export interface SandboxProviderContext extends LineageContext {
  [key: string]: unknown;
}

/** Provider configuration. */
export interface PathFenceSandboxProviderConfig {
  /** Override the platform (tests use this). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

function keyOf(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

function dedupe(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    const key = keyOf(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

/**
 * Quote one path as an SBPL string literal.
 *
 * Backslashes and double quotes are escaped. NUL bytes and newlines are refused
 * (fail-closed) because they could terminate the rule or the profile.
 *
 * @throws {PathFenceError} `SBPL_UNSAFE` for an unusable path.
 */
export function sbplString(path: string): string {
  if (path.includes('\0') || /[\r\n]/.test(path)) {
    throw new PathFenceError('SBPL_UNSAFE', `refusing to embed a path with NUL or newline in an SBPL profile: ${JSON.stringify(path)}`);
  }
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Every ancestor directory of the given roots (each root's parent chain up to `/`). */
function collectAncestors(roots: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const root of roots) {
    let current = root;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) {
        ancestors.add(parent);
        break;
      }
      ancestors.add(parent);
      current = parent;
    }
  }
  return [...ancestors];
}

function protectedRoots(policy: PathFencePolicy): string[] {
  return dedupe(policy.protectedProjectRoots ?? []);
}

/**
 * Build the macOS Seatbelt profile string for one policy.
 *
 * Semantics (SBPL is last-match-wins):
 * 1. `(allow default)`, then deny all writes except `/dev/null` and the writable
 *    roots (workspace, read-write extra roots, worktree git dir, temp areas).
 * 2. Under `strict` with protected project roots: deny `file-read*` on the
 *    protected roots FIRST, then re-allow `file-read*` on every readable root
 *    (including the worktree `.git` grants), then allow `file-read-metadata` on
 *    all ancestors so `realpath` / git can still traverse to the readable roots.
 *    System libraries outside the protected roots stay fully readable.
 */
export function buildSeatbeltProfile(policy: PathFencePolicy): string {
  const forms: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (literal ${sbplString('/dev/null')}))`,
  ];
  const writable = sandboxWritableRoots(policy);
  if (writable.length > 0) {
    forms.push(`(allow file-write* ${writable.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`);
  }
  const protectedPaths = protectedRoots(policy);
  if (policy.pathBoundary === 'strict' && protectedPaths.length > 0) {
    forms.push(`(deny file-read* ${protectedPaths.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`);
    const readable = sandboxReadableRoots(policy);
    if (readable.length > 0) {
      forms.push(`(allow file-read* ${readable.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`);
    }
    const ancestors = collectAncestors(readable);
    if (ancestors.length > 0) {
      forms.push(`(allow file-read-metadata ${ancestors.map((path) => `(literal ${sbplString(path)})`).join(' ')})`);
    }
  }
  return forms.join(' ');
}

/** Build the `sandbox-exec` argument vector for one policy. */
export function buildSeatbeltArgs(policy: PathFencePolicy): string[] {
  return ['-p', buildSeatbeltProfile(policy)];
}

/**
 * Build the Linux `bwrap` mount profile for one policy.
 *
 * Every writable root is bound (not just the workspace root), so read-write
 * extra roots and worktree grants survive.
 */
export function buildBwrapArgs(policy: PathFencePolicy): string[] {
  const args: string[] = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent'];
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp');
    for (const root of sandboxWritableRoots(policy)) {
      if (keyOf(root) === '/tmp') continue; // already provided as an ephemeral tmpfs
      args.push('--bind', root, root);
    }
  }
  return args;
}

/** Landlock allow-list grants for one policy. */
export interface LandlockGrants {
  readOnly: string[];
  readWrite: string[];
}

/** Build Landlock grants (read-only `/`, read-write `/dev/null` + every writable root). */
export function buildLandlockGrants(policy: PathFencePolicy): LandlockGrants {
  const readWrite = ['/dev/null'];
  if (policy.mode === 'workspace-write') readWrite.push(...sandboxWritableRoots(policy));
  return { readOnly: ['/'], readWrite: dedupe(readWrite) };
}

function mergeRoots(base: readonly FenceRoot[] | undefined, extra: readonly FenceRoot[]): FenceRoot[] {
  const seen = new Set<string>();
  const out: FenceRoot[] = [];
  for (const root of [...(base ?? []), ...extra]) {
    const key = keyOf(root.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

/**
 * Resolve a policy by merging the live session fence when a `sessionId` is set.
 * Exposed for tests and for PR-2 to preview the effective policy.
 */
export function resolvePathFencePolicy(
  ctx: SandboxProviderContext,
  policy: PathFencePolicy,
): PathFencePolicy {
  const resolved: PathFencePolicy = { ...policy };
  if (policy.sessionId !== undefined) {
    const effective = resolveEffectiveSessionFence(ctx, policy.sessionId);
    if (effective.configured) {
      resolved.pathBoundary = effective.boundary;
      resolved.extraRoots = mergeRoots(policy.extraRoots, effective.extraRoots);
      resolved.protectedProjectRoots = dedupe([
        ...(policy.protectedProjectRoots ?? []),
        ...effective.protectedProjectRoots,
      ]);
      resolved.allowedExtraRoots = dedupe([...(policy.allowedExtraRoots ?? []), ...effective.allowedExtraRoots]);
    }
  }
  if (resolved.worktreeGrants === undefined) {
    resolved.worktreeGrants = detectWorktreeGitGrants(resolved.workspaceRoot);
  }
  return resolved;
}

/**
 * `ctx.sandbox` provider implementing `confine(argv, policy, signal)`.
 */
export class PathFenceSandboxProvider {
  readonly ctx: SandboxProviderContext;
  readonly config: PathFenceSandboxProviderConfig;

  constructor(ctx: SandboxProviderContext = {}, config: PathFenceSandboxProviderConfig = {}) {
    this.ctx = ctx;
    this.config = config;
  }

  /** The platform this provider confines for. */
  private platform(): NodeJS.Platform {
    return this.config.platform ?? process.platform;
  }

  /**
   * Wrap `argv` so it runs confined under `policy`.
   *
   * @throws {PathFenceError} `SANDBOX_UNAVAILABLE` when no backend exists for the platform.
   */
  async confine(argv: readonly string[], policy: PathFencePolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    signal?.throwIfAborted();
    const resolved = resolvePathFencePolicy(this.ctx, policy);
    if (resolved.mode === 'danger-full-access') {
      return { argv: [...argv], enforcement: 'none', denialSignatures: [], runnerFailureRules: [] };
    }
    const platform = this.platform();
    if (platform === 'darwin') {
      return {
        argv: ['sandbox-exec', ...buildSeatbeltArgs(resolved), '--', ...argv],
        enforcement: 'full',
        denialSignatures: ['operation not permitted'],
        runnerFailureRules: [],
      };
    }
    if (platform === 'linux') {
      return {
        argv: ['bwrap', ...buildBwrapArgs(resolved), '--', ...argv],
        enforcement: 'full',
        denialSignatures: ['read-only file system', 'permission denied'],
        runnerFailureRules: [],
      };
    }
    throw new PathFenceError(
      'SANDBOX_UNAVAILABLE',
      `dsh-path-fence: no local sandbox backend for platform ${platform}; refusing to run unconfined`,
    );
  }
}

/** Structural `ctx` used by the standalone `./sandbox` plugin entry. */
export interface SandboxPluginContext {
  sandbox?: PathFenceSandboxProvider;
  provide?(name: string, value: unknown): void;
  [key: string]: unknown;
}

/**
 * Standalone `./sandbox` plugin entry: registers `ctx.sandbox` as the
 * path-fence provider so a profile's `cordis.patch.yml` can replace the shipped
 * `id: sandbox` row with this package.
 */
export function applySandboxProvider(ctx: SandboxPluginContext, config: PathFenceSandboxProviderConfig = {}): PathFenceSandboxProvider {
  const provider = new PathFenceSandboxProvider(ctx, config);
  if (typeof ctx.provide === 'function') ctx.provide('sandbox', provider);
  ctx.sandbox = provider;
  return provider;
}

export default applySandboxProvider;
