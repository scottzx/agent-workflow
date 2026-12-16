/**
 * Session-level path-fence persistence + subagent lineage inheritance.
 *
 * DSH 0.3's v4 Session format rejects unknown session event types lacking
 * `ignorable: true`, and `Session.append()` cannot set `ignorable: true`.
 * Live fence state is therefore stored in plugin-owned atomic JSON sidecars
 * (with in-memory caching), while read-only folding of legacy historical
 * `oneagents/sandbox-roots` / `oneagents/path-boundary` session events is
 * retained for compatibility. Subagents inherit their ancestors' fence so an
 * inner `subagent` / `subagent_fork` cannot escape the parent's 1A + 2A boundary.
 *
 * @module @1agents/dsh-path-fence/session-state
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertSafeExtraRoot, assertSafeIsolatedTempDir, canonicalizePath } from './roots.js';
import type { FenceRoot, PathBoundary, PathFenceState, SandboxRootsEvent, PathBoundaryEvent, RootSource, BoundarySource } from './types.js';

/** The projection key the folded state is published under. */
export const PATH_FENCE_PROJECTION_KEY = 'oneagentsPathFence';

/** Maximum ancestor depth searched for lineage inheritance (cycle guard). */
export const MAX_INHERIT_DEPTH = 16;

/** Structural Session header (only the fields the fence reads). */
export interface SessionHeaderLike {
  cwd?: string;
  /**
   * Direct creator of a subagent Session (DSH `SessionHeader.parentSession`).
   * Ordinary forks omit it; historical ordinary forks may retain their source id.
   */
  parentSession?: string;
  /**
   * Legacy/transitional alias for {@link parentSession}. Kept for compatibility
   * with older callers and folded into the same lineage walk.
   */
  parentSessionId?: string;
  /** `'subagent'` classifies this Session as a subagent child (DSH `SessionHeader.origin`). */
  origin?: 'subagent';
  /** Delegation depth: absent/0 at top level, parent depth + 1 for a subagent child. */
  delegationDepth?: number;
  [key: string]: unknown;
}

/** One session event as seen by the projection (`{ type, data }`). */
export interface SessionEventLike {
  type: string;
  data?: unknown;
}

/** Structural Session the fence reads/appends to. */
export interface SessionLike {
  id: string;
  header: SessionHeaderLike;
  append(type: string, data: unknown): void;
  events?: SessionEventLike[];
}

/** Minimal projection definition accepted by `ctx.sessionProjections.register`. */
export interface ProjectionDefinitionLike<S> {
  key: string;
  stateVersion: number;
  stateSchema: { parse(value: unknown): S };
  init(header: SessionHeaderLike, inheritedEventCount: number): S;
  apply(state: S, event: SessionEventLike): S;
}

/** Minimal projection handle returned by `ctx.sessionProjections.register`. */
export interface ProjectionHandleLike<S> {
  stateOf(session: SessionLike): S;
  readerFor(session: SessionLike): () => S;
  dispose(): Promise<void>;
}

/** Structural `ctx.sessionProjections` service. */
export interface SessionProjectionsLike {
  register<S>(definition: ProjectionDefinitionLike<S>): Promise<ProjectionHandleLike<S>>;
}

