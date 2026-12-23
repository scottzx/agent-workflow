/**
 * Real top-level `returns` JSON Schemas for the gateway's cross-repository RPCs.
 *
 * Three rules hold for every schema here, agreed with `@1agents/dreammate-network` and `dsh-superagent`:
 *
 * 1. **The schema describes the value `POST /invoke` returns itself.** There is no outer `{ result }`
 *    RPC envelope. `execution_get` really does return a *domain* property named `result` (next to
 *    `attempts` and `delegationMirror`); it is described as a top-level property, never as a wrapper.
 * 2. **Only the Draft 2020-12 subset both consumers implement is used**: `type` (including arrays such
 *    as `["string", "null"]`), `properties`, `required`, `enum`, `items` and `additionalProperties`.
 *    No `$ref` / `#/$defs`: dsh-superagent's light validator does not expand references.
 * 3. **Top-level domain objects stay open** (`additionalProperties: true`). The ledger, ticket and
 *    session-delivery records grow by release; a closed schema would make a real response fail the
 *    consumer's `validateReturns` over a field the consumer merely did not know yet.
 *
 * `delegationMirror` follows the L0 `DelegationMirror` vocabulary (`delegation.schema.json`), whose
 * 14 keys are `snake_case` by protocol and whose camelCase neighbours (`jobId`, `executionStatus`,
 * `reviewStatus` …) are gateway-local and described exactly as they are emitted.
 */
import {
  EXECUTION_STATUSES,
  LIFECYCLE_MODES,
  REVIEW_STATUSES,
  SESSION_DELIVERY_MODES,
} from '@1agents/dreammate-network';

/** A JSON Schema fragment of the Draft 2020-12 subset described above. */
export type JsonSchema = Record<string, unknown>;

const str: JsonSchema = { type: 'string' };
const num: JsonSchema = { type: 'number' };
const bool: JsonSchema = { type: 'boolean' };
/** A fact L0 renders as `null` rather than omitting the key. */
const nullableStr: JsonSchema = { type: ['string', 'null'] };
const array = (items: JsonSchema): JsonSchema => ({ type: 'array', items });
// Nested objects omit additionalProperties: JSON Schema's default is already true. Writing it on every
// nested node added tens of KiB to the published manifest without changing validation. Top-level domain
// objects are made explicitly open by openTopLevel below (protocol rule 3).
const object = (properties: Record<string, JsonSchema>, required?: readonly string[]): JsonSchema => ({
  type: 'object',
  properties,
  ...(required?.length ? { required: [...required] } : {}),
});
const openTopLevel = (schema: JsonSchema): JsonSchema => ({ ...schema, additionalProperties: true });

/**
 * A fact the gateway copies through without interpreting it (a structured result reference, a
 * stored execution input, a ledger event payload). Clients must tolerate any JSON value there.
 */
const opaque: JsonSchema = {};

const executionStatus: JsonSchema = {
  type: 'string',
  enum: ['not_started', 'submitted', 'working', 'input_required', 'auth_required', 'completed', 'failed', 'canceled', 'rejected', 'unknown'],
};
const submissionStatus: JsonSchema = { type: 'string', enum: ['prepared', 'dispatching', 'accepted', 'known_not_submitted', 'submission_unknown'] };
const reviewStatus: JsonSchema = { type: 'string', enum: [...REVIEW_STATUSES] };
const sessionDeliveryStatus: JsonSchema = { type: 'string', enum: ['pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected'] };
const sessionDeliveryMode: JsonSchema = { type: 'string', enum: [...SESSION_DELIVERY_MODES] };
const ticketStatus: JsonSchema = { type: 'string', enum: ['drafting', 'in_revision', 'ready_for_review', 'in_review', 'closed', 'stopped'] };
const ticketActor: JsonSchema = { type: 'string', enum: ['executor', 'qa', 'host', 'person', 'coach'] };

/** Who acted: `person`, `coach` (naming its harness session) or an application holding the credential. */
const ledgerActor = object({
  kind: { type: 'string', enum: ['person', 'coach', 'application'] },
  id: str,
  agent: str,
  sessionId: str,
  via: { type: 'string', enum: ['page', 'relay'] },
}, ['kind']);

const backendRunRef = object({
  provider: str, remote: str, taskId: str, contextId: str, sessionId: str, flowRunId: str,
});

const targetSnapshot = object({
  targetId: str, configVersion: num, targetConfigVersion: num, connectionId: str, connectionVersion: num,
  provider: str, roleId: str,
}, ['targetId']);

const ledgerResult = object({
  attemptId: str, resultSummary: str, resultDigest: str, resultRevision: str,
  artifactLinks: array(opaque), resultArtifacts: array(opaque), resultAvailable: bool, observedAt: str,
}, ['attemptId', 'artifactLinks', 'resultAvailable', 'observedAt']);

