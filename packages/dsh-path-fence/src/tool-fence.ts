/**
 * 1A tool-layer fence: `tools/pre-execute` path boundary enforcement and
 * `tools/post-execute` rewriting of `danger-full-access` escalation bait.
 *
 * Only sessions whose effective boundary is `strict` are affected; ordinary
 * non-strict personal sessions pass through completely untouched.
 *
 * @module @1agents/dsh-path-fence/tool-fence
 */
import { checkToolPathAccess } from './roots.js';
import { PathFenceError } from './types.js';
import type { PathFencePolicy, ToolErrorInfoLike, WorkingDirectoryLike } from './types.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext, PathFenceService, SessionLike } from './session-state.js';

/**
 * Pre-execute decision accepted by DSH's `tools/pre-execute` waterfall.
 *
 * 100% aligned with `@deepseek-ai/dsh-tools`'s `PreToolDecision`
 * (`src/contracts.ts:375-379`): the deny branch is `{ kind: 'deny'; reason;
 * info? }`. There is deliberately no non-contract `decision` field; external
 * callers detect a denial through `kind === 'deny'` and route on `info.code`.
 */
export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string; displayReason?: { readonly en: string; readonly [locale: string]: string } }
  | { kind: 'deny'; reason: string; info?: ToolErrorInfoLike };

/** Post-execute decision accepted by DSH's `tools/post-execute` waterfall. */
export type PostToolDecisionLike =
  | { kind: 'accept' }
  | { kind: 'block'; feedback: Array<{ type: 'text'; text: string }> };

/** Structural tool execution passed to the waterfalls. */
export interface ToolExecutionLike {
  name: string;
  arguments: unknown;
  signal?: AbortSignal;
  agent?: { session?: SessionLike; [key: string]: unknown };
  /** Some executors carry a per-call cwd; used only as a last-resort base. */
  cwd?: string;
  [key: string]: unknown;
}

/** Structural tool result passed to the post-execute waterfall. */
export interface ToolExecutionResultLike {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  error?: { message?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** The structural host context the fence reads. */
export interface ToolFenceContext extends LineageContext {
  on?(event: string, handler: (...args: never[]) => unknown): unknown;
  /**
   * Cordis `ctx.get(name)` — reads a sibling fiber's service safely, returning
   * `undefined` when it is absent. On a real Cordis 4.1.0 proxy a direct
   * `ctx.workingDirectory` read throws `cannot get property "workingDirectory"
   * without inject`, so every service read must go through `get` when present.
   */
  get?(name: string): unknown;
  pathFence?: PathFenceService;
  /** Live working-directory service, used to resolve relative paths like the host does. */
  workingDirectory?: WorkingDirectoryLike;
  [key: string]: unknown;
}

/**
 * Read the live working-directory service without tripping Cordis' inject
 * guard. `ctx.get('workingDirectory')` is safe on a real Cordis 4.1.0 proxy
 * (it reads a sibling fiber's service and returns `undefined` when missing);
 * only a plain structural mock falls back to the direct property.
 */
function readWorkingDirectory(ctx: ToolFenceContext): WorkingDirectoryLike | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get('workingDirectory') as WorkingDirectoryLike | undefined;
  }
  return ctx.workingDirectory;
}

/** Tools whose path arguments require READ access. */
export const FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'read_image',
  'list',
  'list_dir',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'stat',
  'office_render',
  'office_convert',
  'office_recalculate',
  'present',
]);

/** Tools whose path arguments require WRITE access. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'str_replace_editor',
  'apply_patch',
  'delete_file',
]);

/** Office tools that carry their source path in the `input` string argument. */
export const OFFICE_TOOLS: ReadonlySet<string> = new Set(['office_render', 'office_convert', 'office_recalculate']);

/** Patch tools whose `input` is a patch body to scan for file-operation paths. */
export const PATCH_TOOLS: ReadonlySet<string> = new Set(['apply_patch']);

/** Shell tools whose `workdir` / `cwd` must stay inside the readable boundary. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'shell', 'pwsh']);

/**
 * Directory-navigation tools whose target directory must stay inside the
 * readable boundary under `strict`. `working_directory` changes the Session cwd
 * (`cd`) and `terminal_open` starts a persistent shell in `cwd`; both resolve
 * relative paths against the LIVE working directory, so leaving them ungated
 * lets `working_directory({ cd: '/etc' })` move the base and defeat 1A.
 */
