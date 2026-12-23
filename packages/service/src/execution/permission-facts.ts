/**
 * Structured facts for tool-permission requests.
 *
 * A2A permission decisions must never depend on the project-wide
 * `.1agents/allow-rules.json` coarse allowlist: that file is a per-project
 * "always allow this tool prefix" cache and has no notion of the declared
 * read-only roots, the current job, or the caller's identity. The gateway's
 * policy layer (see `readonly-policy.ts`) works only from the facts declared
 * here, which are validated, bounded and auditable.
 *
 * All fields are optional so older callers that only send `toolTitle` /
 * `toolDetail` keep working. A missing fact never widens permission: policy
 * evaluation is fail-closed.
 *
 * Source boundary (per acp-dsh-plugin-pm): ACP callers normalise these fields
 * from `RequestPermissionRequest.toolCall` (`rawInput` / `locations` / `kind` /
 * `name`); DSH-native callers correlate `approval/request` with
 * `tools/pre-execute` `ToolExecutionLike.arguments` by agentId+callId. The
 * gateway never infers structured facts from `reason` or `toolDetail` text.
 */
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

export const PERMISSION_TOOL_KINDS = ['read', 'write', 'shell', 'network', 'unknown'] as const;
export type PermissionToolKind = (typeof PERMISSION_TOOL_KINDS)[number];
export const PERMISSION_RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type PermissionRisk = (typeof PERMISSION_RISK_LEVELS)[number];

const noControl = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
export const permissionArgvEntry = z.string().max(512).refine(noControl, 'argv entries may not contain control characters');
export const permissionPathEntry = z.string().trim().min(1).max(1024).refine(noControl, 'paths may not contain control characters');

/** Bounded, validated argv. A value beyond these bounds is rejected, never truncated into a different command. */
export const permissionArgvSchema = z.array(permissionArgvEntry).max(64);
export const permissionPathsSchema = z.array(permissionPathEntry).max(32);
export const permissionToolKindSchema = z.enum(PERMISSION_TOOL_KINDS);
export const permissionRiskSchema = z.enum(PERMISSION_RISK_LEVELS);

/** The structured fact bundle. `escalation` stays a top-level ProcessRequest field for compatibility. */
export const permissionFactsSchema = z.object({
  toolKind: permissionToolKindSchema,
  argv: permissionArgvSchema.optional(),
  paths: permissionPathsSchema.optional(),
  risk: permissionRiskSchema.optional(),
}).strict();
export type PermissionFacts = z.infer<typeof permissionFactsSchema>;

/**
 * Explicit guard documenting the A2A boundary. There is intentionally no
 * function that reads `.1agents/allow-rules.json` anywhere in the A2A gateway;
 * callers must present facts instead. The name is exported so tests can assert
 * that the constant is present and unchanged.
 */
export const A2A_ALLOW_RULES_DISABLED = true as const;
export const ALLOW_RULES_FILE = '.1agents/allow-rules.json';

/** SHA-256 prefix used in audit records. Long enough to be unique, short enough to stay bounded. */
export function auditHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Turn an absolute path into a workspace-relative audit path. Paths outside the
 * workspace become `outside:<hash>`; no host layout leaks into the ledger.
 */
export function auditPath(path: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !isAbsolute(path) || !isAbsolute(workspaceRoot)) return `outside:${auditHash(path)}`;
  const root = resolve(workspaceRoot);
  const target = resolve(path);
  if (target === root) return '.';
  const rel = relative(root, target);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return `outside:${auditHash(path)}`;
  return rel.split(sep).join('/');
}

export interface PermissionAuditInput {
  requestId: string;
  jobId: string;
  attemptId: string;
  kind: 'question' | 'plan' | 'permission';
  toolTitle?: string;
  toolDetail?: string;
  toolKind?: PermissionToolKind;
  argv?: readonly string[];
  paths?: readonly string[];
  risk?: PermissionRisk;
  escalation?: boolean;
  outcome?: string;
  decidedBy?: { kind: string; agent?: string; sessionId?: string };
  note?: string;
}

/** Redacted audit metadata: no raw argv, toolDetail, note or absolute host path is ever recorded. */
export interface PermissionAuditRecord {
  requestId: string;
  jobId: string;
  attemptId: string;
  kind: string;
  toolKind: PermissionToolKind | 'unknown';
  toolTitleHash?: string;
  argvHash?: string;
  argvCount: number;
  pathCount: number;
  relativePaths: string[];
  pathHashes: string[];
  risk: PermissionRisk | 'unknown';
  escalation: boolean;
  outcome?: string;
  decidedBy?: string;
  noteHash?: string;
}

/**
 * Build the one bounded, redacted audit record used for every process-request
 * transition (open, answer, expire, policy decision). Text payloads are reduced
 * to a hash plus a length; paths are reduced to workspace-relative forms plus a
 * hash. This is the privacy boundary of the permission subsystem.
 */
export function redactPermissionAudit(input: PermissionAuditInput, workspaceRoot?: string): PermissionAuditRecord {
  const record: PermissionAuditRecord = {
    requestId: input.requestId,
    jobId: input.jobId,
    attemptId: input.attemptId,
    kind: input.kind,
    toolKind: input.toolKind ?? 'unknown',
    argvCount: input.argv?.length ?? 0,
    pathCount: input.paths?.length ?? 0,
    relativePaths: (input.paths ?? []).map(path => auditPath(path, workspaceRoot)).slice(0, 32),
    pathHashes: (input.paths ?? []).map(auditHash).slice(0, 32),
    risk: input.risk ?? 'unknown',
    escalation: input.escalation === true,
  };
  if (input.toolTitle) record.toolTitleHash = auditHash(input.toolTitle);
  if (input.argv?.length) record.argvHash = auditHash(JSON.stringify(input.argv));
  if (input.toolDetail) record.argvHash ??= auditHash(`detail:${input.toolDetail}`);
  if (input.note) record.noteHash = auditHash(input.note);
  if (input.outcome) record.outcome = input.outcome;
  if (input.decidedBy) record.decidedBy = input.decidedBy.kind;
  return record;
}