const routingRecord = object({
  selected: object({ provider: str, model: str, deliveryMode: str, readOnly: bool, family: str }, ['provider', 'model']),
  fallbacks: array(object({ from: str, to: str, trigger: str, elapsedMs: num }, ['from', 'to', 'trigger', 'elapsedMs'])),
  elapsedMs: num,
}, ['selected', 'fallbacks', 'elapsedMs']);

const safeError = object({ category: str, message: str, retryable: bool, outcomeUnknown: bool,
  providerCode: str, code: str, detailCode: str, origin: str }, ['message']);

/**
 * Normal ledger failures carry a structured `SafeErrorSummary` object, while `execution_submit` and
 * `execution_continue` dispatch-catch responses overlay a diagnostic string (`gateway.ts` catch path).
 */
const ledgerError: JsonSchema = { anyOf: [safeError, str] };

const businessAcceptance = object({
  attemptId: str, resultRevision: str, resultDigest: str, reviewStatus, note: str, recordedAt: str, decidedBy: ledgerActor,
}, ['attemptId', 'resultRevision', 'resultDigest', 'reviewStatus', 'recordedAt']);

/**
 * The L0 `DelegationMirror` (`delegation.schema.json`) as emitted by this gateway: all 14 L0
 * `snake_case` keys are always present (absent values rendered as explicit `null`), and
 * `pending_proposal_count` is always a non-negative integer (a strict subset of L0's schema).
 */
const delegationMirror = object({
  job_id: str,
  attempt_id: nullableStr,
  a2a_task_id: nullableStr,
  session_id: nullableStr,
  target_id: nullableStr,
  role_id: nullableStr,
  lifecycle_mode: { type: ['string', 'null'], enum: [...LIFECYCLE_MODES, null] },
  status: { type: ['string', 'null'], enum: [...EXECUTION_STATUSES, null] },
  result_revision: nullableStr,
  result_digest: nullableStr,
  review_status: { type: ['string', 'null'], enum: [...REVIEW_STATUSES, null] },
  pending_approval_id: nullableStr,
  pending_proposal_count: { type: 'integer', minimum: 0 },
  updated_at: str,
}, ['job_id', 'attempt_id', 'a2a_task_id', 'session_id', 'target_id', 'role_id', 'lifecycle_mode', 'status',
  'result_revision', 'result_digest', 'review_status', 'pending_approval_id', 'pending_proposal_count', 'updated_at']);

const ledgerAttempt = object({
  attemptId: str, jobId: str, operation: str, clientRequestId: str, requestDigest: str, targetId: str,
  targetConfigVersion: num, connectionId: str, connectionVersion: num, provider: str,
  targetSnapshot, input: opaque, previousAttemptId: str, backendRunRef, submissionStatus, executionStatus,
  providerState: str, phase: str, cancellationRequestedAt: str, checkedAt: str, stale: bool, createdAt: nullableStr,
  updatedAt: str, diagnostic: str, result: ledgerResult, resultHistory: array(ledgerResult), routing: routingRecord,
  error: safeError, unwatched: object({ at: str, reason: str }, ['at', 'reason']), initiatedBy: ledgerActor,
}, ['attemptId', 'jobId', 'operation', 'requestDigest', 'targetId', 'targetSnapshot', 'submissionStatus', 'executionStatus', 'stale']);

const ledgerJob = object({
  sourceId: str, jobId: str, title: str, originSessionId: str, accessScopeRef: str,
  originKind: { type: 'string', enum: ['session', 'legacy'] }, originRef: str, targetId: str, roleId: str,
  currentAttemptId: str, executionStatus, inFlightAttemptIds: array(str), unresolvedAttemptIds: array(str),
  parentJobRef: object({ sourceId: str, jobId: str }, ['sourceId', 'jobId']), parentAttemptId: str, purpose: str,
  resultRevision: str, replacesJobRef: object({ sourceId: str, jobId: str }, ['sourceId', 'jobId']), caseId: str,
  jobVersion: num, createdAt: nullableStr, updatedAt: str, provenance: { type: 'string', enum: ['native', 'legacy'] },
  migratedAt: str, initiatedBy: ledgerActor,
}, ['sourceId', 'jobId', 'originSessionId', 'accessScopeRef', 'originKind', 'originRef', 'targetId', 'currentAttemptId',
  'executionStatus', 'inFlightAttemptIds', 'unresolvedAttemptIds', 'jobVersion', 'updatedAt', 'provenance']);

/** `ledger.list()` rows: a job plus its rounds, children and acceptance history. */
const ledgerJobView = object({
  ...ledgerJob.properties as Record<string, JsonSchema>,
  attempts: array(ledgerAttempt), children: array(ledgerJob), result: ledgerResult, resultHistory: array(ledgerResult),
  error: ledgerError, businessAcceptance, acceptanceHistory: array(businessAcceptance),
}, ['sourceId', 'jobId', 'originSessionId', 'targetId', 'currentAttemptId', 'executionStatus', 'attempts', 'children',
  'resultHistory', 'acceptanceHistory']);