export const DIRECTORY_NAV_TOOLS: ReadonlySet<string> = new Set(['working_directory', 'terminal_open']);

/** Argument names that may carry a filesystem path. */
export const PATH_FIELD_NAMES: readonly string[] = [
  'filePath',
  'file_path',
  'path',
  'target',
  'directory',
  'dir',
  'cwd',
  'workdir',
];

/**
 * Tool-specific extra path arguments not covered by {@link PATH_FIELD_NAMES}.
 * `working_directory` takes its target directory on `cd`; scanning it keeps a
 * `cd` out of the boundary from being mistaken for a non-path tool.
 */
export const TOOL_PATH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  working_directory: ['cd'],
};

/** Guidance used when a tool path lands outside the boundary. */
const TOOL_FENCE_GUIDANCE =
  'Prefer a relative path inside the current workspace. An authorized add-dir directory or /tmp is also allowed. To work across directories, call request_directory_access to request access.';

/**
 * Severity ranking for multi-path denial codes (lower = more severe). When a
 * single tool call has several bad paths, the denial reports the most severe
 * code deterministically instead of the last one encountered:
 * `PATH_INVALID` > `PATH_UNSAFE` > `PATH_OUT_OF_BOUNDARY`.
 */
const CODE_SEVERITY: Readonly<Record<string, number>> = {
  PATH_INVALID: 0,
  PATH_UNSAFE: 1,
  PATH_OUT_OF_BOUNDARY: 2,
};

/** Rank a denial code (lower is more severe); unknown codes sort last. */
function codeSeverity(code: string): number {
  return CODE_SEVERITY[code] ?? Number.MAX_SAFE_INTEGER;
}

/** Extract the recognized path-valued arguments from a tool invocation. */
export function extractPathArguments(args: unknown): Array<{ field: string; value: string }> {
  if (args === null || typeof args !== 'object') return [];
  const record = args as Record<string, unknown>;
  const found: Array<{ field: string; value: string }> = [];
  for (const field of PATH_FIELD_NAMES) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) found.push({ field, value });
  }
  return found;
}

/**
 * Parse every file-operation path out of an `apply_patch` patch body:
 * `*** Update File: <path>`, `*** Add File: <path>`, `*** Delete File: <path>`,
 * and `*** Move to: <path>` (the move target of an update hunk).
 */
export function extractApplyPatchPaths(input: string): string[] {
  const paths: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Update File|Add File|Delete File|Move to):[ \t]*(.+?)[ \t]*$/.exec(line);
    if (match !== null && match[1] !== undefined && match[1].length > 0) paths.push(match[1]);
  }
  return paths;
}

/**
 * Extract path-valued arguments for a specific tool, honoring tool-specific
 * argument shapes: `files` (array of strings or `{ path }` objects, as `present`
 * uses), office `input` paths, and `apply_patch` patch bodies. Non-path tools'
 * plain `input` is never treated as a path.
 */
export function extractToolPathArguments(name: string, args: unknown): Array<{ field: string; value: string }> {
  const found: Array<{ field: string; value: string }> = extractPathArguments(args);
  if (args === null || typeof args !== 'object') return found;
  const record = args as Record<string, unknown>;
  for (const field of TOOL_PATH_FIELDS[name] ?? []) {
    const value = record[field];
    if (typeof value === 'string' && value.length > 0) found.push({ field, value });
  }
  const files = record.files;
  if (Array.isArray(files)) {
    files.forEach((entry, index) => {
      if (typeof entry === 'string' && entry.length > 0) {
        found.push({ field: `files[${index}]`, value: entry });
      } else if (entry !== null && typeof entry === 'object') {
        const path = (entry as Record<string, unknown>).path;
        if (typeof path === 'string' && path.length > 0) found.push({ field: `files[${index}].path`, value: path });
      }
    });
  }
  if (OFFICE_TOOLS.has(name) && typeof record.input === 'string' && record.input.length > 0) {
    found.push({ field: 'input', value: record.input });
  }
  if (PATCH_TOOLS.has(name) && typeof record.input === 'string') {
    for (const path of extractApplyPatchPaths(record.input)) found.push({ field: 'input', value: path });
  }
  return found;
}

