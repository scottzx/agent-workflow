/**
 * Shared structural types for the independent DSH path-fence plugin.
 *
 * The plugin deliberately declares its own structural interfaces instead of
 * importing `@deepseek-ai/*` runtime packages, so it can build, typecheck and
 * test in an environment where DeepSeek Harness is not linked. The shapes below
 * mirror the parts of the Cordis/DSH contracts the plugin touches.
 *
 * @module @1agents/dsh-path-fence/types
 */

/** Access level an extra root is granted. */
export type AccessMode = 'ro' | 'rw';

/** Path boundary profile. `standard` leaves personal sessions untouched; `strict` enforces 1A + 2A. */
export type PathBoundary = 'standard' | 'strict';

/** DSH file-effect sandbox mode. Mirrors `@deepseek-ai/dsh-sandbox`'s {@link SandboxMode}. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** Where an extra root grant came from. */
export type RootSource = 'delegation' | 'worktree' | 'approval' | 'user';

/** Source of a boundary configuration event. */
export type BoundarySource = 'delegation' | 'user';

/** One granted extra root. */
export interface FenceRoot {
  /** Canonical absolute path. */
  path: string;
  /** Read-only or read-write. */
  access: AccessMode;
  /** Why the root exists (delegation/worktree/approval/user). */
  source?: RootSource;
  /** Human-readable rationale when available. */
  reason?: string;
}

/**
 * Folded session-level path-fence state (`oneagentsPathFence` projection key).
 * A `null` projection state means "this session never configured a fence".
 */
export interface PathFenceState {
  boundary: PathBoundary;
  extraRoots: FenceRoot[];
  allowedExtraRoots: string[];
  protectedProjectRoots: string[];
  /**
   * Per-session isolated temp directory (`read-only` confinement only).
   *
   * A read-only session cannot write the workspace, `.git` or the shared temp
   * root, so the A2A host pre-creates one private `<tmpdir>/oneagents-ro-tmp-*`
   * directory and records it here. It is the ONLY writable root of a read-only
   * sandbox and is cleaned up when the session closes.
   */
  isolatedTempDir?: string;
}

/** Session event payloads the plugin appends to a Session log. */
export interface SandboxRootsEvent {
  op: 'grant' | 'revoke';
  path: string;
  access: AccessMode;
  reason?: string;
  source: RootSource;
  grantedBy?: string;
}

export interface PathBoundaryEvent {
  boundary: PathBoundary;
  allowedExtraRoots?: string[];
  protectedProjectRoots?: string[];
  source?: BoundarySource;
  /** Per-session isolated temp directory for `read-only` confinement (validated before it is logged). */
  isolatedTempDir?: string;
}

/**
 * File-effect policy understood by the constraint providers. It is a superset of
 * `@deepseek-ai/dsh-sandbox`'s policy with the fence-specific fields the plugin
 * adds (boundary, protected roots, worktree grants).
 */
export interface PathFencePolicy {
  mode: SandboxMode;
  /** The workspace boundary (the session cwd). */
  workspaceRoot: string;
  /** Extra roots from the session fence (delegation/approval/user). */
  extraRoots?: FenceRoot[];
  /**
   * Extra physical writable roots, mirroring `@deepseek-ai/dsh-sandbox`'s
   * `SandboxExecutionPolicy.additionalWritableRoots`. `resolvePathFencePolicy`
   * folds these into `extraRoots` as read-write grants; the derive helpers in
   * `roots.ts` also honor them directly.
   */
  additionalWritableRoots?: readonly string[];
  /** Minimal Git worktree grants derived by {@link detectWorktreeGitGrants}. */
  worktreeGrants?: FenceRoot[];
  /** Boundary profile active for this call. */
  pathBoundary?: PathBoundary;
  /** Project roots that must be read-isolated under `strict`. */
  protectedProjectRoots?: string[];
  /** Roots pre-approved for Coach (non-escalating) read-only grants. */
  allowedExtraRoots?: string[];
  /** Calling session identity, used to resolve the live session fence. */
  sessionId?: string;
  /** Override the platform temp roots (tests use this). */
  tempRoots?: string[];
  /**
   * Per-session isolated temp directory for `read-only` confinement.
   *
   * When set, `read-only` becomes the ONLY writable root (plus `/dev/null`), the
   * workspace / `.git` / shared temp root stay unwritable, and `TMPDIR` is pointed
   * at it. Validated with `assertSafeIsolatedTempDir` on every derivation.
   */
  isolatedTempDir?: string;
  /**
   * T3: network policy for this one command. `none` must be enforced by the
   * backend (SBPL `deny network*` / bwrap `--unshare-net`); a backend that cannot
   * enforce it must fail closed with `SANDBOX_UNAVAILABLE` instead of running
   * unconfined. Omitted keeps the historical behaviour.
   */
  network?: 'none' | 'bridge';
}

/** Structured error raised by the fence helpers. */
export class PathFenceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PathFenceError';
    this.code = code;
  }
}

/**
 * Structured error identity attached to a `tools/pre-execute` denial.
 *
 * Mirrors `@deepseek-ai/dsh-tools`'s `ToolErrorInfo` (`{ name, code, reason? }`);
 * a `PreToolDecision` deny carries it on `info` so downstream policy can route on
 * a stable code instead of parsing the model-facing reason.
 */
export interface ToolErrorInfoLike {
  name: string;
  code: string;
  reason?: string;
}

/**
 * Structural `ctx.workingDirectory` service (only the reads the fence needs).
 *
 * `get(session)` returns the committed, live working directory without I/O;
 * `ensure(agent, signal)` re-validates it (and may restore a vanished project).
 * The fence only reads it to align relative-path resolution with the host, never
 * to mutate the directory.
 */
export interface WorkingDirectoryLike {
  get?(session: SessionLikeForWorkingDirectory): string;
  ensure?(agent: unknown, signal?: AbortSignal): Promise<string>;
}

/** Minimal session shape `ctx.workingDirectory.get` accepts. */
export interface SessionLikeForWorkingDirectory {
  [key: string]: unknown;
}

/**
 * The enforced JSON Schema subset shared by DSH tool `parameters` and
 * `output.schema` (mirrors `@deepseek-ai/dsh-tools`'s `JsonSchemaNode`). The
 * plugin declares it structurally so tool definitions satisfy the real
 * `ToolSchema.parameters` / `ToolDefinition.output.schema` contract without a
 * runtime dependency.
 */
export interface JsonSchemaNode {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: readonly (string | number | boolean | null)[];
  const?: string | number | boolean | null;
  description?: string;
  title?: string;
}
