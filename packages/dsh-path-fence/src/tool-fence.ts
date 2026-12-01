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
  let pathArgs: Array<{ field: string; value: string }>;
  try {
    pathArgs = extractToolPathArguments(exec.name, exec.arguments);
  } catch (error) {
    // Parsing failure is fail-closed: never treat an unparseable path tool as safe.
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: 'deny',
      decision: 'deny',
      reason: `Path boundary denied this ${kind} on tool "${exec.name}": could not parse its path arguments (${message}). ${TOOL_FENCE_GUIDANCE}`,
    };
  }
  // `apply_patch` is allowed to span many files, so EVERY operation path must be
  // verified; a patch whose paths cannot be parsed is refused, never silently run.
  if (PATCH_TOOLS.has(exec.name) && pathArgs.length === 0) {
    return {
      kind: 'deny',
      decision: 'deny',
      reason: `Path boundary denied this write on tool "${exec.name}": the patch input contained no parseable file-operation path, so it cannot be verified. ${TOOL_FENCE_GUIDANCE}`,
    };
  }
  const reasons: string[] = [];
  for (const { field, value } of pathArgs) {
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