/** The access kind a tool implies for its path arguments, or `undefined` for non-path tools. */
export function toolPathKind(name: string): 'read' | 'write' | undefined {
  if (FILE_WRITE_TOOLS.has(name)) return 'write';
  if (FILE_READ_TOOLS.has(name)) return 'read';
  if (SHELL_TOOLS.has(name)) return 'read';
  if (DIRECTORY_NAV_TOOLS.has(name)) return 'read';
  return undefined;
}

function sessionOf(exec: ToolExecutionLike): SessionLike | undefined {
  return exec.agent?.session;
}

/** Build a `tools/pre-execute` denial with the host-contract structured identity. */
function denyDecision(reason: string, code: string): PreToolDecisionLike {
  return { kind: 'deny', reason, info: { name: 'PathFenceError', code } };
}

/** Read the committed live working directory from the projection (no I/O, no waterfall). */
function committedCwd(ctx: ToolFenceContext, session: SessionLike | undefined): string | undefined {
  const wd = readWorkingDirectory(ctx);
  if (wd === undefined || session === undefined || typeof wd.get !== 'function') return undefined;
  try {
    const committed = wd.get(session as never);
    if (typeof committed === 'string' && committed.length > 0) return committed;
  } catch {
    // A failing get() must not loosen the fence.
  }
  return undefined;
}

/**
 * The live working directory, matching how DSH resolves a tool's relative paths.
 *
 * DSH's `read`/`glob`/`grep`/`bash`/`terminal_open` resolve relative paths
 * against `ctx.workingDirectory.ensure(agent)`, which reflects a committed
 * `working-directory/change` event — NOT the immutable `session.header.cwd`.
 * Reading the committed directory (`get`) first keeps the fence aligned with the
 * host without triggering the access waterfall; `ensure` is a fallback when only
 * it exists; `exec.cwd`/`header.cwd` are the last resorts.
 */
async function cwdOf(
  ctx: ToolFenceContext,
  session: SessionLike | undefined,
  service: PathFenceService | undefined,
  exec: ToolExecutionLike,
): Promise<string> {
  const committed = committedCwd(ctx, session);
  if (committed !== undefined) return committed;
  const wd = readWorkingDirectory(ctx);
  if (wd !== undefined && exec.agent !== undefined && typeof wd.ensure === 'function') {
    try {
      const ensured = await wd.ensure(exec.agent);
      if (typeof ensured === 'string' && ensured.length > 0) return ensured;
    } catch {
      // Fall through to the immutable bases.
    }
  }
  const fromExec = exec.cwd;
  if (typeof fromExec === 'string' && fromExec.length > 0) return fromExec;
  return boundaryRootOf(session, service);
}

/**
 * The stable boundary root for a session: its original project (`header.cwd`)
 * or the configured fallback. Relative paths RESOLVE against the live cwd, but
 * the readable/writable boundary stays anchored here so a legal `cd sub` does not
 * shrink the fence to the subdirectory.
 */
function boundaryRootOf(session: SessionLike | undefined, service: PathFenceService | undefined): string {
  const fromHeader = session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  const fromConfig = service?.config.workspaceRoot;
  if (typeof fromConfig === 'string' && fromConfig.length > 0) return fromConfig;
  return process.cwd();
}

/** Compose the strict policy anchored on the stable workspace root. */
function policyFor(effective: { extraRoots: PathFencePolicy['extraRoots']; allowedExtraRoots: string[]; protectedProjectRoots: string[] }, workspaceRoot: string): PathFencePolicy {
  return {
    mode: 'workspace-write',
    workspaceRoot,
    extraRoots: effective.extraRoots,
    pathBoundary: 'strict',
    allowedExtraRoots: effective.allowedExtraRoots,
    protectedProjectRoots: effective.protectedProjectRoots,
  };
}

/**
 * Evaluate the 1A fence for one tool execution.
 *
 * Returns `{ kind: 'deny' }` for an out-of-boundary path in a `strict` session,
 * otherwise `{ kind: 'allow' }`. Non-strict sessions always allow.
 */
