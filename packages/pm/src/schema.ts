/**
 * Core schemas, state transitions, error codes, ULID generator, and canonical
 * deliveryDigest helpers for the acp-pm/v1 protocol.
 *
 * Pure domain module: depends only on `zod` and Node built-ins.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const PM_SCHEMA_VERSION = 1;
export const PM_PROTOCOL_VERSION = 'acp-pm/v1';

export const MAX_SUMMARY_CODE_POINTS = 400;
export const MAX_BODY_BYTES = 8192;
export const DEFAULT_MAX_DEPTH = 8;
export const HARD_MAX_DEPTH = 16;
export const DEFAULT_PM_LIST_LIMIT = 30;
export const MAX_PM_LIST_LIMIT = 100;
export const MAX_LINKED_CHILD_SCOPES = 64;

/** Identity keys that callers are strictly forbidden from supplying. */
export const FORBIDDEN_IDENTITY_KEYS = [
  'authorKind',
  'authorId',
  'authorSessionId',
  'originSessionId',
  'jobId',
  'attemptId',
] as const;

// ---------------------------------------------------------------------------
// Error codes & PmError (§7.5)
// ---------------------------------------------------------------------------

export const PM_ERROR_CODES = [
  'PM_SCOPE_UNREGISTERED',
  'PM_SCOPE_FORBIDDEN',
  'PM_ROLE_FORBIDDEN',
  'PM_NOT_FOUND',
  'PM_INVALID_STATE',
  'PM_REVISION_CONFLICT',
  'PM_SUMMARY_TOO_LARGE',
  'PM_BODY_TOO_LARGE',
  'PM_LINK_CYCLE',
  'PM_IDEMPOTENCY_CONFLICT',
  'PM_INDEX_UNAVAILABLE',
] as const;

export type PmErrorCode = (typeof PM_ERROR_CODES)[number];

export class PmError extends Error {
  readonly code: PmErrorCode;
  readonly retryable = false as const;
  readonly details?: Record<string, unknown>;

  constructor(code: PmErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'PmError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  toJSON(): { code: PmErrorCode; message: string; retryable: false; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      retryable: false,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isPmError(error: unknown): error is PmError {
  return error instanceof PmError;
}

// ---------------------------------------------------------------------------
// Crockford Base32 ULID generator (lowercase to match RFC examples)
// ---------------------------------------------------------------------------

const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
let lastUlidTime = -1;
const lastUlidRandom = new Uint8Array(10);

function encodeTime(ms: number): string {
  let value = Math.max(0, Math.floor(ms));
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    const mod = value % 32;
    out = CROCKFORD_ALPHABET[mod]! + out;
    value = (value - mod) / 32;
  }
  return out;
}

function incrementRandom80(bytes: Uint8Array): boolean {
  for (let i = 9; i >= 0; i -= 1) {
    const next = (bytes[i]! + 1) & 0xff;
    bytes[i] = next;
    if (next !== 0) return true;
  }
  return false;
}

function encodeRandom80(bytes: Uint8Array): string {
  // 80 bits -> 16 base32 chars (5 bits each)
  let bitBuffer = 0;
  let bits = 0;
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    bitBuffer = (bitBuffer << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD_ALPHABET[(bitBuffer >> bits) & 0x1f]!;
    }
  }
  return out;
}

export function generateUlid(nowMs: number = Date.now()): string {
  const time = Math.floor(nowMs);
  if (time === lastUlidTime) {
    if (!incrementRandom80(lastUlidRandom)) {
      const fresh = randomBytes(10);
      lastUlidRandom.set(fresh);
    }
  } else {
    lastUlidTime = time;
    lastUlidRandom.set(randomBytes(10));
  }
  return encodeTime(time) + encodeRandom80(lastUlidRandom);
}

export const newIssueId = (nowMs?: number): string => `iss_${generateUlid(nowMs)}`;
export const newPrId = (nowMs?: number): string => `pr_${generateUlid(nowMs)}`;
export const newCommentId = (nowMs?: number): string => `cmt_${generateUlid(nowMs)}`;

// ---------------------------------------------------------------------------
// Conciseness limits (hard reject, never silently truncate)
// ---------------------------------------------------------------------------

export function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