function keyOf(path: string): string {
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

function safeCanonical(path: string): string {
  try {
    return canonicalizePath(path);
  } catch {
    return path;
  }
}

/** A fresh, empty folded state. */
export function emptyPathFenceState(): PathFenceState {
  return { boundary: 'standard', extraRoots: [], allowedExtraRoots: [], protectedProjectRoots: [] };
}

/**
 * Fold one session event into the previous fence state (pure).
 *
 * Unrelated events return the previous state reference unchanged so the
 * projection reports no change. Any grant/revoke/boundary event produces a new
 * immutable state object.
 */
export function applyPathFenceEvent(
  state: PathFenceState | null,
  event: SessionEventLike,
): PathFenceState | null {
  if (event.type === 'oneagents/sandbox-roots') {
    const data = event.data as SandboxRootsEvent;
    const base = state ?? emptyPathFenceState();
    const path = keyOf(safeCanonical(data.path));
    const remaining = base.extraRoots.filter((root) => keyOf(root.path) !== path);
    if (data.op === 'grant') {
      const grant: FenceRoot = { path, access: data.access, source: data.source };
      if (data.reason !== undefined) grant.reason = data.reason;
      return { ...base, extraRoots: [...remaining, grant] };
    }
    return { ...base, extraRoots: remaining };
  }
  if (event.type === 'oneagents/path-boundary') {
    const data = event.data as PathBoundaryEvent;
    const base = state ?? emptyPathFenceState();
    return {
      ...base,
      boundary: data.boundary,
      allowedExtraRoots:
        data.allowedExtraRoots === undefined ? base.allowedExtraRoots : data.allowedExtraRoots.map(safeCanonical),
      protectedProjectRoots:
        data.protectedProjectRoots === undefined
          ? base.protectedProjectRoots
          : data.protectedProjectRoots.map(safeCanonical),
      // A boundary event without an isolated temp dir keeps the inherited one: a
      // reused session must not silently lose its (already validated) temp dir.
      isolatedTempDir: data.isolatedTempDir === undefined ? base.isolatedTempDir : data.isolatedTempDir,
    };
  }
  return state;
}

/** Fold a whole session event log into the current fence state (`null` = unconfigured). */
export function foldPathFenceEvents(events: readonly SessionEventLike[]): PathFenceState | null {
  let state: PathFenceState | null = null;
  for (const event of events) state = applyPathFenceEvent(state, event);
  return state;
}

/**
 * @deprecated Disabled for DSH 0.3 compatibility. `Session.append()` cannot set
 * `ignorable: true`, so writing custom `oneagents/*` events into a v4 Session log
 * prevents DSH 0.3 from reopening the session. Use {@link PathFenceService.grantRoot}.
 */
export function appendGrant(
  _session: SessionLike,
  _root: { path: string; access: 'ro' | 'rw'; reason?: string; source?: RootSource; grantedBy?: string },
): never {
  throw new Error('appendGrant is disabled on DSH 0.3 (unknown session events block reopen); use PathFenceService.grantRoot');
}

/**
 * @deprecated Disabled for DSH 0.3 compatibility. Use {@link PathFenceService.revokeRoot}.
 */
export function appendRevoke(_session: SessionLike, _path: string, _source?: RootSource): never {
  throw new Error('appendRevoke is disabled on DSH 0.3 (unknown session events block reopen); use PathFenceService.revokeRoot');
}

/**
 * @deprecated Disabled for DSH 0.3 compatibility. Use {@link PathFenceService.setPathBoundary}.
 */
export function appendBoundary(
  _session: SessionLike,
  _config: {
    boundary: PathBoundary;
    allowedExtraRoots?: string[];
    protectedProjectRoots?: string[];
    source?: BoundarySource;
    isolatedTempDir?: string;
  },
): never {
  throw new Error('appendBoundary is disabled on DSH 0.3 (unknown session events block reopen); use PathFenceService.setPathBoundary');
}

/** Plugin configuration for {@link PathFenceService}. */
export interface PathFenceConfig {
  /** Deployment default boundary when no session configures one. Defaults to `standard`. */
  defaultBoundary?: PathBoundary;
  /** Fallback workspace root for agentless calls. */
  workspaceRoot?: string;
  /**
   * Directory for plugin-owned per-session path-fence JSON files.
   *
   * DSH 0.3's v4 Session format rejects unknown session event types lacking `ignorable: true`,
   * and `Session.append()` cannot set `ignorable: true`. Storing live fence state outside the
   * Session log prevents poisoning DSH 0.3 sessions while preserving restart durability.
   *
   * - Non-empty string: persist in that directory.
   * - `null`: in-memory only (useful for standalone tests).
   * - `undefined`: defaults to `<dshHome>/state/oneagents-path-fence/sessions` when the host
   *   provides `dshHomePath`, or `ONEAGENTS_PATH_FENCE_STATE_DIR` if set, else in-memory only.
   */
  stateDirectory?: string | null;
}

function resolveStateDirectory(
  ctx: { get?(name: string): unknown },
  config: PathFenceConfig,
): string | undefined {
  if (config.stateDirectory === null) return undefined;
  if (typeof config.stateDirectory === 'string' && config.stateDirectory.trim().length > 0) {
    return resolve(config.stateDirectory.trim());
  }
  const homePath = typeof ctx.get === 'function'
    ? (ctx.get('dshHomePath') as ((...parts: string[]) => string) | undefined)
    : undefined;
  if (typeof homePath === 'function') {
    try {
      const home = homePath();
      if (typeof home === 'string' && home.length > 0) {
        return resolve(join(home, 'state', 'oneagents-path-fence', 'sessions'));
      }
    } catch {
      // Fall through to env / in-memory.
    }
  }
  const envDir = process.env.ONEAGENTS_PATH_FENCE_STATE_DIR?.trim();
  if (envDir) return resolve(envDir);
  return undefined;
}

function failClosedStrictState(): PathFenceState {
  return { boundary: 'strict', extraRoots: [], allowedExtraRoots: [], protectedProjectRoots: [] };
}

function stateFileForSession(stateDirectory: string, sessionId: string): string | undefined {
  if (!sessionId || sessionId.includes('\0')) return undefined;
  let encoded: string;
  try {
    encoded = `${encodeURIComponent(sessionId)}.json`;
  } catch {
    // Reject lone UTF-16 surrogates instead of leaking URIError.
    return undefined;
  }
  const target = resolve(stateDirectory, encoded);
  const base = stateDirectory.endsWith(sep) ? stateDirectory : `${stateDirectory}${sep}`;
  if (!target.startsWith(base)) return undefined;
  return target;
}

const VALID_ROOT_SOURCES = new Set<RootSource>(['user', 'approval', 'delegation', 'worktree']);

/**
 * Re-validate every persisted field on load — including `assertSafeExtraRoot` on every
 * `extraRoots` entry and `assertSafeIsolatedTempDir` on `isolatedTempDir` — so a tampered
 * or corrupted sidecar can never bypass the write-side security checks.
 */
function parseAndValidatePersistedState(value: unknown): PathFenceState {
  if (!value || typeof value !== 'object') {
    throw new Error('persisted fence state must be an object');
  }
  const v = value as Record<string, unknown>;
  if (v.boundary !== 'standard' && v.boundary !== 'strict') {
    throw new Error(`invalid persisted boundary: ${String(v.boundary)}`);
  }
  if (!Array.isArray(v.extraRoots) || !Array.isArray(v.allowedExtraRoots) || !Array.isArray(v.protectedProjectRoots)) {
    throw new Error('persisted fence root lists must be arrays');
  }

  const validatedExtraRoots: FenceRoot[] = [];
  for (const item of v.extraRoots) {
    if (!item || typeof item !== 'object') throw new Error('persisted extraRoot must be an object');
    const r = item as Record<string, unknown>;
    if (typeof r.path !== 'string' || !r.path) throw new Error('persisted extraRoot.path must be a non-empty string');
    if (r.access !== 'ro' && r.access !== 'rw') throw new Error(`invalid persisted extraRoot.access: ${String(r.access)}`);
    if (typeof r.source !== 'string' || !VALID_ROOT_SOURCES.has(r.source as RootSource)) {
      throw new Error(`invalid persisted extraRoot.source: ${String(r.source)}`);
    }
    const canonical = assertSafeExtraRoot(r.path);
    const entry: FenceRoot = { path: keyOf(canonical), access: r.access, source: r.source as RootSource };
    if (r.reason !== undefined) {
      if (typeof r.reason !== 'string') throw new Error('persisted extraRoot.reason must be a string');
      entry.reason = r.reason;
    }
    validatedExtraRoots.push(entry);
  }

  const allowedExtraRoots: string[] = [];
  for (const p of v.allowedExtraRoots) {
    if (typeof p !== 'string' || !p) throw new Error('persisted allowedExtraRoots entries must be non-empty strings');
    allowedExtraRoots.push(safeCanonical(p));
  }

  const protectedProjectRoots: string[] = [];
  for (const p of v.protectedProjectRoots) {
    if (typeof p !== 'string' || !p) throw new Error('persisted protectedProjectRoots entries must be non-empty strings');
    protectedProjectRoots.push(safeCanonical(p));
  }

  let isolatedTempDir: string | undefined;
  if (v.isolatedTempDir !== undefined) {
    if (typeof v.isolatedTempDir !== 'string' || !v.isolatedTempDir) {
      throw new Error('persisted isolatedTempDir must be a non-empty string');
    }
    isolatedTempDir = assertSafeIsolatedTempDir(v.isolatedTempDir);
  }

  return {
    boundary: v.boundary,
    extraRoots: validatedExtraRoots,
    allowedExtraRoots,
    protectedProjectRoots,
    ...(isolatedTempDir !== undefined ? { isolatedTempDir } : {}),
  };
}

type PersistedReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; state: PathFenceState }
  | { kind: 'corrupt'; error: string };