/**
 * `ledgerView()`: the job view flattened onto its current round, which is what `execution_get`,
 * `execution_submit`, `execution_continue`, `execution_cancel`, `execution_rewatch` and
 * `execution_unwatch` return.
 */
const ledgerView = object({
  ...ledgerJobView.properties as Record<string, JsonSchema>,
  attemptId: str, submissionStatus, backendRunRef, phase: str, stale: bool, routing: routingRecord,
  resultSummary: str, artifactLinks: array(opaque), resultDigest: str, resultRevision: str,
  pendingProcessRequestCount: { type: 'integer', minimum: 0 },
  pendingApprovalId: nullableStr,
  pendingProcessRequest: object({
    requestId: str, jobId: str, attemptId: str, sessionId: str,
    kind: { type: 'string', enum: ['question', 'plan', 'permission'] },
    toolTitle: str, toolDetail: str,
    status: { type: 'string', enum: ['pending', 'answered', 'cancelled', 'expired'] },
    createdAt: str, deadlineAt: str, updatedAt: str, canAnswer: bool,
  }, ['requestId', 'jobId', 'attemptId', 'sessionId', 'kind', 'status', 'createdAt', 'deadlineAt', 'updatedAt', 'canAnswer']),
  delegationMirror, remote: str, taskId: str, contextId: str, sessionId: nullableStr, resultMetadata: opaque,
  deliveryProgress: object({}), artifactSpaceRefusal: object({ at: str, path: str, reason: str }, ['path', 'reason']),
  reportProgress: object({}), cancellation: object({ status: str, targets: array(opaque) }, ['status']),
}, ['sourceId', 'jobId', 'originSessionId', 'targetId', 'currentAttemptId', 'executionStatus', 'attempts', 'children',
  'resultHistory', 'acceptanceHistory', 'attemptId', 'submissionStatus', 'stale', 'artifactLinks']);

const ledgerEvent = object({
  eventId: str, sourceId: str, sequence: num, jobId: str, attemptId: str, jobVersion: num, type: str, observedAt: str, data: opaque,
}, ['eventId', 'sourceId', 'sequence', 'jobId', 'jobVersion', 'type', 'observedAt']);

const processQuestion = object({
  id: str, question: str, header: str, options: array(object({ label: str, description: str }, ['label'])), multiSelect: bool,
}, ['id', 'question']);

const processRequest = object({
  requestId: str, jobId: str, attemptId: str, sessionId: str,
  kind: { type: 'string', enum: ['question', 'plan', 'permission'] },
  questions: array(processQuestion), planContent: str, toolTitle: str, toolDetail: str,
  status: { type: 'string', enum: ['pending', 'answered', 'cancelled', 'expired'] },
  createdAt: str, deadlineAt: str, updatedAt: str,
  answer: object({
    clientRequestId: str, outcome: { type: 'string', enum: ['accepted', 'cancelled', 'approved', 'rejected', 'abandoned'] },
    answers: object({}), note: str, decidedBy: object({ kind: { type: 'string', enum: ['person', 'coach'] }, agent: str, sessionId: str }, ['kind']),
    stopTask: bool, at: str,
  }, ['clientRequestId', 'outcome', 'at']),
}, ['requestId', 'jobId', 'attemptId', 'sessionId', 'kind', 'status', 'createdAt', 'deadlineAt', 'updatedAt']);

/** `execution_process_requests` / `execution_process_answer`: a stored request plus whether it may still be answered. */
const workbenchProcessRequest = object({ ...processRequest.properties as Record<string, JsonSchema>, canAnswer: bool },
  ['requestId', 'jobId', 'attemptId', 'sessionId', 'kind', 'status', 'createdAt', 'deadlineAt', 'updatedAt', 'canAnswer']);

const executionNotice = object({
  noticeId: str, messageId: str, originSessionId: str, jobId: str, attemptId: str, executionStatus: str,
  resultSummary: str, artifactLinks: array(opaque), createdAt: str, processedAt: str,
}, ['noticeId', 'messageId', 'originSessionId', 'jobId', 'attemptId', 'executionStatus', 'resultSummary', 'artifactLinks', 'createdAt']);

const ticketLog = object({ round: num, by: ticketActor, action: str, note: str }, ['round', 'by', 'action']);

const ticketItem = object({
  id: str, source: { type: 'string', enum: ['qa', 'program'] }, raisedInRound: num,
  severity: { type: 'string', enum: ['must', 'should'] }, where: str, problem: str, suggestion: str, checkId: str,
  evidence: array(opaque),
  state: { type: 'string', enum: ['open', 'done', 'disputed', 'verified', 'reopened', 'withdrawn'] },
  log: array(ticketLog),
  crossCheck: object({
    kind: { type: 'string', enum: ['self_vs_program', 'self_vs_qa'] }, checkId: str,
    claimedState: { type: 'string', enum: ['pending', 'pass', 'na'] }, claimedNote: str,
    actualVerdict: { type: 'string', enum: ['fail', 'disagree'] }, actualNote: str,
  }, ['kind', 'checkId', 'claimedState', 'actualVerdict']),
}, ['id', 'source', 'raisedInRound', 'severity', 'where', 'problem', 'state', 'log']);

