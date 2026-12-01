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
import type { PathFencePolicy } from './types.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext, PathFenceService, SessionLike } from './session-state.js';

/** Pre-execute decision accepted by DSH's `tools/pre-execute` waterfall. */
export type PreToolDecisionLike =
  | { kind: 'allow' }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string }
  | { kind: 'deny'; reason: string; info?: unknown; decision?: 'deny' };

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
  pathFence?: PathFenceService;
  [key: string]: unknown;
}

/** Tools whose path arguments require READ access. */
export const FILE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'list',
  'list_dir',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'stat',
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

/** Shell tools whose `workdir` / `cwd` must stay inside the readable boundary. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'shell', 'pwsh']);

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

/** Guidance used when a tool path lands outside the boundary. */
const TOOL_FENCE_GUIDANCE =
  'Prefer a relative path inside the current workspace. An authorized add-dir directory or /tmp is also allowed. To work across directories, call request_directory_access to request access.';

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

/** The access kind a tool implies for its path arguments, or `undefined` for non-path tools. */
export function toolPathKind(name: string): 'read' | 'write' | undefined {
  if (FILE_WRITE_TOOLS.has(name)) return 'write';
  if (FILE_READ_TOOLS.has(name)) return 'read';
  if (SHELL_TOOLS.has(name)) return 'read';
  return undefined;
}

function sessionOf(exec: ToolExecutionLike): SessionLike | undefined {
  return exec.agent?.session;
}

function cwdOf(session: SessionLike | undefined, service: PathFenceService | undefined): string {
  const fromHeader = session?.header?.cwd;
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader;
  const fromConfig = service?.config.workspaceRoot;
  if (typeof fromConfig === 'string' && fromConfig.length > 0) return fromConfig;
  return process.cwd();
}

/**
 * Evaluate the 1A fence for one tool execution.
 *
 * Returns `{ kind: 'deny' }` for an out-of-boundary path in a `strict` session,
 * otherwise `{ kind: 'allow' }`. Non-strict sessions always allow.
 */
export function evaluateToolFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
  exec: ToolExecutionLike,
): PreToolDecisionLike {
  const session = sessionOf(exec);
  const effective = resolveEffectiveSessionFence(ctx, session, service === undefined ? {} : { service });
  if (effective.boundary !== 'strict') return { kind: 'allow' };

  const kind = toolPathKind(exec.name);
  if (kind === undefined) return { kind: 'allow' };

  const cwd = cwdOf(session, service);
  const policy: PathFencePolicy = {
    mode: 'workspace-write',
    workspaceRoot: cwd,
    extraRoots: effective.extraRoots,
    pathBoundary: 'strict',
    allowedExtraRoots: effective.allowedExtraRoots,
    protectedProjectRoots: effective.protectedProjectRoots,
  };
  const reasons: string[] = [];
  for (const { field, value } of extractPathArguments(exec.arguments)) {
    const result = checkToolPathAccess({ requestedPath: value, cwd, kind, policy });
    if (!result.allowed) {
      reasons.push(`argument "${field}" (${JSON.stringify(value)}): ${result.reason}`);
    }
  }
  if (reasons.length === 0) return { kind: 'allow' };
  return {
    kind: 'deny',
    decision: 'deny',
    reason: `Path boundary denied this ${kind} on tool "${exec.name}": ${reasons.join('; ')} ${TOOL_FENCE_GUIDANCE}`,
  };
}

/** Build the `tools/pre-execute` handler for a context/service pair. */
export function createPreExecuteFence(
  ctx: ToolFenceContext,
  service: PathFenceService | undefined,
): (exec: ToolExecutionLike, next: () => Promise<PreToolDecisionLike>) => Promise<PreToolDecisionLike> {
  return async (exec, next) => {
    const decision = evaluateToolFence(ctx, service, exec);
    if (decision.kind === 'deny') return decision;
    return next();
  };
}

/** Whether a failed tool result contains `[sandbox:` escalation bait toward `danger-full-access`. */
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
  return text.includes('[sandbox:') && text.includes('danger-full-access');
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

/**
 * Install both waterfall listeners. Returns a disposer.
 */
export function installToolFence(ctx: ToolFenceContext, service: PathFenceService | undefined): () => void {
  const disposers: Array<() => void> = [];
  if (typeof ctx.on === 'function') {
    const on = ctx.on.bind(ctx) as (event: string, handler: (...args: unknown[]) => unknown) => unknown;
    const pre = on('tools/pre-execute', createPreExecuteFence(ctx, service) as unknown as (...args: unknown[]) => unknown);
    const post = on('tools/post-execute', createPostExecuteFence(ctx, service) as unknown as (...args: unknown[]) => unknown);
    for (const disposer of [pre, post]) if (typeof disposer === 'function') disposers.push(disposer as () => void);
  }
  return () => {
    for (const disposer of disposers) disposer();
  };
}