export function assertSummaryWithinLimit(summary: string): void {
  const length = countCodePoints(summary);
  if (length > MAX_SUMMARY_CODE_POINTS) {
    throw new PmError(
      'PM_SUMMARY_TOO_LARGE',
      `Summary exceeds hard limit of ${MAX_SUMMARY_CODE_POINTS} Unicode code points (got ${length}).`,
      { limit: MAX_SUMMARY_CODE_POINTS, actual: length },
    );
  }
}

export function assertBodyWithinLimit(body: string): void {
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_BODY_BYTES) {
    throw new PmError(
      'PM_BODY_TOO_LARGE',
      `Body exceeds hard limit of ${MAX_BODY_BYTES} UTF-8 bytes (got ${bytes}).`,
      { limit: MAX_BODY_BYTES, actual: bytes },
    );
  }
}

// ---------------------------------------------------------------------------
// Core enums & actor identity
// ---------------------------------------------------------------------------

export const scopeStatusSchema = z.enum(['active', 'archived']);
export type ScopeStatus = z.infer<typeof scopeStatusSchema>;

export const issueKindSchema = z.enum(['task', 'requirement', 'bug', 'discussion']);
export type IssueKind = z.infer<typeof issueKindSchema>;

export const issueStateSchema = z.enum(['open', 'closed']);
export type IssueState = z.infer<typeof issueStateSchema>;

export const prKindSchema = z.enum(['code', 'artifacts', 'report']);
export type PrKind = z.infer<typeof prKindSchema>;

export const prStateSchema = z.enum(['draft', 'open', 'changes_requested', 'approved', 'merged', 'closed']);
export type PrState = z.infer<typeof prStateSchema>;

export const prVerdictSchema = z.enum(['comment', 'request_changes', 'approve']);
export type PrVerdict = z.infer<typeof prVerdictSchema>;

export const linkRelationSchema = z.enum(['closes', 'relates', 'sub_issue', 'depends_on']);
export type LinkRelation = z.infer<typeof linkRelationSchema>;

export const issueLinkRelationSchema = z.enum(['relates', 'sub_issue', 'depends_on']);
export type IssueLinkRelation = z.infer<typeof issueLinkRelationSchema>;

export const prIssueRelationSchema = z.enum(['closes', 'relates']);
export type PrIssueRelation = z.infer<typeof prIssueRelationSchema>;

export const authorKindSchema = z.enum(['person', 'agent', 'system']);
export type AuthorKind = z.infer<typeof authorKindSchema>;

export const scopeModeSchema = z.enum(['self', 'children', 'subtree']);
export type ScopeMode = z.infer<typeof scopeModeSchema>;

export const groupBySchema = z.enum(['none', 'scope', 'state']);
export type GroupBy = z.infer<typeof groupBySchema>;

export const issueActionSchema = z.enum(['list', 'get', 'create', 'update', 'comment', 'close', 'reopen']);
export type IssueAction = z.infer<typeof issueActionSchema>;

export const prActionSchema = z.enum(['list', 'get', 'open', 'update', 'comment', 'review', 'merge', 'close']);
export type PrAction = z.infer<typeof prActionSchema>;

export const pmActorRoleKindSchema = z.enum([
  'alice',
  'pm',
  'bob',
  'specialist',
  'interactive',
  'worker',
  'cr',
]);
export type PmActorRoleKind = z.infer<typeof pmActorRoleKindSchema>;

/** Server-injected caller identity (never accepted from tool input). */
export interface PmActor {
  roleKind: PmActorRoleKind;
  actorKind: AuthorKind;
  actorId: string;
  roleId?: string;
  sessionId?: string;
  cwd?: string;
  authorizedScopeRoots?: string[];
  jobId?: string;
  attemptId?: string;
  /** Upstream dispatching PM session ID when acting as an A2A worker. */
  todoOwnerSessionId?: string;
  /** Async Todo IDs bound to this worker's job/attempt. */
  boundTodoIds?: string[];
}

export function assertNoForbiddenIdentityKeys(input: unknown): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  for (const key of FORBIDDEN_IDENTITY_KEYS) {
    if (key in record && record[key] !== undefined) {
      throw new PmError(
        'PM_ROLE_FORBIDDEN',
        `Caller must not supply identity field "${key}"; identity is server-injected.`,
        { forbiddenKey: key },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Canonical digests
// ---------------------------------------------------------------------------

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) sorted[key] = canonicalizeValue(v);
  }
  return sorted;
}