const ticketProposal = object({
  id: str,
  // `check`/`role`/`qa`/`locked` plus the two-key governance kinds L0 keeps adding (`eval_change` …).
  kind: str,
  text: str, evidence: str, raisedInRound: num,
  state: { type: 'string', enum: ['open', 'accepted', 'rejected', 'done'] }, note: str,
  by: object({ kind: { type: 'string', enum: ['person', 'coach'] }, agent: str, sessionId: str, via: { type: 'string', enum: ['page', 'relay'] } }, ['kind']),
}, ['id', 'kind', 'text', 'raisedInRound', 'state']);

const ticketSelfCheck = object({
  id: str, kind: { type: 'string', enum: ['self', 'self_and_qa', 'program'] },
  severity: { type: 'string', enum: ['must', 'should'] }, rule: str, evidenceHint: str, recheckOnRevision: bool,
  state: { type: 'string', enum: ['pending', 'pass', 'na'] }, checkedInRound: num, note: str, log: array(ticketLog),
}, ['id', 'kind', 'severity', 'rule', 'recheckOnRevision', 'state', 'log']);

/** The executor's task ticket. Every `ticket_*` method returns this record itself. */
const ticket = object({
  schemaVersion: num, roleId: str, caseId: str, outline: str, artifacts: array(str), selfChecks: array(ticketSelfCheck),
  status: ticketStatus, round: num, stopReason: str,
  stoppedFrom: { type: 'string', enum: ['drafting', 'in_revision', 'ready_for_review', 'in_review'] },
  exportPath: str, items: array(ticketItem), proposals: array(ticketProposal),
  history: array(object({ round: num, by: ticketActor, action: str, verdict: str, scores: object({}), summary: str, note: str },
    ['round', 'by', 'action'])),
}, ['schemaVersion', 'roleId', 'caseId', 'status', 'round', 'items', 'proposals', 'history']);

const ticketSubmissionRecord = object({
  revision: num, submissionId: str, requestDigest: str, clientRequestId: str, guidanceMessageId: str,
  source: { type: 'string', enum: ['worker'] },
  userGuidanceProvenance: { type: 'string', enum: ['session_asserted'] },
  attemptId: str, sessionId: str, stepId: str, ticketRound: num, ticketStatus: ticketStatus, submittedAt: str,
  pendingItemIds: array(str), unsettledMustIds: array(str),
}, ['revision', 'submissionId', 'requestDigest', 'source', 'userGuidanceProvenance', 'attemptId', 'ticketRound', 'ticketStatus', 'submittedAt', 'pendingItemIds', 'unsettledMustIds']);

const ticketSubmissionProjection = object({
  originSessionId: str, jobId: str, latest: ticketSubmissionRecord, history: array(ticketSubmissionRecord),
  reviewerSessionId: str, reviewerHost: str,
  userGuidanceProvenance: { type: 'string', enum: ['session_asserted'] },
}, ['originSessionId', 'jobId', 'history', 'userGuidanceProvenance']);

const sessionBinding = object({ originSessionId: str, host: str, sessionId: str, createdAt: str },
  ['originSessionId', 'host', 'sessionId', 'createdAt']);

const sessionDeliveryReceipt = object({
  originSessionId: str, host: str, sessionId: str, createdAt: str, messageId: str, fromSessionId: str, mode: sessionDeliveryMode,
  notice: object({ form: { type: 'string', enum: ['notice', 'relay'] }, summary: str }, ['form']),
  correlation: object({ ticket_id: str, team_id: str, job_id: str, a2a_task_id: str, pending_approval_id: str }),
  status: sessionDeliveryStatus, attempts: num, updatedAt: str, nextAttemptAt: str, hostReceiptId: str, error: str,
  processedAt: str, resolutionNote: str,
}, ['originSessionId', 'host', 'sessionId', 'createdAt', 'messageId', 'status', 'attempts', 'updatedAt']);

const targetDeliveryReceipt = object({
  targetKey: str, host: str, sessionId: str, messageId: str, fromSessionId: str, mode: sessionDeliveryMode,
  notice: object({ form: { type: 'string', enum: ['notice', 'relay'] }, summary: str }, ['form']),
  correlation: object({ ticket_id: str, team_id: str, job_id: str, a2a_task_id: str, pending_approval_id: str }),
  status: sessionDeliveryStatus, attempts: num, createdAt: str, updatedAt: str, nextAttemptAt: str, hostReceiptId: str,
  error: str, processedAt: str, resolutionNote: str,
}, ['targetKey', 'host', 'sessionId', 'messageId', 'status', 'attempts', 'createdAt', 'updatedAt']);

const sessionMessageReceipt = object({ messageId: str, host: str, sessionId: str, status: sessionDeliveryStatus },
  ['messageId', 'host', 'sessionId', 'status']);
