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
import { spawnSync } from 'node:child_process';
import { dirname, sep } from 'node:path';
import { PathFenceError } from './types.js';
import type { FenceRoot, PathFencePolicy } from './types.js';
import { assertSafeIsolatedTempDir, detectWorktreeGitGrants, sandboxReadableRoots, sandboxWritableRoots } from './roots.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext } from './session-state.js';

/** Code forwarded through the structured error channel when no backend can confine the request. */
export const SANDBOX_UNAVAILABLE = 'SANDBOX_UNAVAILABLE';

/**
 * Thrown when {@link PathFenceSandboxProvider.confine} cannot enforce the
 * requested mode. Mirrors `@deepseek-ai/dsh-sandbox`'s `SandboxUnavailableError`:
 * the provider fails closed instead of silently running unconfined.
 */
export class SandboxUnavailableError extends PathFenceError {
  constructor(mode: string, detail?: string) {
    super(
      SANDBOX_UNAVAILABLE,
      `sandbox mode ${JSON.stringify(mode)} is requested but no sandbox backend is usable on this host; `
      + 'refusing to run the command unconfined.'
      + (detail === undefined ? '' : ` ${detail}`),
    );
    this.name = 'SandboxUnavailableError';
  }
}

/**
 * Structured runner-failure evidence (mirrors `@deepseek-ai/dsh-sandbox`'s
 * `RunnerFailureRule`): a fatal stderr line proves the runner never executed the
 * wrapped command, distinguishing runner failure from an intended denial.
 */
export interface RunnerFailureRule {
  /** Nonzero process exit codes on which this rule may match; omitted permits any nonzero exit. */
  allowedExitCodes?: readonly number[];
  /** Non-empty substrings identifying a fatal runner diagnostic on one stderr line. */
  fatalSignatures: readonly string[];
  /** Benign stderr lines excluded by exact full-line equality before fatal matching. */
  informationalLines?: readonly string[];
}

/** The wrapped-argv contract returned by `ctx.sandbox.confine` (mirrors DSH `ConfinedArgv`). */
export interface ConfinedArgv {
  argv: string[];
  /** Enforcement completeness the selected backend achieves. Mirrors `SandboxEnforcement`. */
  enforcement: 'full' | 'partial';
  /** Denial dialect: case-insensitive stderr substrings a denied file effect produces. */
  denialSignatures: readonly string[];
  /** Structured runner-failure evidence rules. */
  runnerFailureRules: readonly RunnerFailureRule[];
}

/** Host services the provider consumes. */
export interface SandboxProviderContext extends LineageContext {
  [key: string]: unknown;
}

/** Probe whether a backend runner is usable on this host (injectable for tests). */
export type SandboxRunnerProbe = (runner: string) => boolean;

/** Provider configuration. */
export interface PathFenceSandboxProviderConfig {
  /** Override the platform (tests use this). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Override backend runner detection (tests use this). Defaults to a real spawn probe. */
  probe?: SandboxRunnerProbe;
}

/**
 * Default runner probe: actually try the backend so a missing/blocked runner is
 * detected before we build argv (never let a nonexistent `bwrap` reach spawn).
 */
