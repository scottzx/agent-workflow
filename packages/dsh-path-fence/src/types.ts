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