const sessionMessageThread = object({
  messageId: str, lastMessageId: str, threadId: str, direction: { type: 'string', enum: ['sent', 'received'] },
  fromSessionId: str, fromHost: str, toSessionId: str, toHost: str,
  createdAt: str, updatedAt: str, expectsReply: bool, pending: bool, deliveryStatus: sessionDeliveryStatus,
  replyState: { type: 'string', enum: ['awaiting_reply', 'replied', 'no_reply_expected', 'replied_unexpectedly'] },
  replyCount: num, firstReplyAt: str, lastReplyAt: str, closedAt: str, summary: str, preview: str,
}, ['messageId', 'lastMessageId', 'threadId', 'direction', 'fromSessionId', 'toSessionId', 'toHost', 'createdAt', 'updatedAt', 'expectsReply', 'pending', 'deliveryStatus', 'replyState', 'replyCount']);

const deliveryCounts = object({
  total: num, pending: num, dispatching: num, retrying: num, accepted: num, unknown: num, rejected: num,
}, ['total', 'pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected']);

const targetHealth = object({
  targetId: str, configVersion: num, connectionId: str, connectionVersion: num,
  connectionStatus: { type: 'string', enum: ['unknown', 'reachable', 'unreachable', 'auth_required'] },
  targetStatus: { type: 'string', enum: ['unknown', 'ready', 'misconfigured', 'unavailable'] },
  checkedAt: str, validUntil: str, checkedScope: array(str),
  lastSuccessAt: str, reasonCode: str, failureCount: num, nextCheckAt: str,
  capacity: { type: 'string', enum: ['busy', 'available', 'unknown'] },
}, ['targetId', 'configVersion', 'connectionId', 'connectionVersion', 'connectionStatus', 'targetStatus', 'checkedScope']);

const executionTargetView = object({
  targetId: str,
  kind: { type: 'string', enum: ['agent_host', 'resident_agent', 'workflow'] },
  name: str, description: str, connectionId: str, enabled: bool,
  lifecycle: { type: 'string', enum: [...LIFECYCLE_MODES] },
  domain: str, tags: array(str), metadata: object({}),
  capabilities: object({ query: bool, cancel: bool, continue: bool, reconcile: bool }),
  binding: object({
    remote: str, cwd: str, agentPreset: str, roleId: str, skillRefs: array(str),
    loadRole: bool, allowedDirectories: array(str), allowedPresets: array(str),
    flowId: str, flowVersion: str, driver: str, agentFile: str, provider: str, model: str,
  }),
  configVersion: num, createdAt: str, updatedAt: str,
  connectionVersion: num, providerSupported: bool, health: targetHealth, connectionEnabled: bool,
}, ['targetId', 'kind', 'name', 'connectionId', 'enabled', 'binding', 'configVersion', 'createdAt', 'updatedAt',
  'connectionVersion', 'providerSupported', 'health', 'connectionEnabled']);

const discoveryCandidate = object({
  key: str, projectRoot: str, roleDirectory: str, profilePath: str,
  roleId: str, roleVersion: str,
  skillRefs: array(object({ key: str, name: str }, ['key', 'name'])),
  status: { type: 'string', enum: ['candidate', 'invalid', 'missing', 'stale'] },
  reasonCode: str, lastSeenAt: str,
}, ['key', 'projectRoot', 'roleDirectory', 'profilePath', 'status']);

const discoveryView = object({
  config: object({ mode: { type: 'string', enum: ['manual', 'interval'] }, intervalMs: num }, ['mode']),
  snapshot: object({
    status: { type: 'string', enum: ['idle', 'complete', 'partial', 'error'] },
    scannedAt: str,
    candidates: array(discoveryCandidate),
    diagnostics: array(object({ code: str, path: str }, ['code'])),
  }, ['status', 'candidates', 'diagnostics']),
}, ['config', 'snapshot']);

const exemplarSignalArtifact = object({
  name: str, sourcePath: str, bytes: num, sha256: str, copiedSnapshot: nullableStr,
  origin: { type: 'string', enum: ['job_registered', 'caller'] },
}, ['name', 'sourcePath', 'bytes', 'sha256', 'copiedSnapshot', 'origin']);

/**
 * Compact pointer to the redacted `1session trajectory --view brief` frozen next to an exemplar.
 * Optional on the record: packs captured before Batch 3B simply omit it, and the markdown body is
 * never part of the RPC value — `role-distiller` reads `artifacts/trajectory-brief.md` from disk.
 */
const exemplarTrajectoryBrief = object({
  status: { type: 'string', enum: ['captured', 'unavailable'] },
  schemaVersion: str,
  view: { type: 'string', enum: ['brief', 'full'] },
  redacted: bool,
  redactionCount: num,
  totalTurns: num,
  includedTurns: num,
  droppedNoiseEvents: num,
  truncated: bool,
  markdownFile: str,
  jsonFile: str,
  sha256: str,
  reason: str,
}, ['status']);