function readPersistedState(stateDirectory: string, sessionId: string): PersistedReadResult {
  const file = stateFileForSession(stateDirectory, sessionId);
  if (!file) return { kind: 'corrupt', error: 'invalid session id for sidecar path' };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'corrupt', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const raw = JSON.parse(text) as { state?: unknown };
    return { kind: 'ok', state: parseAndValidatePersistedState(raw?.state) };
  } catch (error) {
    return { kind: 'corrupt', error: error instanceof Error ? error.message : String(error) };
  }
}

function writePersistedState(stateDirectory: string, sessionId: string, state: PathFenceState): void {
  const file = stateFileForSession(stateDirectory, sessionId);
  if (!file) {
    throw new Error(`[oneagents-path-fence] refusing to persist fence state for invalid session id: ${JSON.stringify(sessionId)}`);
  }
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, sessionId, state })}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* Ignore cleanup failure. */ }
    throw error;
  }
}

/**
 * `ctx.pathFence` service. Persists per-session fence state in plugin-owned storage
 * (in-memory + optional atomic JSON sidecar per session) so DSH 0.3 session logs are
 * never polluted with unknown un-ignorable event types, while keeping read-only folding
 * of legacy `oneagents/path-boundary` and `oneagents/sandbox-roots` session events.
 */