export function computeRequestDigest(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalizeValue(value)));
}

// ---------------------------------------------------------------------------
// Generalized PR payloads & deliveryDigest (§6.3)
// ---------------------------------------------------------------------------

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, 'sha256 must be 64 lowercase hex characters');

export const prCodePayloadInnerSchema = z.object({
  branch: z.string().min(1).max(256),
  baseBranch: z.string().min(1).max(256),
  commitSha: z.string().min(1).max(64).nullable().optional(),
  worktreePath: z.string().min(1).max(4096).nullable().optional(),
  diffStat: z.string().max(1000).nullable().optional(),
}).strict();
export type PrCodePayload = z.infer<typeof prCodePayloadInnerSchema>;

export const prArtifactFileSchema = z.object({
  path: z.string().min(1).max(1024),
  sha256: sha256Schema,
  sizeBytes: z.number().int().min(0),
  mediaType: z.string().min(1).max(256).optional(),
}).strict();
export type PrArtifactFile = z.infer<typeof prArtifactFileSchema>;

export const prArtifactsPayloadInnerSchema = z.object({
  files: z.array(prArtifactFileSchema).min(1).max(200),
}).strict();
export type PrArtifactsPayload = z.infer<typeof prArtifactsPayloadInnerSchema>;

export const prReportPayloadInnerSchema = z.object({
  reportPaths: z.array(z.string().min(1).max(1024)).max(50).optional(),
}).strict();
export type PrReportPayload = z.infer<typeof prReportPayloadInnerSchema>;

export const prPayloadByKindSchemas = {
  code: z.object({ code: prCodePayloadInnerSchema }).strict(),
  artifacts: z.object({ artifacts: prArtifactsPayloadInnerSchema }).strict(),
  report: z.object({ report: prReportPayloadInnerSchema }).strict(),
} as const;

export type PrPayload =
  | { code: PrCodePayload }
  | { artifacts: PrArtifactsPayload }
  | { report: PrReportPayload };