/**
 * PR-D1: the compact pointer to the frozen dual-source gate evidence. Optional, because packs captured
 * before PR-D1 have none; the evidence itself is read from `gate-evidence.json` on disk, so only
 * counters and file names travel over the RPC.
 *
 * Published as an explicitly open Draft 2020-12 object for the same reason as `caseGraphProjection`:
 * the pointer grows counters by release, and enumerating them here cost ~1 KiB of `/manifest` in two
 * copies without making the contract any stricter. `status` is the one field a consumer branches on,
 * so it stays a closed enum; everything else is deliberately open.
 */
const exemplarGateEvidence: JsonSchema = {
  type: 'object',
  properties: { status: { type: 'string', enum: ['captured', 'unavailable'] } },
  required: ['status'],
  additionalProperties: true,
};

const exemplarRecord = object({
  schemaVersion: str, exemplarId: str, capturedAt: str,
  lifecycle: { type: 'string', enum: ['frozen_readonly'] },
  businessLine: str, targetRoleId: str,
  source: object({
    kind: { type: 'string', enum: ['job', 'dsh_session'] },
    jobId: str, originSessionId: str, targetId: str, roleId: str, resultRevision: str, resultDigest: str,
    sessionId: str, host: str, cwd: str, provider: str, model: str, agentPreset: str, title: str,
    sessionFileBytes: num, sessionFileSha256: str,
  }, ['kind']),
  observedCost: object({
    turns: num, steps: num, attempts: num, totalTokens: num, cacheReadTokens: num, decodeTokens: num,
    uncachedInputTokens: num, outputTokens: num, llmMs: num, toolMs: num, durationMs: num,
  }),
  annotation: object({ whyWorthDistilling: str, humanRedlines: array(str) }, ['whyWorthDistilling', 'humanRedlines']),
  signalArtifactCount: { type: 'integer', minimum: 0 },
  discardedNoiseCount: { type: 'integer', minimum: 0 },
  signalArtifacts: array(exemplarSignalArtifact),
  discardedNoise: object({ filesCount: { type: 'integer', minimum: 0 }, files: array(str) }, ['filesCount', 'files']),
  trajectoryBrief: exemplarTrajectoryBrief,
  gateEvidence: exemplarGateEvidence,
  exemplarDir: str, manifestPath: str, digest: str, idempotentReplay: bool,
}, ['schemaVersion', 'exemplarId', 'capturedAt', 'lifecycle', 'source', 'observedCost', 'annotation',
  'signalArtifactCount', 'discardedNoiseCount', 'signalArtifacts', 'discardedNoise',
  'exemplarDir', 'manifestPath', 'digest', 'idempotentReplay']);

const exemplarSummary = object({
  exemplarId: str, schemaVersion: str, capturedAt: str,
  lifecycle: { type: 'string', enum: ['frozen_readonly'] },
  businessLine: str, targetRoleId: str,
  sourceKind: { type: 'string', enum: ['job', 'dsh_session'] },
  signalArtifactCount: { type: 'integer', minimum: 0 },
  discardedNoiseCount: { type: 'integer', minimum: 0 },
  digest: str, whyWorthDistilling: str,
}, ['exemplarId', 'schemaVersion', 'capturedAt', 'lifecycle', 'sourceKind',
  'signalArtifactCount', 'discardedNoiseCount', 'digest', 'whyWorthDistilling']);

// Case records evolve with the runtime DAG. Publish compact, explicitly open Draft 2020-12 objects;
// required fields stay explicit, while the large node/proposal vocabulary remains in the runtime values.
const caseGraphProjection: JsonSchema = { type: 'object', additionalProperties: true };
const caseMutationResult: JsonSchema = { type: 'object', additionalProperties: true, required: ['graph'] };
const caseRecordProjection: JsonSchema = { type: 'object', additionalProperties: true };
const caseWorkflowExportResult = object({
  workflow: object({}),
  json: str,
  digest: str,
  lifecycle: { type: 'string', enum: ['trial'] },
  suggestedPath: str,
  summary: object({}),
}, ['workflow', 'json', 'digest', 'lifecycle', 'suggestedPath', 'summary']);

/** Case runtime RPCs are attached directly, like STEP_RETURNS, to keep the core job manifest compact. */
const CASE_METHOD_RETURNS: Record<string, JsonSchema> = {
  case_open: caseRecordProjection,
  case_graph_get: caseGraphProjection,
  case_graph_export_workflow: caseWorkflowExportResult,
  case_node_append: caseMutationResult,
  case_route_propose: caseMutationResult,
  case_route_decide: caseMutationResult,
};
export const CASE_RETURNS: Record<string, JsonSchema> = Object.fromEntries(
  Object.entries(CASE_METHOD_RETURNS).map(([name, schema]) => [name, openTopLevel(schema)]));

/**
 * The `returns` contract of every core cross-repository RPC: 22 execution (14 job/approval + 3
 * target directory + 2 project discovery + 3 exemplar capture/read), 6 session and 13 ticket methods.
 * The gateway attaches these to `REMOTE_AGENT_METHODS` (and `TICKET_METHODS`) so both `GET /manifest`
 * and the DreamMate node registration describe what a call actually returns.
 */