export class PathFenceService {
  readonly config: PathFenceConfig;
  // Structural ctx; kept loose so no DSH runtime type is imported.
  readonly ctx: {
    sessionProjections?: SessionProjectionsLike;
    get?(name: string): unknown;
    [key: string]: unknown;
  };
  readonly stateDirectory: string | undefined;
  private handle: ProjectionHandleLike<PathFenceState | null> | undefined;
  private readonly states = new Map<string, PathFenceState>();
  private readonly weakStates = new WeakMap<SessionLike, PathFenceState>();
  private readonly diskMisses = new Set<string>();

  constructor(ctx: PathFenceService['ctx'], config: PathFenceConfig = {}) {
    this.ctx = ctx;
    this.config = config;
    this.stateDirectory = resolveStateDirectory(ctx, config);
    this.handle = undefined;
  }

  /** Register the read-only `oneagentsPathFence` projection for legacy historical logs. */
  async init(): Promise<void> {
    const projections = this.ctx.sessionProjections;
    if (projections !== undefined && typeof projections.register === 'function') {
      this.handle = await projections.register<PathFenceState | null>({
        key: PATH_FENCE_PROJECTION_KEY,
        stateVersion: 1,
        // A permissive schema: the folded state is plain JSON. DSH only calls
        // `parse` when restoring a persisted checkpoint row.
        stateSchema: { parse: (value: unknown) => value as PathFenceState | null },
        init: () => null,
        apply: (state, event) => applyPathFenceEvent(state, event),
      });
    }
  }

