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
import type { JsonSchemaNode, PathFenceError } from './types.js';
import { resolveEffectiveSessionFence } from './session-state.js';
import type { LineageContext, PathFenceService, SessionLike } from './session-state.js';
import type { ToolExecutionLike } from './tool-fence.js';

/** Approval outcome vocabulary (mirrors `@deepseek-ai/dsh-user-approval`). */
export type ApprovalOutcomeLike = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

/**
 * Structural approval request (mirrors DSH `@deepseek-ai/dsh-user-approval`'s
 * `ApprovalRequestEvent`). ONLY these fields exist on the real contract:
 * `{ agent, toolName, callId?, reason?, displayReason?, signal? }`. The host's
 * `native-approvals.ts` reads `reason` / `displayReason` keywords — notably
 * `sandbox escalation` / `沙箱提权` — to route a request to HUMAN-only approval,
 * so the escalation semantics must live in those strings, not a custom field.
 */
export interface ApprovalRequestLike {
  agent: unknown;
  toolName: string;
  callId?: string;
  reason?: string;
  displayReason?: { en: string; [locale: string]: string };
  signal?: AbortSignal;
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

  // `ctx.approval.request` requires a real Agent; passing `undefined` would
  // crash the host. Fail closed instead.
  if (options.agent === undefined || options.agent === null) {
    return {
      granted: false,
      code: 'APPROVAL_UNAVAILABLE',
      path: canonical,
      access: options.access,
      escalation: decision.escalation,
      reason: 'no calling agent is available to authorize this directory (fail-closed)',
    };
  }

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
  const accessLabel = options.access === 'rw' ? 'read-write' : 'read-only';
  const baseReason = options.reason ?? `request ${options.access} access to ${canonical}`;
  // Escalating requests MUST carry the `sandbox escalation` / `沙箱提权` marker so
  // the host's native-approvals gate classifies them as HUMAN-only and a
  // non-human answerer cannot auto-approve. Non-escalating (whitelisted `ro`)
  // requests keep ordinary directory wording and never trip that filter.
  const reason = decision.escalation
    ? `sandbox escalation: ${baseReason} (request ${options.access} access to ${canonical})`
    : baseReason;
  const displayReason = decision.escalation
    ? {
        en: `sandbox escalation — allow ${accessLabel} access to ${canonical}?`,
        zh: `沙箱提权 — 允许${accessLabel === 'read-write' ? '读写' : '只读'}访问 ${canonical}？`,
      }
    : {
        en: `Allow ${accessLabel} access to ${canonical}?`,
        zh: `允许${accessLabel === 'read-write' ? '读写' : '只读'}访问 ${canonical}？`,
      };
  const outcome = await approval.request({
    agent: options.agent,
    toolName: 'request_directory_access',
    reason,
    displayReason,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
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

/** Canonical output value `request_directory_access` returns (matches `output.schema`). */
export interface RequestDirectoryAccessOutput {
  granted: boolean;
  path: string;
  access: 'ro' | 'rw';
  message: string;
}

/** Object-rooted raw JSON Schema node (DSH `ObjectJsonSchema` shape). */
type ObjectJsonSchema = JsonSchemaNode & {
  type: 'object';
  additionalProperties: boolean;
  properties: Record<string, JsonSchemaNode>;
};

/**
 * The `request_directory_access` tool definition, shaped like a real DSH
 * `ToolDefinition`: the argument schema is `parameters` (NOT `inputSchema`), and
 * the mandatory `output` declares the canonical `schema` plus a pure `render`
 * projection to model content.
 */
export interface RequestDirectoryAccessTool {
  name: 'request_directory_access';
  description: string;
  parameters: ObjectJsonSchema;
  output: {
    schema: ObjectJsonSchema;
    render(args: unknown, value: RequestDirectoryAccessOutput): Array<{ type: 'text'; text: string }>;
  };
  execute(
    args: { path: string; access?: 'ro' | 'rw'; reason?: string },
    exec: ToolExecutionLike,
  ): Promise<RequestDirectoryAccessOutput>;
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
    // Compiled `ToolSchema.parameters`: standard JSON Schema object with a
    // top-level `required` array and `additionalProperties: false`.
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative directory path.' },
        access: { type: 'string', enum: ['ro', 'rw'], description: 'Requested access mode.' },
        reason: { type: 'string', description: 'Why this directory is needed.' },
      },
      required: ['path', 'access', 'reason'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          granted: { type: 'boolean', description: 'Whether the directory was granted.' },
          path: { type: 'string', description: 'Canonical target directory.' },
          access: { type: 'string', enum: ['ro', 'rw'], description: 'Granted access mode.' },
          message: { type: 'string', description: 'Human-readable outcome.' },
        },
        required: ['granted', 'path', 'access', 'message'],
      },
      render: (_args, value) => [
        { type: 'text', text: `${value.granted ? 'Granted' : 'Denied'}: ${value.message}` },
      ],
    },
    async execute(args, exec) {
      const access: 'ro' | 'rw' = args.access === 'rw' ? 'rw' : 'ro';
      const session = exec.agent?.session;
      if (session === undefined) {
        return {
          granted: false,
          path: args.path,
          access,
          message: 'request_directory_access requires a calling session',
        };
      }
      const result = await requestDirectoryAccess(ctx, service, {
        session,
        agent: exec.agent,
        requestedPath: args.path,
        access,
        ...(args.reason === undefined ? {} : { reason: args.reason }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      });
      const granted = result.granted === true;
      const path = result.path ?? args.path;
      const grantedAccess = result.access ?? access;
      const message = granted
        ? `granted ${grantedAccess} access to ${path}`
        : (result.reason ?? `request for ${grantedAccess} access to ${path} was not granted`);
      // Pure lossless JSON — never carry an `undefined`-valued property.
      return { granted, path, access: grantedAccess, message };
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