const CORE_METHOD_RETURNS: Record<string, JsonSchema> = {
  // Execution — every ledger read returns the flat ledger view, never an RPC envelope.
  execution_submit: ledgerView,
  execution_continue: ledgerView,
  execution_cancel: ledgerView,
  execution_get: ledgerView,
  execution_rewatch: ledgerView,
  execution_unwatch: ledgerView,
  execution_list: object({ jobs: array(ledgerJobView), total: num, offset: num, limit: num }, ['jobs', 'total', 'offset', 'limit']),
  execution_events: object({ sourceId: str, events: array(ledgerEvent), hasMore: bool, nextSequence: num }, ['sourceId', 'events', 'hasMore']),
  execution_review: businessAcceptance,
  execution_process_requests: object({ requests: array(workbenchProcessRequest) }, ['requests']),
  execution_process_answer: workbenchProcessRequest,
  execution_pending_approvals: object({
    counts: object({ pendingProcessRequests: num, openTicketProposals: num, activeTickets: num },
      ['pendingProcessRequests', 'openTicketProposals', 'activeTickets']),
    processRequests: array(workbenchProcessRequest),
    ticketProposals: array(object({
      jobId: str, originSessionId: str, title: str, roleId: str, caseId: str, ticketStatus, round: num,
      ...ticketProposal.properties as Record<string, JsonSchema>,
    }, ['jobId', 'originSessionId', 'roleId', 'caseId', 'ticketStatus', 'round', 'id', 'kind', 'text', 'raisedInRound', 'state'])),
    openTickets: array(object({
      jobId: str, originSessionId: str, title: str, roleId: str, caseId: str, status: ticketStatus, round: num,
      pendingItemCount: num, openProposalCount: num,
    }, ['jobId', 'originSessionId', 'roleId', 'caseId', 'status', 'round', 'pendingItemCount', 'openProposalCount'])),
  }, ['counts', 'processRequests', 'ticketProposals', 'openTickets']),
  execution_inbox: object({ notices: array(executionNotice) }, ['notices']),
  execution_ack: object({ acknowledged: bool, noticeId: str, processedAt: str }, ['acknowledged', 'noticeId', 'processedAt']),
  execution_target_list: object({ targets: array(executionTargetView) }, ['targets']),
  execution_target_get: executionTargetView,
  execution_target_probe: object({
    ...executionTargetView.properties as Record<string, JsonSchema>,
    performed: bool, probeRequired: bool, checks: array(str), remote: str, unverified: array(str),
  }, [...executionTargetView.required as string[], 'performed', 'probeRequired', 'checks', 'remote']),
  execution_project_scan: discoveryView,
  execution_project_list: discoveryView,
  exemplar_capture: exemplarRecord,
  exemplar_get: exemplarRecord,
  exemplar_list: object({ exemplars: array(exemplarSummary), total: { type: 'integer', minimum: 0 } }, ['exemplars', 'total']),

  // Session delivery — the durable binding and its receipt, no host credential.
  session_bind: sessionBinding,
  session_send: sessionDeliveryReceipt,
  session_message_send: object({
    messageId: str, fromSessionId: str, toHost: str, toSessionId: str, mode: sessionDeliveryMode, status: sessionDeliveryStatus,
    expectsReply: bool, threadId: str,
    queuedOn: { type: 'string', enum: ['owner', 'target'] },
    correlation: object({ ticket_id: str, team_id: str, job_id: str, a2a_task_id: str, pending_approval_id: str }),
    receipt: sessionMessageReceipt,
  }, ['messageId', 'fromSessionId', 'toHost', 'toSessionId', 'mode', 'status', 'expectsReply', 'threadId', 'queuedOn', 'receipt']),
  session_message_reply: object({
    messageId: str, fromSessionId: str, fromHost: str, toHost: str, toSessionId: str, replyToMessageId: str, threadId: str, expectsReply: bool,
    mode: sessionDeliveryMode, status: sessionDeliveryStatus, queuedOn: { type: 'string', enum: ['owner', 'target'] },
    correlation: object({ ticket_id: str, team_id: str, job_id: str, a2a_task_id: str, pending_approval_id: str }),
    receipt: sessionMessageReceipt,
  }, ['messageId', 'fromSessionId', 'fromHost', 'toHost', 'toSessionId', 'replyToMessageId', 'threadId', 'expectsReply', 'mode', 'status', 'queuedOn', 'receipt']),
  session_message_inbox: object({ items: array(sessionMessageThread), total: num, hasMore: bool }, ['items', 'total', 'hasMore']),
  session_delivery_get: sessionDeliveryReceipt,
  session_delivery_resolve: sessionDeliveryReceipt,
  session_binding_get: object({
    originSessionId: str, bound: bool, binding: sessionBinding,
    deliveries: object({ ...deliveryCounts.properties as Record<string, JsonSchema>, unprocessed: num },
      ['total', 'pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected', 'unprocessed']),
    blocked: bool,
  }, ['originSessionId', 'bound', 'deliveries', 'blocked']),

  // Ticket — canonical ticket methods and the `ticket_proposal_decide` compatibility alias
  // all return the ticket record itself.
  ticket_get: ticket,
  ticket_open: ticket,
  ticket_checks: ticket,
  ticket_review: ticket,
  ticket_revise: ticket,
  ticket_show: ticket,
  ticket_mark: ticket,
  ticket_self_check: ticket,
  ticket_submit: ticket,
  ticket_proposal_raise: ticket,
  ticket_proposal: ticket,
  ticket_proposal_decide: ticket,
  ticket_close: ticket,
  ticket_reopen: ticket,
  ticket_submission_get: ticketSubmissionProjection,
  reviewer_session_bind: object({
    originSessionId: str, jobId: str, reviewerHost: str, reviewerSessionId: str,
    boundByOriginSessionId: str, boundAt: str,
  }, ['originSessionId', 'jobId', 'reviewerHost', 'reviewerSessionId', 'boundByOriginSessionId', 'boundAt']),
  reviewer_session_get: object({
    originSessionId: str, jobId: str, bound: bool,
    binding: object({ reviewerHost: str, reviewerSessionId: str, boundByOriginSessionId: str, boundAt: str },
      ['reviewerHost', 'reviewerSessionId', 'boundByOriginSessionId', 'boundAt']),
  }, ['originSessionId', 'jobId', 'bound']),
};
export const METHOD_RETURNS: Record<string, JsonSchema> = Object.fromEntries(
  Object.entries(CORE_METHOD_RETURNS).map(([name, schema]) => [name, openTopLevel(schema)]));