  private readLegacySessionFence(session: SessionLike): PathFenceState | null {
    if (this.handle !== undefined) return this.handle.stateOf(session);
    return foldPathFenceEvents(session.events ?? []);
  }

  private applyAndPersist(session: SessionLike, event: SessionEventLike): void {
    const current = this.resolveSessionFence(session);
    const next = applyPathFenceEvent(current, event);
    if (next === null) return;
    if (typeof session.id === 'string' && session.id.length > 0) {
      this.states.set(session.id, next);
      this.diskMisses.delete(session.id);
      if (this.stateDirectory !== undefined) {
        writePersistedState(this.stateDirectory, session.id, next);
      }
    } else {
      this.weakStates.set(session, next);
    }
  }

  /** The folded fence state for one live session (`null` when unconfigured). */
  resolveSessionFence(session: SessionLike | undefined | null): PathFenceState | null {
    if (session === undefined || session === null) return null;
    if (typeof session.id === 'string' && session.id.length > 0) {
      const cached = this.states.get(session.id);
      if (cached !== undefined) return cached;
      if (this.stateDirectory !== undefined && !this.diskMisses.has(session.id)) {
        const persisted = readPersistedState(this.stateDirectory, session.id);
        if (persisted.kind === 'ok') {
          this.states.set(session.id, persisted.state);
          return persisted.state;
        }
        if (persisted.kind === 'corrupt') {
          // Fail closed: an unreadable, malformed, or tampered sidecar must never
          // silently relax the session back to `standard`.
          console.warn(`[oneagents-path-fence] failing closed to strict for ${session.id}: ${persisted.error}`);
          return failClosedStrictState();
        }
        this.diskMisses.add(session.id);
      }
    } else {
      const cached = this.weakStates.get(session);
      if (cached !== undefined) return cached;
    }
    return this.readLegacySessionFence(session);
  }

  /**
   * Alias of {@link resolveSessionFence} for the host-side structural caller.
   *
   * `DshA2ABackend.applyPathFence` reads the already-folded state of a reused
   * session through `host.getSessionFence(session)` so a follow-up task that does
   * not restate its preflight directories never silently narrows the fence.
   */
  getSessionFence(session: SessionLike | undefined | null): PathFenceState | null {
    return this.resolveSessionFence(session);
  }

  /** Grant one extra root to a session's future operations. */
  grantRoot(
    session: SessionLike,
    root: { path: string; access: 'ro' | 'rw'; reason?: string; source?: RootSource; grantedBy?: string },
  ): void {
    const canonical = assertSafeExtraRoot(root.path);
    const data: SandboxRootsEvent = {
      op: 'grant',
      path: canonical,
      access: root.access,
      source: root.source ?? 'user',
    };
    if (root.reason !== undefined) data.reason = root.reason;
    if (root.grantedBy !== undefined) data.grantedBy = root.grantedBy;
    this.applyAndPersist(session, { type: 'oneagents/sandbox-roots', data });
  }

  /** Revoke a previously granted extra root. */
  revokeRoot(session: SessionLike, path: string, source?: RootSource): void {
    const data: SandboxRootsEvent = { op: 'revoke', path: safeCanonical(path), access: 'ro', source: source ?? 'user' };
    this.applyAndPersist(session, { type: 'oneagents/sandbox-roots', data });
  }

