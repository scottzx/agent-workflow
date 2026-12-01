/**
 * 3A dynamic `add-dir`: the `request_directory_access` tool.
 *
 * A request first canonicalizes the path and refuses sensitive host paths via the
 * blacklist. It then classifies the request per the 3A rule:
 * - `rw` is ALWAYS an escalation (human approval only);
 * - `ro` is non-escalating (Coach may approve) only when the directory is under
 *   the session's `allowedExtraRoots`; otherwise it escalates.
 *
 * On human approval the tool appends a `oneagents/sandbox-roots` grant so the
 * next tool/command observes it immediately.
 *
 * @module @1agents/dsh-path-fence/directory-tool
 */
import { assertSafeExtraRoot, canonicalizePath, isExistingDirectory, isPathUnder } from './roots.js';
import type { PathFenceError } from './types.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext, PathFenceService, SessionLike } from './session-state.js';
import type { ToolExecutionLike } from './tool-fence.js';

/** Approval outcome vocabulary (mirrors `@deepseek-ai/dsh-user-approval`). */
export type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

/** Structural approval request. Extra fields carry the structured escalation data. */
export interface ApprovalRequestLike {
  agent?: unknown;
  toolName: string;
  reason?: string;
  displayReason?: { en: string; [locale: string]: string };
  signal?: AbortSignal;
  /** Whether this request needs a human (escalation) or a Coach may approve. */
  escalation?: boolean;
  /** Canonical target directory. */
  targetPath?: string;
  /** Requested access mode. */
  access?: 'ro' | 'rw';
  [key: string]: unknown;
}

/** Structural `ctx.approval` service. */
export interface ApprovalServiceLike {
  request(request: ApprovalRequestLike): Promise<ApprovalOutcomeLike>;
}

/** Structural `ctx.tools` registry. */
export interface ToolRegistryLike {
  register(definition: unknown): unknown;
}

/** Structural host context for the directory tool. */
export interface DirectoryToolContext extends LineageContext {
  approval?: ApprovalServiceLike;
  tools?: ToolRegistryLike;
  pathFence?: PathFenceService;
  [key: string]: unknown;
}

/** Pure classification of one directory-access request (no approval, no mutation). */
export interface DirectoryAccessDecision {
  canonicalPath: string;
  access: 'ro' | 'rw';
  /** `true` when only a human may approve. */
  escalation: boolean;
}

/**
 * Classify a directory-access request per the 3A escalation rule.
 *
 * @throws {PathFenceError} `PATH_INVALID` for a NUL/empty path.
 */
export function evaluateDirectoryAccessRequest(input: {
  requestedPath: string;
  cwd: string;
  access: 'ro' | 'rw';
  allowedExtraRoots?: readonly string[];
}): DirectoryAccessDecision {
  const canonicalPath = canonicalizePath(input.requestedPath, input.cwd);
  if (input.access === 'rw') {
    return { canonicalPath, access: 'rw', escalation: true };
  }
  const whitelisted = (input.allowedExtraRoots ?? []).some((root) => {
    try {
      return isPathUnder(canonicalPath, root);
    } catch {
      return false;
    }
  });
  return { canonicalPath, access: 'ro', escalation: !whitelisted };
}

/** Result of a directory-access request. */
export interface RequestDirectoryAccessResult {
  granted: boolean;
  code?: string;
  path?: string;
  access?: 'ro' | 'rw';
  escalation?: boolean;
  reason?: string;
}

/** Options for {@link requestDirectoryAccess}. */
export interface RequestDirectoryAccessOptions {
  session: SessionLike;
  agent?: unknown;
  requestedPath: string;
  access: 'ro' | 'rw';
  reason?: string;
  signal?: AbortSignal;
}