export async function evaluateToolFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
  exec: ToolExecutionLike,
): Promise<PreToolDecisionLike> {
  const session = sessionOf(exec);
  const effective = resolveEffectiveSessionFence(ctx, session, service === undefined ? {} : { service });
  if (effective.boundary !== 'strict') return { kind: 'allow' };

  const kind = toolPathKind(exec.name);
  if (kind === undefined) return { kind: 'allow' };

  // Resolution base is the LIVE working directory (matches the host); the
  // boundary root stays the original workspace so a legal `cd sub` cannot
  // shrink the fence, and a bypass `cd /etc` cannot widen it.
  const cwd = await cwdOf(ctx, session, service, exec);
  const policy = policyFor(effective, boundaryRootOf(session, service));
  let pathArgs: Array<{ field: string; value: string }>;
  try {
    pathArgs = extractToolPathArguments(exec.name, exec.arguments);
  } catch (error) {
    // Parsing failure is fail-closed: never treat an unparseable path tool as safe.
    const message = error instanceof Error ? error.message : String(error);
    return denyDecision(
      `Path boundary denied this ${kind} on tool "${exec.name}": could not parse its path arguments (${message}). ${TOOL_FENCE_GUIDANCE}`,
      'PATH_INVALID',
    );
  }
  // `apply_patch` is allowed to span many files, so EVERY operation path must be
  // verified; a patch whose paths cannot be parsed is refused, never silently run.
  if (PATCH_TOOLS.has(exec.name) && pathArgs.length === 0) {
    return denyDecision(
      `Path boundary denied this write on tool "${exec.name}": the patch input contained no parseable file-operation path, so it cannot be verified. ${TOOL_FENCE_GUIDANCE}`,
      'PATH_INVALID',
    );
  }
  const reasons: string[] = [];
  let code: string | undefined;
  for (const { field, value } of pathArgs) {
    const result = checkToolPathAccess({ requestedPath: value, cwd, kind, policy });
    if (!result.allowed) {
      reasons.push(`argument "${field}" (${JSON.stringify(value)}): ${result.reason}`);
      // Keep the most severe failure code rather than letting the last failing
      // path overwrite it: a patch that mixes an invalid path with an
      // out-of-boundary path must report the stable `PATH_INVALID`, not depend
      // on iteration order.
      if (code === undefined || codeSeverity(result.code) < codeSeverity(code)) {
        code = result.code;
      }
    }
  }
  if (reasons.length === 0) return { kind: 'allow' };
  return denyDecision(
    `Path boundary denied this ${kind} on tool "${exec.name}": ${reasons.join('; ')} ${TOOL_FENCE_GUIDANCE}`,
    code ?? 'PATH_OUT_OF_BOUNDARY',
  );
}

/** Build the `tools/pre-execute` handler for a context/service pair. */
export function createPreExecuteFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
): (exec: ToolExecutionLike, next: () => Promise<PreToolDecisionLike>) => Promise<PreToolDecisionLike> {
  return async (exec, next) => {
    const decision = await evaluateToolFence(ctx, service, exec);
    if (decision.kind === 'deny') return decision;
    return next();
  };
}

/**
 * Whether a failed tool result carries sandbox escalation bait.
 *
 * Matches the REAL DSH sandbox wording (`@deepseek-ai/dsh-sandbox/src/escalation.ts`):
 * the `[sandbox:` denial marker (`… file access denied under <mode> mode]`) and
 * the escalation hint (`… escalation available — retry this exact <subject> once
 * with sandbox_permissions …`), as well as any explicit `danger-full-access`
 * literal. Ordinary tool failures never match.
 */
export function isDangerFullAccessInducement(result: ToolExecutionResultLike): boolean {
  if (result === null || typeof result !== 'object') return false;
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  if (typeof result.error?.message === 'string') parts.push(result.error.message);
  const text = parts.join('\n');
  if (text.includes('danger-full-access')) return true;
  if (!text.includes('[sandbox:')) return false;
  return (
    /escalation available/i.test(text)
    || /sandbox_permissions/i.test(text)
    || /file access denied/i.test(text)
  );
}