  /** Configure the session boundary / whitelists. */
  setPathBoundary(
    session: SessionLike,
    config: {
      boundary: PathBoundary;
      allowedExtraRoots?: string[];
      protectedProjectRoots?: string[];
      source?: BoundarySource;
      isolatedTempDir?: string;
    },
  ): void {
    const data: PathBoundaryEvent = { boundary: config.boundary, source: config.source ?? 'user' };
    if (config.allowedExtraRoots !== undefined) data.allowedExtraRoots = config.allowedExtraRoots.map(safeCanonical);
    if (config.protectedProjectRoots !== undefined) {
      data.protectedProjectRoots = config.protectedProjectRoots.map(safeCanonical);
    }
    // Validate BEFORE persisting: an unsafe temp dir must never become
    // recoverable session state that a later read would trust.
    if (config.isolatedTempDir !== undefined) data.isolatedTempDir = assertSafeIsolatedTempDir(config.isolatedTempDir);
    this.applyAndPersist(session, { type: 'oneagents/path-boundary', data });
  }
}

/** The effective fence resolved across a session's lineage. */
export interface EffectiveSessionFence {
  boundary: PathBoundary;
  extraRoots: FenceRoot[];
  allowedExtraRoots: string[];
  protectedProjectRoots: string[];
  /**
   * Per-session isolated temp dir for `read-only` confinement, inherited from the
   * nearest ancestor that configured one (self first).
   */
  isolatedTempDir?: string;
  /** Whether any session in the chain configured a fence. */
  configured: boolean;
  /** The session-id chain walked (self first). */
  chain: string[];
  /**
   * True when the walk hit the depth/delegation cap or an unresolved parent and
   * fail-closed to `strict`. Surfaced so callers/tests can assert the safety net.
   */
  overflowed?: boolean;
}

/** Minimal `ctx` shape needed to resolve lineage. */
export interface LineageContext {
  pathFence?: { resolveSessionFence(session: SessionLike | null | undefined): PathFenceState | null };
  sessions?: { get(id: string): SessionLike | undefined };
  /**
   * Cordis `ctx.get(name)` — reads a sibling fiber's service safely, returning
   * `undefined` when absent. On a real Cordis 4.1.0 proxy a direct
   * `ctx.pathFence` read throws `cannot get property "pathFence" without
   * inject`, so resolve the service through `get` when the host provides it.
   */
  get?(name: string): unknown;
}

/**
 * Read the `pathFence` service without tripping Cordis' inject guard:
 * `ctx.get('pathFence')` is safe on a real Cordis 4.1.0 proxy, and only a plain
 * structural mock falls back to the direct property.
 */
function readPathFence(ctx: LineageContext): PathFenceService | undefined {
  if (typeof ctx.get === 'function') return ctx.get('pathFence') as PathFenceService | undefined;
  return ctx.pathFence as PathFenceService | undefined;
}

/** The parent session id in DSH preference order (`parentSession`, then legacy `parentSessionId`). */
function parentOf(header: SessionHeaderLike | undefined): string | undefined {
  if (header === undefined) return undefined;
  const primary = header.parentSession;
  if (typeof primary === 'string' && primary.length > 0) return primary;
  const legacy = header.parentSessionId;
  if (typeof legacy === 'string' && legacy.length > 0) return legacy;
  return undefined;
}

/**
 * Resolve the effective fence for a session, walking up its parent chain.
 *
 * Inheritance is monotonic ("only inherit, never relax"): the strictest boundary
 * in the chain wins, and every ancestor's explicit extra roots / whitelists are
 * inherited. A child that configures `strict` itself stays strict even when its
 * parent is `standard`; a child of a `strict` parent stays protected even when it
 * does not configure anything.
 *
 * Subagent lineage is read from the real DSH `SessionHeader`: the parent link is
 * `header.parentSession` (legacy `parentSessionId` accepted as a transition
 * fallback), and `origin === 'subagent'` / `delegationDepth` corroborate the
 * classification. If the walk reaches {@link MAX_INHERIT_DEPTH}, `delegationDepth`
 * exceeds it, or a parent link cannot be resolved, we FAIL CLOSED to `strict`
 * instead of silently truncating and relaxing the child's boundary.
 */