/** The 41 core cross-repository methods, in the order the three families are documented. */
export const CORE_RETURNS_METHODS = Object.keys(METHOD_RETURNS);

/** The ticket-family subset, so `TICKET_METHODS` can attach its own returns without importing names. */
const TICKET_METHOD_RETURNS: Record<string, JsonSchema> = {
  ticket_get: ticket,
  ticket_open: ticket,
  ticket_checks: ticket,
  ticket_review: ticket,
  ticket_revise: ticket,
  ticket_show: ticket,
  ticket_mark: ticket,
  ticket_self_check: ticket,
  ticket_submit: ticket,
  ticket_proposal_raise: ticket,
  ticket_proposal: ticket,
  ticket_proposal_decide: ticket,
  ticket_close: ticket,
  ticket_reopen: ticket,
  ticket_submission_get: ticketSubmissionProjection,
};
export const TICKET_RETURNS: Record<string, JsonSchema> = Object.fromEntries(
  Object.entries(TICKET_METHOD_RETURNS).map(([name, schema]) => [name, openTopLevel(schema)]));

/**
 * The three step-gate RPCs return a ledger job view (folded from `job.steps[]`). Declared compactly so
 * the manifest stays well under its size budget: a full `ledgerView` inlined three times would push the
 * published manifest past the 256 KiB safety headroom. They are attached to the descriptors directly and
 * are deliberately NOT part of `CORE_RETURNS_METHODS` — `step_rollback` only ever returns a fail-closed
 * `forbidden`, so it has no success value to reconcile against.
 */
const STEP_METHOD_RETURNS: Record<string, JsonSchema> = {
  step_decide: object({ jobId: str, executionStatus, currentStepId: nullableStr }, ['jobId', 'executionStatus']),
  step_recover: object({ jobId: str, executionStatus, currentStepId: nullableStr }, ['jobId', 'executionStatus']),
  step_rollback: object({ jobId: str, executionStatus, currentStepId: nullableStr }, ['jobId', 'executionStatus']),
};
export const STEP_RETURNS: Record<string, JsonSchema> = Object.fromEntries(
  Object.entries(STEP_METHOD_RETURNS).map(([name, schema]) => [name, openTopLevel(schema)]));

/**
 * Attach the declared returns to a method table without rewriting its entries. A method with no
 * declared returns keeps its descriptor untouched: the node's `returns` is optional.
 */
export function attachMethodReturns<T extends Record<string, { description: string }>>(methods: T): T {
  const attached: Record<string, unknown> = {};
  for (const [name, method] of Object.entries(methods)) {
    const returns = METHOD_RETURNS[name];
    const descriptor = method as typeof method & { parameters?: Record<string, unknown> };
    // `$schema` is inherited from the enclosing manifest; repeating the same dialect declaration in every
    // embedded parameters schema is semantically redundant and needlessly consumes the node size budget.
    const parameters = descriptor.parameters && typeof descriptor.parameters === 'object'
      ? Object.fromEntries(Object.entries(descriptor.parameters).filter(([key]) => key !== '$schema')) : descriptor.parameters;
    attached[name] = { ...method, ...(parameters ? { parameters } : {}), ...(returns ? { returns } : {}) };
  }
  return attached as T;
}