/** The corrective guidance replacing escalation bait. */
export const DANGER_FULL_ACCESS_REDIRECT =
  'This operation was blocked by the path boundary. Prefer a relative path inside the current workspace, or call request_directory_access to request access to another directory.';

/**
 * Build the `tools/post-execute` handler for a context/service pair. In `strict`
 * sessions it rewrites `danger-full-access` escalation bait into actionable
 * relative-path / `request_directory_access` guidance.
 */
export function createPostExecuteFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
): (
  exec: ToolExecutionLike,
  result: ToolExecutionResultLike,
  next: () => Promise<PostToolDecisionLike>,
) => Promise<PostToolDecisionLike> {
  return async (exec, result, next) => {
    const session = sessionOf(exec);
    const effective = resolveEffectiveSessionFence(ctx, session, service === undefined ? {} : { service });
    if (effective.boundary === 'strict' && isDangerFullAccessInducement(result)) {
      return { kind: 'block', feedback: [{ type: 'text', text: DANGER_FULL_ACCESS_REDIRECT }] };
    }
    return next();
  };
}

/** Request payload of DSH's `working-directory/access` waterfall. */
export interface WorkingDirectoryAccessRequestLike {
  agent?: { session?: SessionLike; [key: string]: unknown };
  /** Target directory to validate; `null` validates the current directory (`ensure`). */
  path: string | null;
  signal?: AbortSignal;
  [key: string]: unknown;
}

/**
 * Build the `working-directory/access` waterfall handler.
 *
 * Closes the cwd bypass at its root: DSH `working-directory/src/index.ts:32,188`
 * emits this waterfall on every `set` (`cd`, `path` = requested dir) and `ensure`
 * (`path` = null). In a `strict` session the target directory must stay inside
 * the readable boundary; a rejection fails the access and leaves the recorded
 * directory unchanged, so `working_directory({ cd: '/etc' })` can never move the
 * base that `read`/`glob`/`grep`/`bash`/`terminal_open` resolve against.
 *
 * The target resolves relative to the LIVE committed directory (matching the
 * host), while the boundary stays anchored on the session's original workspace.
 */
export function createWorkingDirectoryAccessFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
): (request: WorkingDirectoryAccessRequestLike, next: () => Promise<string>) => Promise<string> {
  return async (request, next) => {
    const session = request?.agent?.session;
    const effective = resolveEffectiveSessionFence(ctx, session, service === undefined ? {} : { service });
    if (effective.boundary !== 'strict') return next();

    const liveCwd = committedCwd(ctx, session) ?? boundaryRootOf(session, service);
    const boundaryRoot = boundaryRootOf(session, service);
    const target = request.path === null || request.path === undefined ? liveCwd : request.path;
    const policy = policyFor(effective, boundaryRoot);
    const result = checkToolPathAccess({ requestedPath: target, cwd: liveCwd, kind: 'read', policy });
    if (!result.allowed) {
      const resolved = result.canonicalPath ?? target;
      throw new PathFenceError(
        'PATH_OUT_OF_BOUNDARY',
        `Path boundary denied working-directory access to ${JSON.stringify(resolved)}: ${result.reason} ${TOOL_FENCE_GUIDANCE}`,
      );
    }
    return next();
  };
}

/**
 * Install every waterfall listener. Returns a disposer.
 */
export function installToolFence(ctx: ToolFenceContext, service: PathFenceService | undefined): () => void {
  const disposers: Array<() => void> = [];
  if (typeof ctx.on === 'function') {
    const on = ctx.on.bind(ctx) as (event: string, handler: (...args: unknown[]) => unknown) => unknown;
    const pre = on('tools/pre-execute', createPreExecuteFence(ctx, service) as unknown as (...args: unknown[]) => unknown);
    const post = on('tools/post-execute', createPostExecuteFence(ctx, service) as unknown as (...args: unknown[]) => unknown);
    const wd = on(
      'working-directory/access',
      createWorkingDirectoryAccessFence(ctx, service) as unknown as (...args: unknown[]) => unknown,
    );
    for (const disposer of [pre, post, wd]) if (typeof disposer === 'function') disposers.push(disposer as () => void);
  }
  return () => {
    for (const disposer of disposers) disposer();
  };
}