export function defaultSandboxRunnerProbe(runner: string): boolean {
  try {
    if (runner === 'sandbox-exec') {
      const result = spawnSync('sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], { encoding: 'utf8' });
      return result.error === undefined && result.status === 0;
    }
    if (runner === 'bwrap') {
      const result = spawnSync('bwrap', ['--version'], { encoding: 'utf8' });
      return result.error === undefined && result.status === 0;
    }
    return false;
  } catch {
    return false;
  }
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
 * The validated isolated temp dir of a `read-only` policy, or `undefined`.
 *
 * `read-only` derives exactly one writable root when (and only when) the value is
 * safe, so this reuses the same derivation instead of a second, drifting check.
 *
 * @throws {PathFenceError} `PATH_UNSAFE` when the value is set but unsafe.
 */
function isolatedTempDirOfPolicy(policy: PathFencePolicy): string | undefined {
  if (policy.isolatedTempDir === undefined || policy.isolatedTempDir.length === 0) return undefined;
  const writable = sandboxWritableRoots(policy);
  return writable.length === 1 ? writable[0] : undefined;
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
  // SBPL is last-match-wins: put the network denial last so no later allow can undo it.
  if (policy.network === 'none') forms.push('(deny network*)');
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
  if (policy.network === 'none') args.push('--unshare-net');
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp');
    for (const root of sandboxWritableRoots(policy)) {
      if (keyOf(root) === '/tmp') continue; // already provided as an ephemeral tmpfs
      args.push('--bind', root, root);
    }
  } else if (policy.mode === 'read-only') {
    // `read-only` binds ONLY the per-session isolated temp dir (never the workspace,
    // never `.git`) and points every temp variable at it. No ephemeral `/tmp` tmpfs:
    // a shared world-writable `/tmp` is exactly what this mode must deny, and
    // `--setenv` is what actually redirects `node` / `pnpm` / subcommand temp writes.
    const writable = sandboxWritableRoots(policy);
    for (const root of writable) {
      if (keyOf(root) === '/tmp') continue;
      args.push('--bind', root, root);
    }
    const isolated = writable[0];
    if (isolated !== undefined) {
      args.push('--setenv', 'TMPDIR', isolated, '--setenv', 'TEMP', isolated, '--setenv', 'TMP', isolated);
    }
  }
  return args;
}

/** Landlock allow-list grants for one policy. */
export interface LandlockGrants {
  readOnly: string[];
  readWrite: string[];
}

/**
 * Build Landlock grants (read-only `/`, read-write `/dev/null` + every writable root).
 *
 * AUXILIARY EXPORT — NOT the default Linux execution backend. The provider
 * confines Linux via `bwrap`; Landlock is exposed for callers that consume the
 * grant list directly (e.g. a future Landlock syscall layer) and for tests. It
 * does not, by itself, enforce read isolation, so it must not be treated as a
 * drop-in replacement for {@link buildBwrapArgs}.
 */
export function buildLandlockGrants(policy: PathFencePolicy): LandlockGrants {
  const readWrite = ['/dev/null'];
  // Seatbelt / bwrap / Landlock must agree: `read-only` is read-write ONLY on
  // `/dev/null` plus the validated isolated temp dir (empty when unset), never on
  // the workspace or `.git`.
  readWrite.push(...sandboxWritableRoots(policy));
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
  // DSH carries extra writable roots on `additionalWritableRoots`; fold them into
  // the internal `extraRoots` (read-write) so every downstream builder sees them.
  if (policy.additionalWritableRoots !== undefined && policy.additionalWritableRoots.length > 0) {
    const extra: FenceRoot[] = policy.additionalWritableRoots.map((path) => ({ path, access: 'rw', source: 'user' }));
    resolved.extraRoots = mergeRoots(policy.extraRoots, extra);
  }
  if (policy.sessionId !== undefined) {
    const effective = resolveEffectiveSessionFence(ctx, policy.sessionId);
    if (effective.configured) {
      resolved.pathBoundary = effective.boundary;
      resolved.extraRoots = mergeRoots(resolved.extraRoots, effective.extraRoots);
      resolved.protectedProjectRoots = dedupe([
        ...(policy.protectedProjectRoots ?? []),
        ...effective.protectedProjectRoots,
      ]);
      resolved.allowedExtraRoots = dedupe([...(policy.allowedExtraRoots ?? []), ...effective.allowedExtraRoots]);
      // A configured session fence carries its isolated temp dir through. Re-validate
      // against THIS call's workspace / protected roots so a stale or hostile value
      // can never widen the sandbox (fail-closed, never silently dropped).
      if (effective.isolatedTempDir !== undefined && effective.isolatedTempDir.length > 0) {
        const options: { workspaceRoot?: string; protectedProjectRoots?: readonly string[] } = {};
        if (typeof resolved.workspaceRoot === 'string' && resolved.workspaceRoot.length > 0) {
          options.workspaceRoot = resolved.workspaceRoot;
        }
        if (resolved.protectedProjectRoots !== undefined && resolved.protectedProjectRoots.length > 0) {
          options.protectedProjectRoots = resolved.protectedProjectRoots;
        }
        resolved.isolatedTempDir = assertSafeIsolatedTempDir(effective.isolatedTempDir, options);
      }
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

  /** Whether a backend runner is usable (injected probe wins over the real spawn probe). */
  private runnerAvailable(runner: string): boolean {
    const probe = this.config.probe ?? defaultSandboxRunnerProbe;
    return probe(runner);
  }

  /**
   * Wrap `argv` so it runs confined under `policy`.
   *
   * Fail-closed: `danger-full-access` (or any non-confined/invalid mode) is
   * rejected rather than passed through, and a missing runner throws instead of
   * letting a nonexistent `bwrap`/`sandbox-exec` reach spawn.
   *
   * Returns a wrapped argv for the HOST execution layer (or `ctx.sandboxPolicy`)
   * to adopt; it never rewrites argv inside `tools/pre-execute`, whose decision
   * contract is allow/deny/cancel/ask only. Activating this provider requires a
   * separate profile switch (disable the official `id: sandbox`, enable
   * `@1agents/acp-service/path-fence/sandbox`); that is a deployment change.
   *
   * @throws {SandboxUnavailableError} `SANDBOX_UNAVAILABLE` when the mode is not
   *   confinable or no backend runner is usable on this host. No unconfined fallback.
   */
  async confine(argv: readonly string[], policy: PathFencePolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    signal?.throwIfAborted();
    const resolved = resolvePathFencePolicy(this.ctx, policy);
    const mode = resolved.mode;
    if (mode !== 'read-only' && mode !== 'workspace-write') {
      // DSH `SandboxPolicy.mode` is confined-only; silent unconfined passthrough is forbidden.
      throw new SandboxUnavailableError(
        String(mode),
        'dsh-path-fence only confines "read-only" / "workspace-write"; refusing to pass argv through unconfined.',
      );
    }
    const platform = this.platform();
    if (platform === 'darwin') {
      if (!this.runnerAvailable('sandbox-exec')) {
        throw new SandboxUnavailableError(mode, 'sandbox-exec probe failed on this macOS host.');
      }
      // DSH's `SandboxBashExecutor` and the agent terminals spawn this argv verbatim,
      // so a `/usr/bin/env` prefix INSIDE `sandbox-exec` is what actually redirects
      // every subcommand's temp writes (`node --test`, `pnpm`, nested tools, ...).
      // No DSH host core change is needed for `TMPDIR` to take effect.
      const isolated = resolved.mode === 'read-only' ? isolatedTempDirOfPolicy(resolved) : undefined;
      if (isolated !== undefined) {
        // Refuse NUL / CR / LF in the env value too (sbplString is the shared guard).
        sbplString(isolated);
      }
      const envPrefix: string[] = isolated === undefined
        ? []
        : ['/usr/bin/env', `TMPDIR=${isolated}`, `TEMP=${isolated}`, `TMP=${isolated}`];
      return {
        argv: ['sandbox-exec', ...buildSeatbeltArgs(resolved), '--', ...envPrefix, ...argv],
        enforcement: 'full',
        // Seatbelt denials surface as EPERM ("Operation not permitted").
        denialSignatures: ['operation not permitted'],
        // A fatal `sandbox-exec:` diagnostic means the runner never ran the command.
        runnerFailureRules: [{ fatalSignatures: ['sandbox-exec:'] }],
      };
    }
    if (platform === 'linux') {
      if (!this.runnerAvailable('bwrap')) {
        throw new SandboxUnavailableError(mode, 'bwrap is not installed/usable on this Linux host.');
      }
      // bwrap cannot reproduce Seatbelt's protected-root read isolation, so strict
      // read isolation is only partially enforced there.
      const enforcement: 'full' | 'partial' =
        resolved.pathBoundary === 'strict' && (resolved.protectedProjectRoots ?? []).length > 0 ? 'partial' : 'full';
      return {
        argv: ['bwrap', ...buildBwrapArgs(resolved), '--', ...argv],
        enforcement,
        // bwrap's read-only binds deny with EROFS only. `permission denied`
        // (EACCES) is the Landlock dialect; mixing it into the bwrap union would
        // misclassify an ordinary EACCES as a sandbox denial and bait escalation.
        // Matches the host's `dsh-sandbox-local` bwrap dialect exactly.
        denialSignatures: ['read-only file system'],
        // A fatal `bwrap:` diagnostic means the runner never ran the command.
        runnerFailureRules: [{ fatalSignatures: ['bwrap:'] }],
      };
    }
    throw new SandboxUnavailableError(
      mode,
      `dsh-path-fence: no local sandbox backend for platform ${platform}; refusing to run unconfined.`,
    );
  }
}

/** Structural `ctx` used by the standalone `./sandbox` plugin entry. */
export interface SandboxPluginContext {
  sandbox?: PathFenceSandboxProvider;
  provide?(name: string, value: unknown): void;
  /** Cordis service accessor; used to detect an existing `sandbox` service. */
  get?(name: string): unknown;
  [key: string]: unknown;
}

/**
 * Standalone `./sandbox` plugin entry: registers `ctx.sandbox` as the
 * path-fence provider so a profile's `cordis.patch.yml` can replace the shipped
 * `id: sandbox` row with this package.
 *
 * Registration is fail-closed: if a `sandbox` service is already registered, the
 * profile clearly still contains the official `id: sandbox` row. Silently
 * overwriting it would hide a misconfiguration (and, once replaced, the official
 * Windows ACL runner and Linux Landlock fallback are no longer present), so we
 * throw a readable error telling the operator to remove that row first.
 *
 * @throws {PathFenceError} `SANDBOX_PROVIDER_CONFLICT` when a `sandbox` service
 *   already exists.
 */
export function applySandboxProvider(ctx: SandboxPluginContext, config: PathFenceSandboxProviderConfig = {}): PathFenceSandboxProvider {
  const existing = typeof ctx.get === 'function' ? ctx.get('sandbox') : ctx.sandbox;
  if (existing !== undefined) {
    throw new PathFenceError(
      'SANDBOX_PROVIDER_CONFLICT',
      'dsh-path-fence: a `sandbox` service is already registered. The profile still contains the official '
      + '`id: sandbox` row; remove that row from cordis.patch.yml before adding this provider, otherwise the '
      + 'profile fails to load. Note: once replaced, the official Windows ACL runner and Linux Landlock fallback '
      + 'are no longer present.',
    );
  }
  const provider = new PathFenceSandboxProvider(ctx, config);
  // Register `sandbox` through Cordis' own service channel. A real Cordis 4.1.0
  // `Context` exposes every service as a READ-ONLY proxy getter, so a plain
  // `ctx.sandbox = provider` throws `Error ("cannot set property ... without
  // provide")`; only assign the property on a plain structural mock whose
  // `get('sandbox')` does not already return us.
  if (typeof ctx.provide === 'function') ctx.provide('sandbox', provider);
  if (ctx.get?.('sandbox') !== provider) {
    try {
      ctx.sandbox = provider;
    } catch {
      // Real Cordis Context: `sandbox` is a read-only getter, already provided above.
    }
  }
  return provider;
}

export default applySandboxProvider;