export function validatePrPayload(kind: PrKind, payload: unknown): PrPayload {
  if (kind === 'report' && payload === undefined) {
    return { report: {} };
  }
  const schema = prPayloadByKindSchemas[kind];
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new PmError(
      'PM_INVALID_STATE',
      `Invalid payload for PR kind "${kind}": ${parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
      { kind, issues: parsed.error.issues },
    );
  }
  return parsed.data as PrPayload;
}

/**
 * Canonical artifact delivery digest (§6.3):
 * 1. Map each file to `<path>:<sha256>:<sizeBytes>`.
 * 2. Sort ascending by UTF-8 code point order (equivalent to UTF-8 byte order).
 * 3. Construct compact JSON `{"revision":<int>,"artifacts":[...]}` with no whitespace.
 * 4. Compute SHA-256 lowercase 64-char hex.
 */
export function computeArtifactDeliveryDigest(revision: number, files: readonly PrArtifactFile[]): string {
  const entries = files
    .map(file => `${file.path}:${file.sha256}:${file.sizeBytes}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const canonical = JSON.stringify({ revision, artifacts: entries });
  return sha256Hex(canonical);
}

// ---------------------------------------------------------------------------
// State machine transitions (§6.1, §6.2)
// ---------------------------------------------------------------------------

export function assertCanTransitionIssue(current: IssueState, action: 'close' | 'reopen'): IssueState {
  if (action === 'close') {
    if (current !== 'open') {
      throw new PmError('PM_INVALID_STATE', `Cannot close issue in state "${current}".`, { current, action });
    }
    return 'closed';
  }
  if (current !== 'closed') {
    throw new PmError('PM_INVALID_STATE', `Cannot reopen issue in state "${current}".`, { current, action });
  }
  return 'open';
}

export function nextPrStateOnUpdate(current: PrState, draft?: boolean): PrState {
  if (current === 'merged' || current === 'closed') {
    throw new PmError('PM_INVALID_STATE', `Cannot update PR in terminal state "${current}".`, { current, action: 'update' });
  }
  if (current === 'draft') {
    return draft === false ? 'open' : 'draft';
  }
  // open / changes_requested / approved all move back to open on new revision
  // so stale approvals cannot survive content/artifact drift.
  return 'open';
}

export function nextPrStateOnReview(current: PrState, verdict: PrVerdict): PrState {
  if (verdict === 'comment') {
    return current;
  }
  if (verdict === 'request_changes') {
    if (current !== 'open' && current !== 'approved') {
      throw new PmError(
        'PM_INVALID_STATE',
        `Cannot request changes on PR in state "${current}".`,
        { current, verdict },
      );
    }
    return 'changes_requested';
  }
  // verdict === 'approve'
  if (current !== 'open' && current !== 'changes_requested') {
    throw new PmError(
      'PM_INVALID_STATE',
      `Cannot approve PR in state "${current}".`,
      { current, verdict },
    );
  }
  return 'approved';
}

export function assertCanMergeOrClosePr(current: PrState, action: 'merge' | 'close'): PrState {
  if (current === 'merged' || current === 'closed') {
    throw new PmError(
      'PM_INVALID_STATE',
      `Cannot ${action} PR in terminal state "${current}".`,
      { current, action },
    );
  }
  return action === 'merge' ? 'merged' : 'closed';
}

// ---------------------------------------------------------------------------
// Scope RPC input schemas (§3.4)
// ---------------------------------------------------------------------------

const pathString = z.string().min(1).max(4096);
const labelString = z.string().min(1).max(120);
const roleIdString = z.string().min(1).max(128);
const sessionIdString = z.string().min(1).max(512);

export const scopeRegisterInputSchema = z.object({
  scopeRoot: pathString,
  parentScopeRoot: pathString.optional(),
  label: labelString.optional(),
  roleId: roleIdString.optional(),
  originSessionId: sessionIdString.optional(),
  linkedChildScopes: z.array(pathString).max(MAX_LINKED_CHILD_SCOPES).optional(),
}).strict();
export type ScopeRegisterInput = z.infer<typeof scopeRegisterInputSchema>;

export const scopeUpdateInputSchema = z.object({
  scopeRoot: pathString,
  parentScopeRoot: pathString.nullable().optional(),
  label: labelString.optional(),
  roleId: roleIdString.nullable().optional(),
  originSessionId: sessionIdString.optional(),
  linkedChildScopes: z.array(pathString).max(MAX_LINKED_CHILD_SCOPES).optional(),
}).strict();
export type ScopeUpdateInput = z.infer<typeof scopeUpdateInputSchema>;

export const scopeArchiveInputSchema = z.object({
  scopeRoot: pathString,
  reason: z.string().max(500).optional(),
  originSessionId: sessionIdString.optional(),
}).strict();
export type ScopeArchiveInput = z.infer<typeof scopeArchiveInputSchema>;

export const scopeListInputSchema = z.object({
  rootScope: pathString.optional(),
  includeArchived: z.boolean().default(false),
  originSessionId: sessionIdString.optional(),
}).strict();
export type ScopeListInput = z.infer<typeof scopeListInputSchema>;

// ---------------------------------------------------------------------------
// Tool input schemas (§7.2, §7.3)
// ---------------------------------------------------------------------------

export const issueLinkInputSchema = z.object({
  toId: z.string().min(1).max(128),
  relation: issueLinkRelationSchema,
}).strict();

const labelListSchema = z.array(z.string().min(1).max(64)).max(20);
const refsListSchema = z.array(z.string().min(1).max(128)).max(20);

export const issueInputSchema = z.object({
  action: issueActionSchema,
  cwd: pathString.optional(),
  issueId: z.string().min(1).max(128).optional(),
  scopeMode: scopeModeSchema.default('self'),
  maxDepth: z.number().int().min(1).max(HARD_MAX_DEPTH).default(DEFAULT_MAX_DEPTH),
  includeArchived: z.boolean().default(false),
  groupBy: groupBySchema.default('none'),
  state: z.enum(['open', 'closed', 'all']).default('open'),
  kind: issueKindSchema.optional(),
  limit: z.number().int().min(1).max(MAX_PM_LIST_LIMIT).default(DEFAULT_PM_LIST_LIMIT),
  offset: z.number().int().min(0).default(0),
  title: z.string().min(1).max(200).optional(),
  // Enforced with dedicated PM_SUMMARY_TOO_LARGE / PM_BODY_TOO_LARGE before Zod parses.
  summary: z.string().min(1).optional(),
  body: z.string().optional(),
  labels: labelListSchema.optional(),
  acceptanceCriteria: z.array(z.string().min(1).max(500)).max(50).optional(),
  parentIssueId: z.string().min(1).max(128).nullable().optional(),
  links: z.array(issueLinkInputSchema).max(32).optional(),
  refs: refsListSchema.optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
}).strict();
export type IssueInput = z.infer<typeof issueInputSchema>;

export const prInputSchema = z.object({
  action: prActionSchema,
  cwd: pathString.optional(),
  prId: z.string().min(1).max(128).optional(),
  scopeMode: scopeModeSchema.default('self'),
  maxDepth: z.number().int().min(1).max(HARD_MAX_DEPTH).default(DEFAULT_MAX_DEPTH),
  includeArchived: z.boolean().default(false),
  state: z.enum(['draft', 'open', 'changes_requested', 'approved', 'merged', 'closed', 'all']).default('open'),
  kind: prKindSchema.optional(),
  todoId: z.string().min(1).max(512).optional(),
  draft: z.boolean().default(false),
  title: z.string().min(1).max(200).optional(),
  summary: z.string().min(1).optional(),
  body: z.string().optional(),
  labels: labelListSchema.optional(),
  keyChanges: z.array(z.string().min(1).max(400)).max(30).optional(),
  verification: z.array(z.string().min(1).max(400)).max(30).optional(),
  openQuestions: z.array(z.string().min(1).max(400)).max(20).optional(),
  closesIssues: z.array(z.string().min(1).max(128)).max(20).optional(),
  relatesIssues: z.array(z.string().min(1).max(128)).max(20).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  verdict: prVerdictSchema.optional(),
  expectedRevision: z.number().int().min(1).optional(),
  expectedDeliveryDigest: sha256Schema.optional(),
  autoCloseIssues: z.boolean().default(false),
  linkIssue: z.boolean().default(true),
  refs: refsListSchema.optional(),
  limit: z.number().int().min(1).max(MAX_PM_LIST_LIMIT).default(DEFAULT_PM_LIST_LIMIT),
  offset: z.number().int().min(0).default(0),
  idempotencyKey: z.string().min(1).max(128).optional(),
}).strict();
export type PrInput = z.infer<typeof prInputSchema>;

// ---------------------------------------------------------------------------
// Frontmatter schemas (§4.2)
// ---------------------------------------------------------------------------

export const externalRefSchema = z.record(z.string(), z.unknown()).nullable().optional();

export const issueFrontmatterLinkSchema = z.object({
  toId: z.string().min(1),
  relation: linkRelationSchema,
}).strict();

export const issueFrontmatterSchema = z.object({
  schemaVersion: z.number().int().min(1),
  type: z.literal('issue'),
  id: z.string().min(1),
  scopeRoot: z.string().min(1),
  number: z.number().int().min(1),
  title: z.string().min(1),
  kind: issueKindSchema,
  state: issueStateSchema,
  labels: z.array(z.string()).default([]),
  parentIssueId: z.string().nullable().default(null),
  links: z.array(issueFrontmatterLinkSchema).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  authorKind: authorKindSchema,
  authorId: z.string().min(1),
  externalRef: z.record(z.string(), z.unknown()).nullable().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  closedAt: z.string().nullable().default(null),
  closedByPrId: z.string().nullable().default(null),
}).strict();
export type IssueFrontmatter = z.infer<typeof issueFrontmatterSchema>;

export const prFrontmatterLinkedIssueSchema = z.object({
  issueId: z.string().min(1),
  relation: prIssueRelationSchema,
}).strict();

export const prFrontmatterSchema = z.object({
  schemaVersion: z.number().int().min(1),
  type: z.literal('pr'),
  id: z.string().min(1),
  scopeRoot: z.string().min(1),
  number: z.number().int().min(1),
  revision: z.number().int().min(1),
  title: z.string().min(1),
  kind: prKindSchema,
  state: prStateSchema,
  labels: z.array(z.string()).default([]),
  todoId: z.string().nullable().default(null),
  originSessionId: z.string().nullable().default(null),
  jobId: z.string().nullable().default(null),
  attemptId: z.string().nullable().default(null),
  linkedIssues: z.array(prFrontmatterLinkedIssueSchema).default([]),
  payload: z.record(z.string(), z.unknown()).default({}),
  deliveryDigest: z.string().nullable().default(null),
  summary: z.string().min(1),
  keyChanges: z.array(z.string()).default([]),
  verification: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
  authorKind: authorKindSchema,
  authorId: z.string().min(1),
  externalRef: z.record(z.string(), z.unknown()).nullable().default(null),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  mergedAt: z.string().nullable().default(null),
  mergedBy: z.string().nullable().default(null),
}).strict();
export type PrFrontmatter = z.infer<typeof prFrontmatterSchema>;

export const commentFrontmatterSchema = z.object({
  schemaVersion: z.number().int().min(1),
  type: z.literal('comment'),
  id: z.string().min(1),
  targetType: z.enum(['issue', 'pr']),
  targetId: z.string().min(1),
  scopeRoot: z.string().min(1),
  seq: z.number().int().min(1),
  authorKind: authorKindSchema,
  authorId: z.string().min(1),
  verdict: prVerdictSchema.nullable().default(null),
  summary: z.string().min(1),
  refs: z.array(z.string()).default([]),
  sourcePrId: z.string().nullable().default(null),
  createdAt: z.string().min(1),
}).strict();
export type CommentFrontmatter = z.infer<typeof commentFrontmatterSchema>;

// ---------------------------------------------------------------------------
// Persisted domain records
// ---------------------------------------------------------------------------

export interface ScopeRecord {
  scopeRoot: string;
  parentScopeRoot: string | null;
  label: string;
  roleId: string | null;
  status: ScopeStatus;
  linkedChildScopes: string[];
  archiveReason: string | null;
  nextIssueNumber: number;
  nextPrNumber: number;
  lastIndexedAt: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  depth?: number;
}

export interface IssueRecord {
  issueId: string;
  scopeRoot: string;
  number: number;
  shortRef?: string;
  scopeDepth?: number;
  scopeLabel?: string;
  title: string;
  kind: IssueKind;
  state: IssueState;
  labels: string[];
  parentIssueId: string | null;
  acceptanceCriteria: string[];
  authorKind: AuthorKind;
  authorId: string;
  externalRef: Record<string, unknown> | null;
  filePath: string;
  fileMtimeMs: number;
  contentSha256: string;
  commentCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedByPrId: string | null;
}

export interface PrRecord {
  prId: string;
  scopeRoot: string;
  number: number;
  revision: number;
  shortRef?: string;
  scopeDepth?: number;
  scopeLabel?: string;
  title: string;
  kind: PrKind;
  state: PrState;
  labels: string[];
  todoId: string | null;
  originSessionId: string | null;
  jobId: string | null;
  attemptId: string | null;
  deliveryDigest: string | null;
  payload: Record<string, unknown>;
  summary: string;
  latestVerdict: PrVerdict | null;
  authorKind: AuthorKind;
  authorId: string;
  externalRef: Record<string, unknown> | null;
  filePath: string;
  fileMtimeMs: number;
  contentSha256: string;
  commentCount: number;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  mergedBy: string | null;
}

export interface CommentRecord {
  commentId: string;
  targetType: 'issue' | 'pr';
  targetId: string;
  scopeRoot: string;
  seq: number;
  authorKind: AuthorKind;
  authorId: string;
  verdict: PrVerdict | null;
  summary: string;
  refs: string[];
  sourcePrId: string | null;
  filePath: string;
  fileMtimeMs: number;
  contentSha256: string;
  createdAt: string;
}

export interface TodoPrSummary {
  prId: string;
  scopeRoot: string;
  number: number;
  shortRef: string;
  revision: number;
  title: string;
  kind: PrKind;
  state: PrState;
  latestVerdict: PrVerdict | null;
  deliveryDigest: string | null;
  summary: string;
  updatedAt: string;
}

export interface IssueGroup {
  scopeRoot?: string;
  label?: string;
  depth?: number;
  state?: IssueState;
  items: IssueRecord[];
}

export interface IssueListResult {
  viewerScope: string;
  scopeMode: ScopeMode;
  items?: IssueRecord[];
  groups?: IssueGroup[];
  total: number;
}

export interface PrListResult {
  viewerScope: string;
  scopeMode: ScopeMode;
  items: PrRecord[];
  total: number;
}