function errorCode(error: unknown): string {
  return error !== null && typeof error === 'object' && 'code' in error ? String((error as PathFenceError).code) : 'PATH_UNSAFE';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validate, classify and (on approval) perform one directory-access request.
 *
 * Fail-closed: a rejected/cancelled/unavailable approval grants nothing, and a
 * sensitive path is refused before any approval is requested.
 */
export async function requestDirectoryAccess(
  ctx: DirectoryToolContext,
  service: PathFenceService,
  options: RequestDirectoryAccessOptions,
): Promise<RequestDirectoryAccessResult> {
  const cwd = options.session.header?.cwd ?? service.config.workspaceRoot ?? process.cwd();
  let canonical: string;
  try {
    canonical = assertSafeExtraRoot(options.requestedPath, cwd);
  } catch (error) {
    return { granted: false, code: errorCode(error), reason: errorMessage(error) };
  }
  if (!isExistingDirectory(canonical)) {
    return {
      granted: false,
      code: 'NOT_A_DIRECTORY',
      path: canonical,
      reason: `requested path ${JSON.stringify(canonical)} is not an existing directory`,
    };
  }
  const effective = resolveEffectiveSessionFence(ctx, options.session, { service });
  const decision = evaluateDirectoryAccessRequest({
    requestedPath: canonical,
    cwd,
    access: options.access,
    allowedExtraRoots: effective.allowedExtraRoots,
  });

  const approval = ctx.approval;
  if (approval === undefined || typeof approval.request !== 'function') {
    return {
      granted: false,
      code: 'APPROVAL_UNAVAILABLE',
      path: canonical,
      access: options.access,
      escalation: decision.escalation,
      reason: 'no approval channel is available to authorize this directory',
    };
  }
  const outcome = await approval.request({
    agent: options.agent,
    toolName: 'request_directory_access',
    reason: options.reason ?? `request ${options.access} access to ${canonical}`,
    displayReason: {
      en: `Allow ${options.access === 'rw' ? 'read-write' : 'read-only'} access to ${canonical}?`,
    },
    signal: options.signal,
    escalation: decision.escalation,
    targetPath: canonical,
    access: options.access,
  });
  if (outcome !== 'allowed-once') {
    const code = outcome === 'cancelled' ? 'APPROVAL_CANCELLED' : outcome === 'unavailable' ? 'APPROVAL_UNAVAILABLE' : 'APPROVAL_REJECTED';
    return {
      granted: false,
      code,
      path: canonical,
      access: options.access,
      escalation: decision.escalation,
      reason: `directory access request was ${outcome}`,
    };
  }
  service.grantRoot(options.session, {
    path: canonical,
    access: options.access,
    source: 'approval',
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  });
  return { granted: true, path: canonical, access: options.access, escalation: decision.escalation };
}

/** The `request_directory_access` tool definition. */
export interface RequestDirectoryAccessTool {
  name: 'request_directory_access';
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
  execute(
    args: { path: string; access?: 'ro' | 'rw'; reason?: string },
    exec: ToolExecutionLike,
  ): Promise<RequestDirectoryAccessResult>;
}

/** Build the `request_directory_access` tool bound to a context/service pair. */
export function createRequestDirectoryAccessTool(
  ctx: DirectoryToolContext,
  service: PathFenceService,
): RequestDirectoryAccessTool {
  return {
    name: 'request_directory_access',
    description:
      'Request temporary access to a directory outside the workspace. `access: "rw"` always needs human approval; `access: "ro"` may be auto-approved for pre-authorized roots. Sensitive host paths are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative directory path.' },
        access: { type: 'string', enum: ['ro', 'rw'], description: 'Requested access mode.' },
        reason: { type: 'string', description: 'Why this directory is needed.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const session = exec.agent?.session;
      if (session === undefined) {
        return { granted: false, code: 'NO_SESSION', reason: 'request_directory_access requires a calling session' };
      }
      const access: 'ro' | 'rw' = args.access === 'rw' ? 'rw' : 'ro';
      return requestDirectoryAccess(ctx, service, {
        session,
        agent: exec.agent,
        requestedPath: args.path,
        access,
        ...(args.reason === undefined ? {} : { reason: args.reason }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      });
    },
  };
}

/** Register the tool on `ctx.tools` when available. */
export function installDirectoryTool(
  ctx: DirectoryToolContext,
  service: PathFenceService,
): RequestDirectoryAccessTool {
  const tool = createRequestDirectoryAccessTool(ctx, service);
  if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') ctx.tools.register(tool);
  return tool;
}