export function resolveEffectiveSessionFence(
  ctx: LineageContext,
  sessionOrId: SessionLike | string | undefined | null,
  options: { service?: PathFenceService } = {},
): EffectiveSessionFence {
  const service = options.service ?? readPathFence(ctx);
  const getSession = (id: string): SessionLike | undefined => ctx.sessions?.get?.(id);
  const session = typeof sessionOrId === 'string' ? getSession(sessionOrId) : sessionOrId;
  const result: EffectiveSessionFence = {
    boundary: 'standard',
    extraRoots: [],
    allowedExtraRoots: [],
    protectedProjectRoots: [],
    configured: false,
    chain: [],
  };
  if (session === undefined || session === null) return result;

  const chain: SessionLike[] = [];
  const visited = new Set<string>();
  let current: SessionLike | undefined = session;
  let depth = 0;
  // Fail-closed when we cannot prove the full ancestor chain was examined.
  let overflowed = false;
  for (;;) {
    if (current === undefined) break;
    const id = current.id;
    if (typeof id === 'string') {
      if (visited.has(id)) break; // cycle guard
      visited.add(id);
    }
    chain.push(current);
    // A persisted delegation depth beyond our cap means the real chain is deeper
    // than we will walk: stop and fail closed rather than relax.
    const delegationDepth = current.header?.delegationDepth;
    if (typeof delegationDepth === 'number' && delegationDepth > MAX_INHERIT_DEPTH) {
      overflowed = true;
      break;
    }
    const parentId = parentOf(current.header);
    if (parentId === undefined) break; // top-level session
    if (depth + 1 >= MAX_INHERIT_DEPTH) {
      // A parent remains but the depth cap is reached: fail closed, do not truncate-and-relax.
      overflowed = true;
      break;
    }
    const parent = getSession(parentId);
    if (parent === undefined) {
      // A subagent whose parent we cannot read must not silently fall back to standard.
      overflowed = true;
      break;
    }
    current = parent;
    depth += 1;
  }
  result.chain = chain.map((entry) => entry.id);

  const rootKeys = new Set<string>();
  const addRoot = (root: FenceRoot): void => {
    const key = keyOf(root.path);
    if (rootKeys.has(key)) return;
    rootKeys.add(key);
    result.extraRoots.push(root);
  };
  const addUnique = (list: string[], value: string): void => {
    if (!list.includes(value)) list.push(value);
  };
  const stateOf = (entry: SessionLike): PathFenceState | null =>
    service !== undefined ? service.resolveSessionFence(entry) : foldPathFenceEvents(entry.events ?? []);

  for (const entry of chain) {
    const state = stateOf(entry);
    if (state === null) continue;
    result.configured = true;
    if (state.boundary === 'strict') result.boundary = 'strict';
    for (const root of state.extraRoots) addRoot(root);
    for (const path of state.allowedExtraRoots) addUnique(result.allowedExtraRoots, path);
    for (const path of state.protectedProjectRoots) addUnique(result.protectedProjectRoots, path);
    // Inheritance is self-first: the closest session's temp dir wins, ancestors
    // only fill in when the child configured a boundary without one.
    if (result.isolatedTempDir === undefined && state.isolatedTempDir !== undefined) {
      result.isolatedTempDir = state.isolatedTempDir;
    }
  }
  if (overflowed) {
    // Fail closed: an unverifiable lineage is treated as strict (the safest boundary).
    result.boundary = 'strict';
    result.configured = true;
    result.overflowed = true;
  }
  return result;
}
